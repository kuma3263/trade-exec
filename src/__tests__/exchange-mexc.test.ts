import { describe, expect, it } from 'vitest';
import { newAccount, type ExecContext } from '../account';
import { d } from '../decimal';
import { runConformance, suitePassed, suiteSteps, FILL_OR_KILL_STEP, STEPS } from '../exchange/conformance';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../exchange/errors';
import { assertProtected, UnprotectedOrderError } from '../exchange/guard';
import { Instruments, smallestAt } from '../exchange/instruments';
import { connectAccount, keyVarNames } from '../exchange/registry';
import type { Exchange } from '../exchange/types';
import { mexc } from '../exchanges/mexc';
import { assertBodyMexc, MexcClient, Num, parseLongIds, PATHS, signMexc, toJson, unlimitedGates } from '../exchanges/mexc/client';
import { FakeMexc } from '../exchanges/mexc/fake';
import { RateGate } from '../exchange/gate';
import { ExecService } from '../service';
import { NO_COSTS } from '../sizing';
import { Store } from '../store';
import { btcEntry, btcPosition, ethPosition, madeUpKeys, snapshot, suiteAgainst, type World } from './helpers';

const KEYS = { KEY: 'test-key', SECRET: 'test-secret' };
const ID = (n: number) => n.toString(16).padStart(32, '0');
const CREATE = PATHS.createOrder;

async function setup(fake = new FakeMexc()): Promise<{ fake: FakeMexc; client: Exchange }> {
  fake.setPrice('BTC-USDT', '60000');
  fake.setPrice('ETH-USDT', '2000');
  const { client } = connectAccount(mexc, 'live', KEYS, { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined });
  // As `pnpm setup-accounts` leaves it: one-way positions.
  await client.setModes();
  return { fake, client };
}

/** The client itself, without the guard around it: proves its own checks. */
function bare(fake: FakeMexc, keys: typeof KEYS | null = KEYS): MexcClient {
  return mexc.connect('live', keys, { fetcher: fake.fetch, unlimited: true }).client as MexcClient;
}

/** A client whose answers are written by the test (text, so ids can be longer than a JavaScript number). */
function canned(answers: Record<string, string>, sent: { path: string; body: string }[] = []): MexcClient {
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    sent.push({ path, body: init?.body ? String(init.body) : '' });
    if (!(path in answers)) return new Response('{"success":false,"code":404,"message":"not here"}', { status: 200 });
    return new Response(`{"success":true,"code":0,"data":${answers[path]}}`, { status: 200 });
  }) as typeof fetch;
  return new MexcClient('live', { key: 'k', secret: 's' }, { fetcher, publicGate: new RateGate(0), gates: unlimitedGates() });
}

const creates = (fake: FakeMexc) => fake.posts.filter(post => post.path === CREATE).map(post => post.body);

const entryBody = {
  symbol: 'BTC_USDT', price: new Num('59000'), vol: new Num('10'), type: new Num('4'), openType: new Num('1'), positionMode: new Num('2'), reduceOnly: false,
  externalOid: ID(1), side: new Num('1'), leverage: new Num('20'), stopLossPrice: new Num('57000'), lossTrend: new Num('1'),
};

