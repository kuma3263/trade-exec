import { describe, expect, it } from 'vitest';
import { markSuiteFills, runConformance, STEPS, suitePassed } from '../exchange/conformance';
import { d, plain } from '../decimal';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected } from '../exchange/errors';
import { guarded, UnprotectedOrderError } from '../exchange/guard';
import { connectAccount, EXCHANGES, exchangeNamed, keysFor, keyVarNames } from '../exchange/registry';
import type { Exchange } from '../exchange/types';
import { blofin } from '../exchanges/blofin';
import { FakeBlofin } from '../exchanges/blofin/fake';
import { template } from '../exchanges/template';
import { Store } from '../store';
import { KEYS, madeUpKeys, suiteAgainst } from './helpers';

const fakeClient = () => {
  const fake = new FakeBlofin();
  fake.setPrice('BTC-USDT', '60000');
  return { fake, client: connectAccount(blofin, 'demo', KEYS, { fetcher: fake.fetch, unlimited: true }).client };
};
const fast = { settleMs: 50, wait: async () => undefined, triggerWaitMs: 0 };
/** The full suite against the fake, with a made-up key it refuses. */
const fullSuite = (fake: FakeBlofin) => {
  fake.apiKey = KEYS.KEY;
  const stranger = connectAccount(blofin, 'demo', madeUpKeys(blofin.keyParts), { fetcher: fake.fetch, unlimited: true }).client;
  return suiteAgainst(stranger, (instId, price) => fake.setPrice(instId, price));
};

describe('the exchange boundary', () => {
  it('marks the suite\'s own fills as already reported, so a copy started after it doesn\'t report them as its trades', async () => {
    const { fake, client } = fakeClient();
    const counting = new Store();
    await counting.addFills('raizel', [], 1); // a copy that has run: its next pass reports fills after its mark
    const fresh = new Store(); // one that never ran: its first pass reports nothing older
    const began = Date.now();
    expect(suitePassed(await runConformance(client, fullSuite(fake)))).toBe(true);
    const fills = await client.fills(began);
    expect(fills.length).toBeGreaterThanOrEqual(4);
    expect(await markSuiteFills(counting, client, 'raizel', 'BTC-USDT', began)).toMatch(/the suite's \d+ fills on BTC-USDT are marked/);
    expect(await counting.addFills('raizel', fills, 0)).toEqual([]); // nothing left to report as news
    expect(await counting.fillsAfter('raizel')).toBe(Math.max(...fills.map(row => row.at)));
    expect(await markSuiteFills(fresh, client, 'raizel', 'BTC-USDT', began)).toBeNull();
    expect(await fresh.fillsAfter('raizel')).toBe(0);
  });

  it('the BloFin client passes every step of the conformance check, and leaves the sub-account as it found it', async () => {
    const { fake, client } = fakeClient();
    const results = await runConformance(client, fullSuite(fake));
    expect(results.filter(result => !result.ok)).toEqual([]);
    expect(results.map(result => result.step)).toEqual(Object.values(STEPS));
    expect(suitePassed(results)).toBe(true);
    expect(fake.held.size).toBe(0);
    expect(fake.orders.filter(order => order.state === 'live')).toEqual([]);
    expect(fake.tpsl.filter(row => row.state === 'live')).toEqual([]);
    // Every opening order it sent carried its stop, and every order was a limit.
    const orders = fake.posts.filter(post => post.path === '/api/v1/trade/order').map(post => post.body as Record<string, string>);
    expect(orders.filter(body => body.reduceOnly === 'false' && !body.slTriggerPrice)).toEqual([]);
    expect(orders.filter(body => body.orderType !== 'limit' && body.orderType !== 'post_only')).toEqual([]);
  });

  it('fails a client that loses an entry\'s stop when it fills, or takes a used id twice', async () => {
    const { client } = fakeClient();
    const noStops: Exchange = { ...client, stops: async () => [], placeOrder: client.placeOrder, requests: client.requests } as Exchange;
    Object.defineProperty(noStops, 'requests', { get: () => client.requests });
    const results = await runConformance(noStops, fast);
    expect(results.find(result => /protects the position/.test(result.step))).toMatchObject({ ok: false, detail: expect.stringMatching(/must leave its stop-loss/) });

    const second = fakeClient();
    const ids = new Set<string>();
    const forgetful: Exchange = Object.create(second.client);
    forgetful.placeOrder = async order => {
      if (ids.has(order.clientOrderId)) return { orderId: 'again' };
      ids.add(order.clientOrderId);
      return second.client.placeOrder(order);
    };
    const again = await runConformance(forgetful, fast);
    expect(again.find(result => /duplicate/.test(result.step))).toMatchObject({ ok: false, detail: expect.stringMatching(/placed twice/) });
  });

  it('refuses to run on an instrument that is not flat', async () => {
    const { fake, client } = fakeClient();
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'post_only', price: '50000', size: '0.1', reduceOnly: false, clientOrderId: 'f'.repeat(32), stop: '49000' });
    const results = await runConformance(client, fast);
    expect(results.at(-1)).toMatchObject({ ok: false, detail: expect.stringMatching(/not flat/) });
    expect(fake.orders.filter(order => order.state === 'live')).toHaveLength(1);
  });

  it('the guard refuses before the exchange\'s client is called at all', async () => {
    const calls: string[] = [];
    const inner = new Proxy({} as Exchange, { get: (_target, name) => (name === 'requests' ? 0 : async () => { calls.push(String(name)); return { orderId: '1' }; }) });
    const client = guarded(inner);
    await expect(client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '100', size: '1', reduceOnly: false, clientOrderId: 'a'.repeat(32) })).rejects.toThrow(UnprotectedOrderError);
    await expect(client.placeOrder({ instId: 'BTC-USDT', side: 'sell', type: 'market' as 'limit', price: '100', size: '1', reduceOnly: true, clientOrderId: 'b'.repeat(32) })).rejects.toThrow(/never sent/);
    await expect(client.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '0', clientOrderId: 'c'.repeat(32) })).rejects.toThrow(/never removed/);
    await expect(client.moveEntryStop({ instId: 'BTC-USDT', orderId: '1', stop: '', requestId: 'r' })).rejects.toThrow(/never removed/);
    expect(calls).toEqual([]);
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '100', size: '1', reduceOnly: false, clientOrderId: 'd'.repeat(32), stop: '95' });
    expect(calls).toEqual(['placeOrder']);
  });

  it('reads a refusal with no data field as that refusal, not as an answer of an unknown shape', async () => {
    // zod 4.6 requires a z.unknown() field unless it is optional: the envelope's `data` is optional, so a
    // refusal BloFin sends as only { code, msg } is still a duplicate id or a refused key.
    const fake = new FakeBlofin();
    fake.setPrice('BTC-USDT', '60000');
    const bare = async (...args: Parameters<typeof fake.fetch>): Promise<Response> => {
      const answer = await fake.fetch(...args);
      const body = (await answer.json()) as Record<string, unknown>;
      if (body.data === null) delete body.data;
      return new Response(JSON.stringify(body), { status: answer.status, headers: { 'content-type': 'application/json' } });
    };
    const client = connectAccount(blofin, 'demo', KEYS, { fetcher: bare, unlimited: true }).client;
    const order = { instId: 'BTC-USDT', side: 'buy' as const, type: 'post_only' as const, price: '50000', size: '0.1', reduceOnly: false, clientOrderId: 'c'.repeat(32), stop: '49000' };
    await client.placeOrder(order);
    fake.failNext('/api/v1/trade/order', { kind: 'code', code: '152030', msg: 'Duplicated clientId.' });
    await expect(client.placeOrder({ ...order, clientOrderId: '2'.repeat(32) })).rejects.toBeInstanceOf(DuplicateClientId);
    fake.failNext('/api/v1/account/positions', { kind: 'code', code: '152406', msg: 'IP address not allowed' });
    await expect(client.positions()).rejects.toBeInstanceOf(KeyRejected);
  });

  it('turns BloFin\'s codes into the service\'s errors', async () => {
    const { fake, client } = fakeClient();
    const order = { instId: 'BTC-USDT', side: 'buy' as const, type: 'post_only' as const, price: '50000', size: '0.1', reduceOnly: false, clientOrderId: 'e'.repeat(32), stop: '49000' };
    const { orderId } = await client.placeOrder(order);
    // BloFin's demo answers a used id with 102002 "Duplicate customized order ID" (2026-12-17); 102002 with
    // other words is another bad parameter, a refusal, never taken for an order already placed.
    await expect(client.placeOrder(order)).rejects.toBeInstanceOf(DuplicateClientId);
    fake.failNext('/api/v1/trade/order', { kind: 'code', code: '102002', msg: 'price is required' });
    const other = await client.placeOrder({ ...order, clientOrderId: 'f'.repeat(32) }).catch((error: unknown) => error);
    expect(other).toBeInstanceOf(ExchangeError);
    expect(other).not.toBeInstanceOf(DuplicateClientId);
    fake.failNext('/api/v1/trade/order', { kind: 'code', code: '152030', msg: 'Duplicated clientId.' });
    await expect(client.placeOrder({ ...order, clientOrderId: '1'.repeat(32) })).rejects.toBeInstanceOf(DuplicateClientId);
    fake.failNext('/api/v1/account/positions', { kind: 'code', code: '429', msg: 'too many requests' });
    await expect(client.positions()).rejects.toBeInstanceOf(Busy);
    expect(await client.cancelOrder('BTC-USDT', orderId)).toBe('cancelled');
    expect(await client.cancelOrder('BTC-USDT', orderId)).toBe('gone');
    expect(await client.cancelStop('BTC-USDT', '424242')).toBe('gone');
    fake.failNext('/api/v1/account/balance', { kind: 'code', code: '152401', msg: 'invalid key' });
    await expect(client.balance()).rejects.toBeInstanceOf(KeyRejected);
    expect(client.keyRejected).toBe(true);
    await expect(client.positions()).rejects.toBeInstanceOf(KeyRejected);
  });

  it('names each sub-account\'s key variables, and says which are missing without a value', () => {
    expect(keyVarNames(blofin, 'live', 'trader-phantom')).toEqual(['BLOFIN_LIVE_TRADER_PHANTOM_API_KEY', 'BLOFIN_LIVE_TRADER_PHANTOM_API_SECRET', 'BLOFIN_LIVE_TRADER_PHANTOM_API_PASSPHRASE']);
    const env = { BLOFIN_DEMO_RAIZEL_API_KEY: 'k1', BLOFIN_DEMO_RAIZEL_API_SECRET: ' ' };
    expect(keysFor(blofin, 'demo', 'raizel', env)).toEqual({ missing: ['BLOFIN_DEMO_RAIZEL_API_SECRET', 'BLOFIN_DEMO_RAIZEL_API_PASSPHRASE'] });
    expect(JSON.stringify(keysFor(blofin, 'demo', 'raizel', env))).not.toContain('k1');
    expect(keysFor(blofin, 'demo', 'raizel', { ...env, BLOFIN_DEMO_RAIZEL_API_SECRET: 's1', BLOFIN_DEMO_RAIZEL_API_PASSPHRASE: 'p1' })).toEqual({ keys: { KEY: 'k1', SECRET: 's1', PASSPHRASE: 'p1' } });
  });

  it('lists the exchanges, not the template, and names the ones it has when asked for another', () => {
    expect(Object.keys(EXCHANGES)).toEqual(['blofin', 'bybit', 'mexc']);
    expect(EXCHANGES).not.toHaveProperty(template.name);
    expect(() => exchangeNamed('okx')).toThrow(/no exchange "okx" \(there is blofin, bybit, mexc/);
  });

  it('the template compiles to the interface and refuses to trade until it is written', async () => {
    const { client } = template.connect('demo', { KEY: 'k', SECRET: 's' }, { unlimited: true });
    await expect(client.instruments()).rejects.toThrow(/not written yet/);
    await expect(client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '100', size: '1', reduceOnly: false, clientOrderId: 'a'.repeat(32) })).rejects.toThrow(UnprotectedOrderError);
  });
});