describe('the MEXC client', () => {
  it('passes every step of the exchange suite against the fake, entries fill-or-kill, and leaves the sub-account as it found it', async () => {
    const { fake, client } = await setup();
    expect(client.fillOrKillEntries).toBe(true);
    const stranger = connectAccount(mexc, 'live', madeUpKeys(mexc.keyParts), { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined }).client;
    const results = await runConformance(client, suiteAgainst(stranger, (instId, price) => fake.setPrice(instId, price)));
    expect(results.filter(row => !row.ok)).toEqual([]);
    expect(results.map(row => row.step)).toEqual(suiteSteps(true));
    expect(suiteSteps(true)).toContain(FILL_OR_KILL_STEP);
    expect(suiteSteps(true)).not.toContain(STEPS.rests);
    expect(suitePassed(results, true)).toBe(true);
    // A fill-or-kill pass is not a pass of the resting entries' steps.
    expect(suitePassed(results)).toBe(false);
    expect(fake.held.size).toBe(0);
    expect(fake.sim.liveOrders()).toEqual([]);
    expect(fake.sim.liveStops()).toEqual([]);
    // Every order a limit; every one that can open is fill-or-kill with its market stop on the last price.
    const orders = creates(fake);
    expect(orders.length).toBeGreaterThanOrEqual(5);
    for (const body of orders) {
      expect([1, 2, 4]).toContain(body.type);
      expect(body.openType).toBe(1);
      expect(body.positionMode).toBe(2);
      if (body.reduceOnly) {
        // One-way mode: a close is side 1 or 3 with reduceOnly true (MEXC refused 2 and 4 on live).
        expect([1, 3]).toContain(body.side);
        expect(body.reduceOnly).toBe(true);
        expect(body.stopLossPrice).toBeUndefined();
      } else {
        expect(body.type).toBe(4);
        expect([1, 3]).toContain(body.side);
        expect(Number(body.stopLossPrice)).toBeGreaterThan(0);
        expect(body.lossTrend).toBe(1);
        expect(Number(body.leverage)).toBeGreaterThan(0);
      }
    }
    // Prices and sizes go as JSON numbers, digit for digit.
    expect(fake.posts.find(post => post.path === CREATE)!.text).toMatch(/"price":\d/);
    // The position's one stop is moved in place, never a second placed beside it (MEXC refuses that, 5005).
    expect(fake.posts.some(post => post.path === PATHS.moveStop)).toBe(true);
    expect(fake.posts.some(post => post.path === PATHS.placeStop)).toBe(false);
  });

  it('passes the key test (`pnpm verify`: nothing can fill) and leaves nothing behind', async () => {
    const { fake, client } = await setup();
    const results = await runConformance(client, { fills: false, settleMs: 50, wait: async () => undefined });
    expect(results.filter(row => !row.ok)).toEqual([]);
    expect(results.map(row => row.step)).toContain(FILL_OR_KILL_STEP);
    expect(fake.held.size).toBe(0);
    expect(fake.sim.liveOrders()).toEqual([]);
    expect(fake.sim.fillRows).toEqual([]);
    expect(creates(fake).every(body => body.type === 4 && !body.reduceOnly)).toBe(true);
  });

  it('sizes the suite\'s orders above MEXC\'s 5 USDT minimum, as MEXC refused 1 contract of BTC at 44,568 (4.46 USDT)', async () => {
    const fake = new FakeMexc();
    fake.setPrice('BTC-USDT', '44568.1');
    const { client } = connectAccount(mexc, 'live', KEYS, { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined });
    await client.setModes();
    // As MEXC answered on live: 7008 for an order worth under 5 USDT.
    await client.setLeverage('BTC-USDT', 5);
    const small = await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '44600', size: '1', reduceOnly: false, clientOrderId: ID(60), stop: '43000' }).catch(error => error);
    expect(small).toBeInstanceOf(ExchangeError);
    expect((small as ExchangeError).code).toBe('7008');
    const spec = await new Instruments(() => client.instruments()).get('BTC-USDT');
    expect(spec.minNotional?.toString()).toBe('5');
    expect(smallestAt(spec, d('44568.1')).toString()).toBe('2');
    expect(smallestAt(spec, d('60000')).toString()).toBe('1');
    const stranger = connectAccount(mexc, 'live', madeUpKeys(mexc.keyParts), { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined }).client;
    const results = await runConformance(client, suiteAgainst(stranger, (instId, price) => fake.setPrice(instId, price)));
    expect(results.filter(row => !row.ok)).toEqual([]);
    expect(results[0].detail).toMatch(/at least 1 and 5 USDT/);
    const opening = creates(fake).filter(body => !body.reduceOnly);
    expect(opening.length).toBeGreaterThan(1);
    for (const body of opening.slice(1)) expect(Number(body.vol)).toBe(2);
    expect(fake.held.size).toBe(0);
  });

  it('signs with the key, the time and the sorted parameters or the body', async () => {
    const { fake, client } = await setup();
    await client.positions('BTC-USDT');
    const index = fake.calls.lastIndexOf(`GET ${PATHS.positions}`);
    const headers = fake.headers[index];
    expect(headers.apikey).toBe('test-key');
    expect(headers.signature).toBe(signMexc('test-secret', 'test-key', headers['request-time'], 'symbol=BTC_USDT'));
    expect(JSON.stringify(fake.headers)).not.toContain('test-secret');
  });

  it('refuses any entry but fill-or-kill, an order with no stop and a market order before anything is sent', async () => {
    const { fake } = await setup();
    const client = bare(fake);
    const before = client.requests;
    const base = { instId: 'BTC-USDT', side: 'buy' as const, price: '59000', size: '10', reduceOnly: false, clientOrderId: ID(2), stop: '57000' };
    await expect(client.placeOrder({ ...base, type: 'limit' })).rejects.toThrow(UnprotectedOrderError);
    await expect(client.placeOrder({ ...base, type: 'post_only' })).rejects.toThrow(/fill-or-kill/);
    await expect(client.placeOrder({ ...base, type: 'fok', stop: undefined })).rejects.toThrow(UnprotectedOrderError);
    await expect(client.placeOrder({ ...base, type: 'market' as 'limit' })).rejects.toThrow(UnprotectedOrderError);
    // Fill-or-kill closes nothing: a close is a limit.
    await expect(client.placeOrder({ ...base, side: 'sell', type: 'fok', reduceOnly: true, stop: undefined })).rejects.toThrow(/entries only/);
    expect(client.requests).toBe(before);
    // The guard every client gets says the same, and refuses fill-or-kill where an exchange doesn't take it.
    const { client: guarded } = connectAccount(mexc, 'live', KEYS, { fetcher: fake.fetch, unlimited: true });
    await expect(guarded.placeOrder({ ...base, type: 'post_only' })).rejects.toThrow(UnprotectedOrderError);
    expect(() => assertProtected({ side: 'buy', type: 'fok', reduceOnly: false, price: '59000', stop: '57000' })).toThrow(/never sent/);
    expect(() => assertProtected({ side: 'buy', type: 'fok', reduceOnly: false, price: '59000', stop: '57000' }, { fillOrKill: true })).not.toThrow();
  });

  it('checks the exact body before signing: fill-or-kill entries with their market stop, reduce-only closes, a stop moved never removed', () => {
    expect(() => assertBodyMexc(CREATE, entryBody)).not.toThrow();
    expect(() => assertBodyMexc(CREATE, { ...entryBody, type: new Num('1') })).toThrow(/fill-or-kill/);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, type: new Num('2') })).toThrow(/fill-or-kill/);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, type: new Num('5') })).toThrow(/never sent/);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, type: new Num('3') })).toThrow(/never sent/);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, stopLossPrice: undefined })).toThrow(UnprotectedOrderError);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, stopLossPrice: new Num('60000') })).toThrow(UnprotectedOrderError);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, lossTrend: new Num('2') })).toThrow(/last price/);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, openType: new Num('2') })).toThrow(/isolated/);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, side: new Num('2') })).toThrow(/side 1/);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, reduceOnly: undefined })).toThrow(/reduceOnly/);
    expect(() => assertBodyMexc(CREATE, { ...entryBody, takeProfitPrice: new Num('70000') })).toThrow(/never sends/);
    const close = { symbol: 'BTC_USDT', price: new Num('61000'), vol: new Num('10'), type: new Num('2'), openType: new Num('1'), positionMode: new Num('2'), reduceOnly: true, externalOid: ID(3), side: new Num('3') };
    expect(() => assertBodyMexc(CREATE, close)).not.toThrow();
    // Hedge mode's close sides, which MEXC refuses in one-way mode (2001 "Order direction error").
    expect(() => assertBodyMexc(CREATE, { ...close, side: new Num('4') })).toThrow(/side 1 \(buy\) or 3 \(sell\)/);
    expect(() => assertBodyMexc(CREATE, { ...close, side: new Num('2') })).toThrow(/side 1 \(buy\) or 3 \(sell\)/);
    expect(() => assertBodyMexc(CREATE, { ...close, type: new Num('4') })).toThrow(/entries only/);
    const stop = { positionId: new Num('9007199254740993123'), vol: new Num('10'), volType: new Num('2'), stopLossPrice: new Num('57000'), lossTrend: new Num('1'), stopLossType: new Num('0') };
    expect(() => assertBodyMexc(PATHS.placeStop, stop)).not.toThrow();
    expect(() => assertBodyMexc(PATHS.placeStop, { ...stop, stopLossType: new Num('1') })).toThrow(/market/);
    expect(() => assertBodyMexc(PATHS.placeStop, { ...stop, volType: new Num('1') })).toThrow(/whole position/);
    expect(() => assertBodyMexc(PATHS.placeStop, { ...stop, takeProfitPrice: new Num('70000') })).toThrow(/never sends/);
    expect(() => assertBodyMexc(PATHS.moveStop, { stopPlanOrderId: new Num('1'), stopLossPrice: new Num('57500'), lossTrend: new Num('1') })).not.toThrow();
    expect(() => assertBodyMexc(PATHS.moveStop, { stopPlanOrderId: new Num('1'), stopLossPrice: new Num('0'), lossTrend: new Num('1') })).toThrow(/never removed/);
    expect(() => assertBodyMexc(PATHS.cancelOrder, [new Num('1')])).not.toThrow();
    expect(() => assertBodyMexc(PATHS.cancelOrder, [new Num('1'), new Num('2')])).toThrow(/one at a time/);
    expect(() => assertBodyMexc(PATHS.cancelStop, [{ symbol: 'BTC_USDT', stopPlanOrderId: new Num('1') }])).not.toThrow();
    expect(() => assertBodyMexc(PATHS.cancelStop, [])).toThrow(/one at a time/);
    expect(() => assertBodyMexc(PATHS.changePositionMode, { positionMode: new Num('1') })).toThrow(/one-way/);
    expect(() => assertBodyMexc(PATHS.changeLeverage, { symbol: 'BTC_USDT', leverage: new Num('20'), openType: new Num('2'), positionType: new Num('1') })).toThrow(/isolated/);
  });

  it('may make only the calls on its list', async () => {
    const { fake } = await setup();
    const client = bare(fake) as unknown as { request(method: string, path: string, call?: unknown): Promise<unknown> };
    await expect(client.request('POST', '/api/v1/private/order/submit_batch', { body: [] })).rejects.toThrow(/may not call/);
    await expect(client.request('POST', '/api/v1/private/position/close_all', { body: {} })).rejects.toThrow(/may not call/);
    await expect(client.request('POST', '/api/v1/private/planorder/place', { body: {} })).rejects.toThrow(/may not call/);
    await expect(client.request('POST', '/api/v1/private/order/cancel_all', { body: {} })).rejects.toThrow(/may not call/);
  });

  it('enters with a fill-or-kill limit: filled whole with its stop on at once, or killed with nothing held', async () => {
    const { fake, client } = await setup();
    await client.setLeverage('BTC-USDT', 20);
    // Under the price: killed, nothing filled, nothing rests, nothing held.
    const killed = await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '59000', size: '10', reduceOnly: false, clientOrderId: ID(10), stop: '57000' });
    expect(await client.findOrder('BTC-USDT', ID(10))).toMatchObject({ orderId: killed.orderId, state: 'canceled', filled: '0', type: 'fok' });
    expect(await client.openOrders('BTC-USDT')).toEqual([]);
    expect(fake.held.size).toBe(0);
    // Its id is refused again, before anything is sent: MEXC forgets the id of an order that is done.
    const sent = creates(fake).length;
    await expect(client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '61000', size: '10', reduceOnly: false, clientOrderId: ID(10), stop: '57000' })).rejects.toThrow(DuplicateClientId);
    expect(creates(fake).length).toBe(sent);
    // Over the price: all of it fills, and its stop is on the position from that fill.
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '60100', size: '10', reduceOnly: false, clientOrderId: ID(11), stop: '57000' });
    expect(await client.positions('BTC-USDT')).toEqual([{ instId: 'BTC-USDT', contracts: '10', entryPrice: '60000', leverage: 20 }]);
    expect((await client.stops('BTC-USDT')).map(row => [row.side, row.trigger])).toEqual([['sell', '57000']]);
    expect(fake.unprotected()).toEqual([]);
  });

  it('moves the position\'s one stop in place, and places one only when there is none', async () => {
    const { fake, client } = await setup();
    await client.setLeverage('BTC-USDT', 20);
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '60100', size: '10', reduceOnly: false, clientOrderId: ID(20), stop: '57000' });
    const [first] = await client.stops('BTC-USDT');
    const moved = await client.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '58000', clientOrderId: ID(21) });
    expect(moved.stopId).toBe(first.stopId);
    expect((await client.stops('BTC-USDT')).map(row => row.trigger)).toEqual(['58000']);
    expect(fake.posts.some(post => post.path === PATHS.placeStop)).toBe(false);
    // A placeStop beside it would be refused (MEXC keeps one): proven by the fake, which refuses it.
    expect(fake.sim.liveStops('BTC-USDT')).toHaveLength(1);
    // With none on the position (taken off by hand), one is placed.
    fake.sim.cancelStop(first.stopId);
    expect(fake.unprotected()).toEqual(['BTC-USDT']);
    const placed = await client.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '58500', clientOrderId: ID(22) });
    expect(placed.stopId).not.toBe(first.stopId);
    expect((await client.stops('BTC-USDT')).map(row => row.trigger)).toEqual(['58500']);
    expect(fake.unprotected()).toEqual([]);
    // A stop on the wrong side, or past the price, is refused.
    await expect(client.placeStop({ instId: 'BTC-USDT', side: 'buy', trigger: '58500', clientOrderId: ID(23) })).rejects.toThrow(/would not close/);
    await expect(client.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '61000', clientOrderId: ID(24) })).rejects.toThrow(ExchangeError);
    expect((await client.stops('BTC-USDT')).map(row => row.trigger)).toEqual(['58500']);
  });

  it('never has a resting entry\'s stop to move', async () => {
    const { fake } = await setup();
    const client = bare(fake);
    await expect(client.moveEntryStop({ instId: 'BTC-USDT', orderId: '1', stop: '57000', requestId: ID(30) })).rejects.toThrow(/never rest/);
    await expect(client.moveEntryStop({ instId: 'BTC-USDT', orderId: '1', stop: '0', requestId: ID(31) })).rejects.toThrow(/never removed/);
  });

  it('reads ids longer than a JavaScript number as text, and sends them back digit for digit', async () => {
    expect(parseLongIds('{"data":[{"orderId":739113577038255616,"price":59000.5,"ts":1765000000000}]}')).toEqual({ data: [{ orderId: '739113577038255616', price: 59000.5, ts: 1765000000000 }] });
    expect(parseLongIds('{"code":0,"data":739113577038255616}')).toEqual({ code: 0, data: '739113577038255616' });
    expect(toJson([new Num('739113577038255616')])).toBe('[739113577038255616]');
    expect(toJson({ price: new Num('0.00012345'), symbol: 'X_USDT' })).toBe('{"price":0.00012345,"symbol":"X_USDT"}');
    const sent: { path: string; body: string }[] = [];
    const client = canned({ [PATHS.cancelOrder]: '[{"orderId":739113577038255616,"errorCode":0,"errorMsg":"success"}]' }, sent);
    expect(await client.cancelOrder('BTC-USDT', '739113577038255616')).toBe('cancelled');
    expect(sent.at(-1)).toEqual({ path: PATHS.cancelOrder, body: '[739113577038255616]' });
    const gone = canned({ [PATHS.cancelOrder]: '[{"orderId":739113577038255616,"errorCode":2041,"errorMsg":"Order cannot be cancelled"}]' });
    expect(await gone.cancelOrder('BTC-USDT', '739113577038255616')).toBe('gone');
  });

  it('turns MEXC\'s codes into the error kinds, and sends nothing more once the key is refused', async () => {
    const { fake } = await setup();
    const client = bare(fake);
    fake.failNext(PATHS.assets, { kind: 'code', code: '602', msg: 'Signature verification failed' });
    await expect(client.balance()).rejects.toThrow(KeyRejected);
    expect(client.keyRejected).toBe(true);
    const before = client.requests;
    await expect(client.positions()).rejects.toThrow(KeyRejected);
    expect(client.requests).toBe(before);

    const other = bare(fake);
    await other.setLeverage('BTC-USDT', 20);
    fake.failNext(CREATE, { kind: 'code', code: '2042', msg: 'Duplicate order ID' });
    await expect(other.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '60100', size: '10', reduceOnly: false, clientOrderId: ID(40), stop: '57000' })).rejects.toThrow(DuplicateClientId);
    fake.failNext(CREATE, { kind: 'code', code: '510', msg: 'Requests are too frequent' });
    await expect(other.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '60100', size: '10', reduceOnly: false, clientOrderId: ID(41), stop: '57000' })).rejects.toThrow(Busy);
    fake.failNext(CREATE, { kind: 'lose-answer' });
    await expect(other.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '60100', size: '10', reduceOnly: false, clientOrderId: ID(42), stop: '57000' })).rejects.toThrow(Uncertain);
    // The lost answer's order went through: its id is now refused, and the position has its stop.
    await expect(other.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '60100', size: '10', reduceOnly: false, clientOrderId: ID(42), stop: '57000' })).rejects.toThrow(DuplicateClientId);
    expect(fake.unprotected()).toEqual([]);
    fake.failNext(CREATE, { kind: 'code', code: '2005', msg: 'Balance insufficient' });
    const refused = await other.placeOrder({ instId: 'BTC-USDT', side: 'sell', type: 'limit', price: '61000', size: '10', reduceOnly: true, clientOrderId: ID(43) }).catch(error => error);
    expect(refused).toBeInstanceOf(ExchangeError);
    expect((refused as ExchangeError).code).toBe('2005');
  });

  it('a made-up key is refused at its first request, and keyInfo says only that the key is accepted', async () => {
    const { fake } = await setup();
    const stranger = bare(fake, { KEY: 'made-up', SECRET: 'nope' });
    await expect(stranger.keyInfo()).rejects.toThrow(KeyRejected);
    expect(stranger.requests).toBe(1);
    expect(await bare(fake).keyInfo()).toEqual({ canTrade: true, accountId: null, subAccount: null, ipCount: null, expiresAt: null });
  });

  it('has no demo, and its keys are MEXC_LIVE_<TRADER>_API_KEY and _SECRET', () => {
    expect(() => mexc.connect('demo', KEYS)).toThrow(/no demo/);
    expect(keyVarNames(mexc, 'live', 'trader-phantom')).toEqual(['MEXC_LIVE_TRADER_PHANTOM_API_KEY', 'MEXC_LIVE_TRADER_PHANTOM_API_SECRET']);
    expect(mexc.trusted).toBeUndefined();
  });

  it('lists a fill\'s order by its own id, newest first, with our id where this client placed it', async () => {
    const { client } = await setup();
    await client.setLeverage('BTC-USDT', 20);
    const since = Date.now() - 1_000;
    const { orderId: entry } = await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '60100', size: '10', reduceOnly: false, clientOrderId: ID(50), stop: '57000' });
    const { orderId: close } = await client.placeOrder({ instId: 'BTC-USDT', side: 'sell', type: 'limit', price: '59900', size: '10', reduceOnly: true, clientOrderId: ID(51) });
    const fills = await client.fills(since);
    expect(fills.map(row => [row.orderId, row.clientOrderId, row.side, row.contracts])).toEqual([[close, ID(51), 'sell', '10'], [entry, ID(50), 'buy', '10']]);
  });
});

// ─── the service on MEXC ───────────────────────────────────────────────

interface MexcWorld extends Omit<World, 'fake'> {
  fake: FakeMexc;
}

async function mexcWorld(trader = 'raizel'): Promise<MexcWorld> {
  const clock = { now: Date.UTC(2026, 11, 9, 12) };
  const fake = new FakeMexc({ now: () => clock.now });
  fake.setPrice('BTC-USDT', '60000');
  fake.setPrice('ETH-USDT', '2000');
  const { client, quiet } = connectAccount(mexc, 'live', KEYS, { fetcher: fake.fetch, unlimited: true, now: () => clock.now, sleep: async () => undefined });
  await client.setModes();
  const account = newAccount(trader, 'one-r-and-out', client, quiet, new Instruments(() => client.instruments()));
  const store = new Store(null);
  const ctx: ExecContext = {
    store, now: () => clock.now, sleep: async () => {},
    limits: { maxEntryAgeMs: 300_000, maxMarginShare: d('0.5'), closeJoinMs: 30_000, entryChaseMs: 60_000, entryChaseMax: d('0.002'), crossCap: d('0.003') },
    costs: NO_COSTS,
  };
  const service = new ExecService(new Map([[trader, account]]), ctx, { mode: 'live', name: 'test', exchange: 'mexc', staleMs: 90_000 });
  return { fake, client, account, store, ctx, service, clock };
}