/** The client of `fake` with some of its calls replaced, as a client that gets them wrong would make them. */
const altered = (client: Exchange, changes: Partial<Exchange>): Exchange => Object.assign(Object.create(client) as Exchange, changes);
const stepOf = (results: { step: string; ok: boolean; detail: string }[], name: string) => results.find(result => result.step === name);

describe('the exchange suite holds a client to what BloFin\'s demo taught', () => {
  it('a made-up key must be refused as KeyRejected', async () => {
    const accepted = fakeClient();
    const options = fullSuite(accepted.fake);
    accepted.fake.apiKey = null;
    const results = await runConformance(accepted.client, { ...options, triggerWaitMs: 0 });
    expect(stepOf(results, STEPS.madeUpKey)).toMatchObject({ ok: false, detail: 'a made-up key was accepted' });

    const plainError = fakeClient();
    const stranger = altered(fullSuite(plainError.fake).stranger, { keyInfo: async () => { throw new ExchangeError('blofin', '/api/v1/user/query-apikey', '152401', 'Access key does not exist'); } });
    const again = await runConformance(plainError.client, { ...fast, stranger });
    expect(stepOf(again, STEPS.madeUpKey)).toMatchObject({ ok: false, detail: expect.stringMatching(/not KeyRejected/) });
    expect(suitePassed(again)).toBe(false);
  });

  it('a post-only entry that would take must be accepted, cancelled, and found canceled at the first look', async () => {
    const refusing = fakeClient();
    const book = async () => refusing.client.ticker('BTC-USDT');
    const refuses = altered(refusing.client, {
      placeOrder: async order => {
        if (order.type === 'post_only' && !order.reduceOnly && d(order.price).gt(d((await book()).ask!))) throw new ExchangeError('blofin', '/api/v1/trade/order', '102054', 'a post-only order would take liquidity');
        return refusing.client.placeOrder(order);
      },
    });
    const refused = await runConformance(refuses, fast);
    expect(stepOf(refused, STEPS.wouldTake)).toMatchObject({ ok: false, detail: expect.stringMatching(/refused it \(102054.*the trade is missed/) });

    const lagging = fakeClient();
    lagging.fake.listLag = 100;
    const lagged = await runConformance(altered(lagging.client, { placeOrder: async order => {
      lagging.fake.listLag = order.type === 'post_only' && d(order.price).gt(60_000) ? 100 : 0;
      return lagging.client.placeOrder(order);
    } }), fast);
    expect(stepOf(lagged, STEPS.wouldTake)).toMatchObject({ ok: false, detail: expect.stringMatching(/did not find it in 5 looks/) });

    const slow = fakeClient();
    const looked = new Set<string>();
    const showsOpenFirst = altered(slow.client, {
      findOrder: async (instId, id) => {
        const found = await slow.client.findOrder(instId, id);
        if (!found || looked.has(id)) return found;
        looked.add(id);
        return { ...found, state: 'open' };
      },
    });
    const opened = await runConformance(showsOpenFirst, fast);
    expect(stepOf(opened, STEPS.wouldTake)).toMatchObject({ ok: false, detail: expect.stringMatching(/first look found it open/) });
  });

  it('the bid must be the book\'s: three post-only buys cancelled at it fail', async () => {
    const { client } = fakeClient();
    const stale = altered(client, { ticker: async instId => ({ ...(await client.ticker(instId)), bid: (await client.ticker(instId)).ask }) });
    const results = await runConformance(stale, fast);
    expect(stepOf(results, STEPS.atTheBid)).toMatchObject({ ok: false, detail: expect.stringMatching(/cancelled on arrival.*three times/) });
  });

  it('the stop must run: not proven while the price stays above it, and brought up a minute at a time', async () => {
    const still = fakeClient();
    const waited = await runConformance(still.client, { ...fullSuite(still.fake), moveMarket: undefined, triggerWaitMs: 120_000 });
    expect(stepOf(waited, STEPS.stopRuns)).toMatchObject({ ok: false, detail: expect.stringMatching(/did not reach the stop .* in 2 minutes, so it is not proven/) });
    expect(still.fake.held.size).toBe(0);

    const { fake, client } = fakeClient();
    const options = fullSuite(fake);
    // The price reaches only the stop brought up after a minute, 2 ticks under the bid.
    const results = await runConformance(client, { ...options, moveMarket: (instId, stop) => (d(stop).gt(59_990) ? fake.setPrice(instId, plain(d(stop).minus('0.1'))) : undefined) });
    expect(stepOf(results, STEPS.stopRuns)).toMatchObject({ ok: true, detail: expect.stringMatching(/brought up 1 time\): the price reached it, and it closed at 59999\.6/) });
    expect(suitePassed(results)).toBe(true);
  });

  it('fills must come newest first, each with its own id', async () => {
    let clock = Date.now();
    const reversedFake = new FakeBlofin(() => clock++);
    reversedFake.setPrice('BTC-USDT', '60000');
    const reversed = connectAccount(blofin, 'demo', KEYS, { fetcher: reversedFake.fetch, unlimited: true }).client;
    const results = await runConformance(altered(reversed, { fills: async since => (await reversed.fills(since)).reverse() }), fullSuite(reversedFake));
    expect(stepOf(results, STEPS.fillsOrder)).toMatchObject({ ok: false, detail: expect.stringMatching(/not newest first/) });

    const { fake, client } = fakeClient();
    const doubled = altered(client, { fills: async since => { const rows = await client.fills(since); return rows.length ? [rows[0], ...rows] : rows; } });
    const twice = await runConformance(doubled, fullSuite(fake));
    expect(stepOf(twice, STEPS.fillsOrder)).toMatchObject({ ok: false, detail: expect.stringMatching(/share a tradeId/) });
  });

  it('is a full pass only with every step run: not without the made-up key, nor the key test alone', async () => {
    const { fake, client } = fakeClient();
    const results = await runConformance(client, { ...fullSuite(fake), stranger: undefined });
    expect(results.filter(result => !result.ok)).toEqual([]);
    expect(suitePassed(results)).toBe(false);
    const keyTest = await runConformance(fakeClient().client, { ...fast, fills: false });
    expect(suitePassed(keyTest)).toBe(false);
  });
});