async function push(w: MexcWorld, paper: Parameters<typeof snapshot>[1][string]): Promise<void> {
  await w.service.receive(snapshot(w as unknown as World, { raizel: paper }));
  await w.service.idle();
}

async function pass(w: MexcWorld, ms = 10_000): Promise<void> {
  w.clock.now += ms;
  await w.service.passAll();
}

const row = async (w: MexcWorld, instId = 'BTC-USDT') => (await w.store.desired('raizel')).get(instId);

describe('a copy on MEXC', () => {
  it('rests nothing for his limit, and enters with a fill-or-kill limit at his price once the book is there', async () => {
    const w = await mexcWorld();
    const entry = btcEntry(w as unknown as World, { tp: '60000' });
    await push(w, { entries: [entry] });
    // Nothing rests on MEXC: the coin waits for the book to reach his 59,000.
    expect(w.fake.sim.liveOrders()).toEqual([]);
    expect(creates(w.fake)).toEqual([]);
    expect((await row(w))?.work).toMatchObject({ kind: 'ENTRY', fillOrKill: 'rest', giveUpAt: null });
    await pass(w);
    expect(creates(w.fake)).toEqual([]);

    // The ask reaches his price: one fill-or-kill limit at 59,000, filled whole, its stop on from that fill.
    w.fake.setPrice('BTC-USDT', '58990');
    await pass(w);
    const sent = creates(w.fake).filter(body => !body.reduceOnly);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 4, side: 1, price: 59000, vol: 100, stopLossPrice: 58000, lossTrend: 1, reduceOnly: false });
    expect(w.fake.held.get('BTC-USDT')!.contracts.toString()).toBe('100');
    expect(w.fake.unprotected()).toEqual([]);
    expect((await row(w))?.work).toBeNull();
    // His take-profit goes on with the fill: a reduce-only limit for all of it.
    const tp = w.fake.sim.liveOrders('BTC-USDT');
    expect(tp.map(order => [order.side, order.reduceOnly, order.price?.toString(), order.size.toString()])).toEqual([['sell', true, '60000', '100']]);

    // The paper book fills its own: the coin follows the position, nothing more is entered.
    await push(w, { positions: [btcPosition(w as unknown as World, { tp: '60000' })] });
    await pass(w);
    expect(creates(w.fake).filter(body => !body.reduceOnly)).toHaveLength(1);
    expect(w.fake.held.get('BTC-USDT')!.contracts.toString()).toBe('100');
  });

  it('once the paper book fills his limit first, enters at the book up to 0.2% past his price, for a minute', async () => {
    const w = await mexcWorld();
    await push(w, { entries: [btcEntry(w as unknown as World)] });
    await push(w, { positions: [btcPosition(w as unknown as World)] });
    expect((await row(w))?.work).toMatchObject({ kind: 'ENTRY', fillOrKill: 'chase' });
    expect((await row(w))?.work?.chaseFrom).toBeUndefined();
    // The book is 1.7% past his price: nothing is sent.
    await pass(w);
    expect(creates(w.fake)).toEqual([]);
    // Within 0.2%: a fill-or-kill limit at the ask, 59,050.1, sized at that price so it risks no more
    // than at his 59,000 (fewer contracts: 95, not 100).
    w.fake.setPrice('BTC-USDT', '59050');
    await pass(w);
    expect(creates(w.fake)).toHaveLength(1);
    expect(creates(w.fake)[0]).toMatchObject({ type: 4, price: 59050.1, vol: 95 });
    expect(w.fake.held.get('BTC-USDT')!.contracts.toString()).toBe('95');
    expect(w.fake.unprotected()).toEqual([]);
  });

  it('chases from the paper book\'s own fill when it entered past his price, and risks no more than at his price', async () => {
    // ryukxbt's BTC long of 21 Dec: the plan sent at the decision rested a limit at his price, and the
    // engine, at its next bar's open, entered at the market above it. Chased from his price, the cap was
    // under the paper's own fill and the entry was given up.
    const w = await mexcWorld();
    await push(w, { entries: [btcEntry(w as unknown as World)] });
    await push(w, { positions: [btcPosition(w as unknown as World, { entry: '59900' })] });
    expect((await row(w))?.work).toMatchObject({ kind: 'ENTRY', fillOrKill: 'chase', anchor: '59000', chaseFrom: '59900' });
    expect(w.store.events.some(event => /entered at 59900, past his 59000.*at most 0\.2% past 59900.*sized to risk no more than at 59000/.test(event.text))).toBe(true);
    // The ask, 60,000.1, is within 0.2% of 59,900 (up to 60,019.8), though 1.7% past his 59,000: one
    // fill-or-kill limit at the ask, sized so it loses at the stop no more than 100 contracts from his
    // price would (100 × 1,000 = 100,000 over 2,000.1 a contract: 49).
    await pass(w);
    expect(creates(w.fake)).toHaveLength(1);
    expect(creates(w.fake)[0]).toMatchObject({ type: 4, side: 1, price: 60000.1, vol: 49, stopLossPrice: 58000 });
    expect(w.fake.held.get('BTC-USDT')!.contracts.toString()).toBe('49');
    expect(w.fake.unprotected()).toEqual([]);
  });

  it('never chases past 0.2% of the paper book\'s own fill', async () => {
    const w = await mexcWorld();
    await push(w, { entries: [btcEntry(w as unknown as World)] });
    // The paper book entered at 59,800: the ask at 60,000.1 is 0.34% past it.
    await push(w, { positions: [btcPosition(w as unknown as World, { entry: '59800' })] });
    for (let i = 0; i < 7; i++) await pass(w);
    expect(creates(w.fake)).toEqual([]);
    expect(await row(w)).toBeUndefined();
    expect(w.store.events.some(event => /did not fill as a fill-or-kill limit at up to 59919\.6/.test(event.text))).toBe(true);
  });

  it('gives a chase up after a minute when the book never comes within reach', async () => {
    const w = await mexcWorld();
    await push(w, { entries: [btcEntry(w as unknown as World)] });
    await push(w, { positions: [btcPosition(w as unknown as World)] });
    for (let i = 0; i < 7; i++) await pass(w);
    expect(creates(w.fake)).toEqual([]);
    expect(await row(w)).toBeUndefined();
    expect(w.store.events.some(event => /did not fill as a fill-or-kill limit/.test(event.text))).toBe(true);
  });

  it('refuses an entry worth under MEXC\'s 5 USDT minimum before anything is sent', async () => {
    const w = await mexcWorld();
    w.fake.setPrice('BTC-USDT', '44000');
    // 0.25R of 1% of 1,000 USDT over a stop 21,000 away: 1 contract, 4.40 USDT.
    await push(w, { positions: [btcPosition(w as unknown as World, { entry: '44000', stop: '23000', risk: '0.25', leverage: 10, size: '0.0001', entered: '0.0001' })] });
    expect(creates(w.fake)).toEqual([]);
    expect(w.store.events.some(event => /too small for the exchange.*under its smallest order of 0\.0002 BTC \(it takes no order worth under 5 USDT\)/.test(event.text))).toBe(true);
  });

  it('enters a position the paper book opened at the market with fill-or-kill limits, and closes it with a limit', async () => {
    const w = await mexcWorld();
    // The bid at his 2,000.
    w.fake.setPrice('ETH-USDT', '2000.01');
    await push(w, { positions: [ethPosition(w as unknown as World)] });
    const sent = creates(w.fake);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 4, side: 3, price: 2000, vol: 10, stopLossPrice: 2100, reduceOnly: false });
    expect(w.fake.held.get('ETH-USDT')!.contracts.toString()).toBe('-10');
    expect(w.fake.unprotected()).toEqual([]);
    // He closes: a reduce-only limit (side 2), never fill-or-kill, until flat.
    await push(w, { positions: [] });
    for (let i = 0; i < 5 && w.fake.held.has('ETH-USDT'); i++) {
      w.fake.setPrice('ETH-USDT', '1990');
      await pass(w);
    }
    expect(w.fake.held.has('ETH-USDT')).toBe(false);
    const closes = creates(w.fake).filter(body => body.reduceOnly);
    expect(closes.length).toBeGreaterThan(0);
    for (const body of closes) {
      expect(body.side).toBe(1);
      expect(body.reduceOnly).toBe(true);
      expect(body.type).not.toBe(4);
    }
  });

  it('closes in one-way mode with side 3 and reduceOnly true (MEXC refused side 4 on live, 2001; the body check refuses it before sending)', async () => {
    const fake = new FakeMexc();
    fake.setPrice('BTC-USDT', '60000');
    const { client } = connectAccount(mexc, 'live', KEYS, { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined });
    await client.setModes();
    await client.setLeverage('BTC-USDT', 20);
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'fok', price: '60100', size: '2', reduceOnly: false, clientOrderId: ID(70), stop: '58000' });
    const close = await client.placeOrder({ instId: 'BTC-USDT', side: 'sell', type: 'limit', price: '59900', size: '2', reduceOnly: true, clientOrderId: ID(71) });
    expect(close.orderId).toBeTruthy();
    expect(await client.findOrder('BTC-USDT', ID(71))).toMatchObject({ side: 'sell', reduceOnly: true, state: 'filled' });
    expect(fake.held.has('BTC-USDT')).toBe(false);
    expect(creates(fake).at(-1)).toMatchObject({ side: 3, reduceOnly: true, type: 1 });
  });
});
