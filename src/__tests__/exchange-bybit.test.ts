import { describe, expect, it } from 'vitest';
import { runConformance, STEPS, suitePassed } from '../exchange/conformance';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../exchange/errors';
import { UnprotectedOrderError } from '../exchange/guard';
import { connectAccount, keyVarNames } from '../exchange/registry';
import { bybit } from '../exchanges/bybit';
import { assertBodyBybit, BybitClient, signBybit, stopTrigger } from '../exchanges/bybit/client';
import { FakeBybit } from '../exchanges/bybit/fake';
import { madeUpKeys, suiteAgainst } from './helpers';

const KEYS = { KEY: 'test-key', SECRET: 'test-secret' };
const fast = { settleMs: 50, wait: async () => undefined };
const noWait = async () => undefined;

const world = () => {
  const fake = new FakeBybit();
  fake.setPrice('BTC-USDT', '60000');
  fake.setPrice('ETH-USDT', '2000');
  const { client, quiet } = connectAccount(bybit, 'demo', KEYS, { fetcher: fake.fetch, unlimited: true, sleep: noWait });
  return { fake, client, quiet };
};

/** The bodies sent to Bybit's order endpoint, in order. */
const creates = (fake: FakeBybit) => fake.posts.filter(post => post.path === '/v5/order/create').map(post => post.body);

const entry = { category: 'linear', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Limit', qty: '0.001', price: '50000', timeInForce: 'GTC', positionIdx: 0, reduceOnly: false, orderLinkId: 'a'.repeat(32), stopLoss: '49000', slTriggerBy: 'LastPrice', slOrderType: 'Market', tpslMode: 'Partial' };
const stopBody = { category: 'linear', symbol: 'BTCUSDT', side: 'Sell', orderType: 'Market', qty: '0.001', triggerPrice: '49000', triggerDirection: 2, triggerBy: 'LastPrice', positionIdx: 0, reduceOnly: true, closeOnTrigger: true, orderLinkId: 'b'.repeat(32) };

describe('the Bybit client', () => {
  it('passes every step of the conformance check against the fake, and leaves the sub-account as it found it', async () => {
    const { fake, client } = world();
    const stranger = connectAccount(bybit, 'demo', madeUpKeys(bybit.keyParts), { fetcher: fake.fetch, unlimited: true, sleep: noWait }).client;
    const results = await runConformance(client, suiteAgainst(stranger, (instId, price) => fake.setPrice(instId, price)));
    expect(results.filter(result => !result.ok)).toEqual([]);
    expect(results.map(result => result.step)).toEqual(Object.values(STEPS));
    expect(suitePassed(results)).toBe(true);
    expect(fake.sim.held.size).toBe(0);
    expect(fake.sim.liveOrders()).toEqual([]);
    expect(fake.sim.liveStops()).toEqual([]);
    const bodies = creates(fake);
    // Every order that could open carried its market stop-loss for what fills; every order without a trigger was a limit;
    // and only reduce-only, close-on-trigger stops had a trigger (the one order that runs at the market).
    const plain = bodies.filter(body => body.triggerPrice === undefined);
    const conditional = bodies.filter(body => body.triggerPrice !== undefined);
    expect(plain.filter(body => body.reduceOnly !== true && !(body.stopLoss && body.slOrderType === 'Market' && body.tpslMode === 'Partial'))).toEqual([]);
    expect(plain.filter(body => body.orderType !== 'Limit')).toEqual([]);
    expect(conditional.length).toBeGreaterThan(0);
    expect(conditional.filter(body => !(body.reduceOnly === true && body.closeOnTrigger === true && body.orderType === 'Market' && body.stopLoss === undefined))).toEqual([]);
    // The entry's stop moved by amend, never to "0".
    const amends = fake.posts.filter(post => post.path === '/v5/order/amend').map(post => post.body);
    expect(amends.length).toBeGreaterThan(0);
    expect(amends.filter(body => !(Number(body.stopLoss) > 0))).toEqual([]);
  });

  it('a filled entry\'s stop covers what filled, and a partly filled entry\'s stop is never moved by amend', async () => {
    const { fake, client } = world();
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '59000', size: '0.002', reduceOnly: false, clientOrderId: 'c'.repeat(32), stop: '58000' });
    fake.setPrice('BTC-USDT', '58900');
    expect(await client.positions('BTC-USDT')).toEqual([{ instId: 'BTC-USDT', contracts: '0.002', entryPrice: '59000', leverage: expect.any(Number) }]);
    expect(await client.stops('BTC-USDT')).toEqual([{ stopId: expect.any(String), clientOrderId: null, instId: 'BTC-USDT', side: 'sell', trigger: '58000' }]);
    expect(fake.sim.unprotected()).toEqual([]);
    // A short's stop: a buy that triggers as the price rises.
    await client.placeOrder({ instId: 'ETH-USDT', side: 'sell', type: 'limit', price: '1990', size: '0.1', reduceOnly: false, clientOrderId: 'd'.repeat(32), stop: '2100' });
    expect(await client.positions('ETH-USDT')).toEqual([{ instId: 'ETH-USDT', contracts: '-0.1', entryPrice: '2000', leverage: expect.any(Number) }]);
    await client.placeStop({ instId: 'ETH-USDT', side: 'buy', trigger: '2090', clientOrderId: 'e'.repeat(32) });
    const stop = creates(fake).at(-1)!;
    expect(stop).toMatchObject({ side: 'Buy', triggerDirection: 1, qty: '0.1', reduceOnly: true, closeOnTrigger: true, orderType: 'Market' });
    expect((await client.stops('ETH-USDT')).map(row => row.trigger).sort()).toEqual(['2090', '2100']);
    // Bybit won't move the TP/SL of a partly filled order: an ExchangeError, never a removal.
    fake.sim.orders.push({ ...fake.sim.orders[0], id: '777', clientId: 'f'.repeat(32), state: 'partially_filled', filled: fake.sim.orders[0].size.div(2) });
    await expect(client.moveEntryStop({ instId: 'BTC-USDT', orderId: '777', stop: '58100', requestId: 'r' })).rejects.toMatchObject({ code: '110059' });
  });

  it('checks the exact body before signing: a limit with its market stop for what fills, or a reduce-only stop at the market', () => {
    expect(() => assertBodyBybit(entry)).not.toThrow();
    expect(() => assertBodyBybit({ ...entry, timeInForce: 'PostOnly' })).not.toThrow();
    expect(() => assertBodyBybit({ ...entry, reduceOnly: true, side: 'Sell', stopLoss: undefined, slOrderType: undefined, tpslMode: undefined, slTriggerBy: undefined })).not.toThrow();
    expect(() => assertBodyBybit(stopBody)).not.toThrow();
    expect(() => assertBodyBybit({ ...stopBody, side: 'Buy', triggerDirection: 1, triggerPrice: '61000' })).not.toThrow();
    expect(() => assertBodyBybit({ category: 'linear', orderId: '1', symbol: 'BTCUSDT', stopLoss: '48000', slTriggerBy: 'LastPrice' }, '/v5/order/amend')).not.toThrow();

    const refused: [string, unknown, string?][] = [
      ['a market entry', { ...entry, orderType: 'Market' }],
      ['an IOC limit', { ...entry, timeInForce: 'IOC' }],
      ['a limit with no price', { ...entry, price: undefined }],
      ['an entry without its stop', { ...entry, stopLoss: undefined }],
      ['an entry whose stop is "0"', { ...entry, stopLoss: '0' }],
      ['an entry whose stop is above a long\'s price', { ...entry, stopLoss: '51000' }],
      ['a limit stop', { ...entry, slOrderType: 'Limit', slLimitPrice: '48900' }],
      ['a stop for the whole position, not what fills', { ...entry, tpslMode: 'Full' }],
      ['reduce-only as text', { ...entry, reduceOnly: 'true', stopLoss: undefined }],
      ['a conditional that is not reduce-only', { ...stopBody, reduceOnly: false }],
      ['a conditional that is not close-on-trigger', { ...stopBody, closeOnTrigger: false }],
      ['a conditional limit', { ...stopBody, orderType: 'Limit', price: '48900' }],
      ['a take-profit trigger', { ...stopBody, triggerDirection: 1 }],
      ['a conditional with its own stop', { ...stopBody, stopLoss: '48000' }],
      ['a conditional entry', { ...entry, triggerPrice: '50500', triggerDirection: 1 }],
      ['no side', { ...entry, side: 'buy' }],
      ['a list', [entry]],
      ['an amend to "0"', { category: 'linear', orderId: '1', symbol: 'BTCUSDT', stopLoss: '0' }, '/v5/order/amend'],
      ['an amend with no stop', { category: 'linear', orderId: '1', symbol: 'BTCUSDT', price: '50100' }, '/v5/order/amend'],
      ['an amend of the price too', { category: 'linear', orderId: '1', symbol: 'BTCUSDT', stopLoss: '48000', price: '50100' }, '/v5/order/amend'],
    ];
    for (const [what, body, path] of refused) {
      expect(() => assertBodyBybit(body, path), what).toThrow(UnprotectedOrderError);
    }
  });

  it('refuses an unprotected order, a market order, or a stop removed, before any request', async () => {
    const fake = new FakeBybit();
    fake.setPrice('BTC-USDT', '60000');
    // The client alone, without the guard in front of it.
    const client = new BybitClient('demo', { key: KEYS.KEY, secret: KEYS.SECRET }, { fetcher: fake.fetch, sleep: noWait, gate: undefined, ip: { coolUntil: 0 } });
    await expect(client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '50000', size: '0.001', reduceOnly: false, clientOrderId: 'a'.repeat(32) })).rejects.toThrow(UnprotectedOrderError);
    await expect(client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'market' as 'limit', price: '50000', size: '0.001', reduceOnly: false, clientOrderId: 'a'.repeat(32), stop: '49000' })).rejects.toThrow(/never sent/);
    await expect(client.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '0', clientOrderId: 'b'.repeat(32) })).rejects.toThrow(/never removed/);
    await expect(client.moveEntryStop({ instId: 'BTC-USDT', orderId: '1', stop: '0', requestId: 'r' })).rejects.toThrow(/never removed/);
    expect(client.requests).toBe(0);
    expect(fake.calls).toEqual([]);
  });

  it('turns Bybit\'s codes into the service\'s errors', async () => {
    const { fake, client } = world();
    const order = { instId: 'BTC-USDT', side: 'buy' as const, type: 'post_only' as const, price: '50000', size: '0.001', reduceOnly: false, clientOrderId: 'e'.repeat(32), stop: '49000' };
    const { orderId } = await client.placeOrder(order);
    await expect(client.placeOrder(order)).rejects.toBeInstanceOf(DuplicateClientId);
    expect(await client.cancelOrder('BTC-USDT', orderId)).toBe('cancelled');
    expect(await client.cancelOrder('BTC-USDT', orderId)).toBe('gone');
    expect(await client.cancelStop('BTC-USDT', '424242')).toBe('gone');
    // The order cancelled is found by our id, as cancelled.
    expect(await client.findOrder('BTC-USDT', order.clientOrderId)).toMatchObject({ orderId, state: 'canceled', stop: '49000' });
    expect(await client.findOrder('BTC-USDT', 'f'.repeat(32))).toBeNull();

    fake.failNext('/v5/position/list', { kind: 'code', code: '10006', msg: 'Too many visits!' });
    await expect(client.positions()).rejects.toBeInstanceOf(Busy);
    fake.failNext('/v5/position/list', { kind: 'code', code: '10002', msg: 'The request time exceeds the time window range.' });
    await expect(client.positions()).rejects.toBeInstanceOf(Busy);
    fake.failNext('/v5/order/create', { kind: 'code', code: '110007', msg: 'Available balance is insufficient' });
    await expect(client.placeOrder({ ...order, clientOrderId: '1'.repeat(32) })).rejects.toMatchObject({ constructor: ExchangeError, code: '110007' });

    // A read is tried again after a 5xx or a timeout; a write whose answer was lost is Uncertain, never sent again.
    fake.failNext('/v5/account/wallet-balance', { kind: 'status', status: 502 });
    fake.failNext('/v5/account/wallet-balance', { kind: 'timeout' });
    const before = fake.calls.length;
    expect(await client.balance()).toMatchObject({ equity: expect.any(String) });
    expect(fake.calls.length - before).toBe(3);
    fake.failNext('/v5/order/create', { kind: 'lose-answer' });
    await expect(client.placeOrder({ ...order, clientOrderId: '2'.repeat(32) })).rejects.toBeInstanceOf(Uncertain);
    expect(await client.findOrder('BTC-USDT', '2'.repeat(32))).toMatchObject({ state: 'open' });
    fake.failNext('/v5/order/create', { kind: 'status', status: 503 });
    await expect(client.placeOrder({ ...order, clientOrderId: '3'.repeat(32) })).rejects.toBeInstanceOf(Uncertain);
    fake.failNext('/v5/order/create', { kind: 'code', code: '10016', msg: 'Server error.' });
    await expect(client.placeOrder({ ...order, clientOrderId: '4'.repeat(32) })).rejects.toBeInstanceOf(Uncertain);

    // A refused key: nothing more is sent with it.
    fake.failNext('/v5/account/wallet-balance', { kind: 'code', code: '10003', msg: 'API key is invalid.' });
    await expect(client.balance()).rejects.toBeInstanceOf(KeyRejected);
    expect(client.keyRejected).toBe(true);
    const sent = fake.calls.length;
    await expect(client.positions()).rejects.toBeInstanceOf(KeyRejected);
    expect(fake.calls.length).toBe(sent);
  });

  it('takes a 403 as Bybit\'s ban of the IP: Busy, and nothing sent for 10 minutes', async () => {
    const fake = new FakeBybit();
    fake.setPrice('BTC-USDT', '60000');
    const clock = { now: Date.now() };
    const { client, quiet } = connectAccount(bybit, 'demo', KEYS, { fetcher: fake.fetch, unlimited: true, sleep: noWait, now: () => clock.now });
    fake.failNext('/v5/position/list', { kind: 'status', status: 403 });
    await expect(client.positions()).rejects.toMatchObject({ constructor: Busy, code: '403' });
    const sent = fake.calls.length;
    await expect(quiet.ticker('BTC-USDT')).rejects.toBeInstanceOf(Busy);
    expect(fake.calls.length).toBe(sent);
    expect(client.keyRejected).toBe(false);
    clock.now += 10 * 60_000 + 1;
    expect(await quiet.ticker('BTC-USDT')).toMatchObject({ last: '60000' });
  });

  it('a signature Bybit doesn\'t recognise is a refused key; a wrong key too', async () => {
    const fake = new FakeBybit(Date.now, { key: 'test-key', secret: 'another-secret' });
    const { client } = connectAccount(bybit, 'demo', KEYS, { fetcher: fake.fetch, unlimited: true, sleep: noWait });
    await expect(client.balance()).rejects.toMatchObject({ constructor: KeyRejected, code: '10004' });
    const other = new FakeBybit(Date.now, { key: 'another-key', secret: 'test-secret' });
    const second = connectAccount(bybit, 'demo', KEYS, { fetcher: other.fetch, unlimited: true, sleep: noWait }).client;
    await expect(second.keyInfo()).rejects.toMatchObject({ constructor: KeyRejected, code: '10003' });
  });

  it('signs as Bybit documents: hex HMAC-SHA256 of timestamp + key + recvWindow + query or body', () => {
    // Pinned: a change to the signing is a change to what Bybit sees.
    expect(signBybit('test-secret', '1700000000000', 'test-key', '5000', '{"category":"linear"}')).toBe('d715cb0aa121cb8e960f32859dda886b45f61606300b22904bf744773b7d8c05');
    expect(signBybit('test-secret', '1700000000000', 'test-key', '5000', 'category=linear&symbol=BTCUSDT')).toBe('9a7c8cfd6ba1a7c498aa4dd5a7f9cfbba01fcb6eebae734ffe0d775870a1a3fb');
  });

  it('reads public data with no key, and refuses a private call before sending it', async () => {
    const fake = new FakeBybit();
    fake.setPrice('BTC-USDT', '60000');
    const { client } = bybit.connect('live', null, { fetcher: fake.fetch, unlimited: true, sleep: noWait });
    const all = await client.instruments();
    expect(all.find(row => row.instId === 'BTC-USDT')).toEqual({ instId: 'BTC-USDT', contractValue: '1', lotSize: '0.001', minSize: '0.001', tickSize: '0.1', maxLeverage: 100, live: true });
    expect(await client.ticker('BTC-USDT')).toEqual({ last: '60000', bid: '59999.9', ask: '60000.1' });
    expect(fake.calls.every(call => call.startsWith('GET /v5/market/'))).toBe(true);
    await expect(client.balance()).rejects.toThrow(/needs a key/);
    expect(fake.calls.filter(call => !call.startsWith('GET /v5/market/'))).toEqual([]);
  });

  it('names USDT perpetuals COIN-USDT both ways, leaves out the rest, and follows Bybit\'s cursors', async () => {
    const { fake, client } = world();
    fake.sim.list('1000PEPE-USDT', { contractValue: '1', lotSize: '100', minSize: '100', tickSize: '0.0000001', maxLeverage: 50 });
    fake.setPrice('1000PEPE-USDT', '0.0105');
    fake.pageCap = 2;
    const all = await client.instruments();
    expect(all.map(row => row.instId).sort()).toEqual(['1000PEPE-USDT', 'BTC-USDT', 'ETH-USDT', 'SOL-USDT']);
    await client.setLeverage('1000PEPE-USDT', 10);
    await client.placeOrder({ instId: '1000PEPE-USDT', side: 'buy', type: 'post_only', price: '0.01', size: '1000', reduceOnly: false, clientOrderId: '9'.repeat(32), stop: '0.0095' });
    expect(creates(fake).at(-1)).toMatchObject({ symbol: '1000PEPEUSDT', side: 'Buy', qty: '1000', price: '0.01', timeInForce: 'PostOnly', positionIdx: 0 });
    for (const [i, price] of ['1990', '1980', '1970', '1960', '1950'].entries()) {
      await client.placeOrder({ instId: 'ETH-USDT', side: 'buy', type: 'post_only', price, size: '0.01', reduceOnly: false, clientOrderId: String(i).repeat(32), stop: '1900' });
    }
    const open = await client.openOrders();
    expect(open).toHaveLength(6);
    expect(open.find(row => row.instId === '1000PEPE-USDT')).toMatchObject({ type: 'post_only', price: '0.01', size: '1000', filled: '0', reduceOnly: false, stop: '0.0095', state: 'open' });
    expect(await client.openOrders('ETH-USDT')).toHaveLength(5);
    fake.setPrice('ETH-USDT', '1985');
    expect(await client.positions()).toEqual([{ instId: 'ETH-USDT', contracts: '0.01', entryPrice: '1990', leverage: expect.any(Number) }]);
    expect(await client.stops()).toEqual([expect.objectContaining({ instId: 'ETH-USDT', side: 'sell', trigger: '1900' })]);
    const fills = await client.fills(Date.now() - 60_000);
    expect(fills).toEqual([expect.objectContaining({ instId: 'ETH-USDT', side: 'buy', price: '1990', contracts: '0.01', clientOrderId: '0'.repeat(32) })]);
  });

  it('says what the key is: a sub-account\'s or the main account\'s, bound to IPs or not, read-only, expiring', async () => {
    const { fake, client } = world();
    expect(await client.keyInfo()).toEqual({ canTrade: true, accountId: String(fake.userID), subAccount: true, ipCount: 1, expiresAt: null });
    fake.isMaster = true;
    fake.ips = ['*'];
    fake.expiredAt = '2027-01-01T00:00:00Z';
    expect(await client.keyInfo()).toMatchObject({ subAccount: false, ipCount: 0, expiresAt: Date.parse('2027-01-01T00:00:00Z') });
    fake.readOnly = 1;
    expect(await client.keyInfo()).toMatchObject({ canTrade: false });
    fake.readOnly = 0;
    fake.permissions = { ContractTrade: [], Spot: ['SpotTrade'] };
    expect(await client.keyInfo()).toMatchObject({ canTrade: false });
  });

  it('reads and sets the modes: isolated margin for the account, one-way positions', async () => {
    const { fake, client } = world();
    expect(await client.modes()).toMatchObject({ oneWay: true, isolated: true });
    fake.sim.setModes({ oneWay: false, isolated: false });
    expect(await client.modes()).toEqual({ oneWay: false, isolated: false, detail: 'margin mode REGULAR_MARGIN, positions in hedge mode (both sides)' });
    await client.setModes();
    expect(await client.modes()).toMatchObject({ oneWay: true, isolated: true });
    await client.setModes();
    await client.setLeverage('BTC-USDT', 5);
    await client.setLeverage('BTC-USDT', 5); // 110043, not modified: passes
    expect(fake.sim.leverage.get('BTC-USDT')).toBe(5);
    // With an order resting, Bybit won't change the margin mode.
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'post_only', price: '50000', size: '0.001', reduceOnly: false, clientOrderId: '5'.repeat(32), stop: '49000' });
    fake.sim.isolated = false;
    await expect(client.setModes()).rejects.toMatchObject({ code: '3400045' });
  });

  it('reads a conditional order\'s stop-loss trigger only from a stop-loss', () => {
    const row = { stopOrderType: 'Stop', side: 'Sell', triggerPrice: '49000', triggerDirection: 2, reduceOnly: true, closeOnTrigger: true };
    expect(stopTrigger(row)).toBe('49000');
    expect(stopTrigger({ ...row, stopOrderType: 'PartialStopLoss', triggerDirection: null })).toBe('49000');
    expect(stopTrigger({ ...row, stopOrderType: 'StopLoss' })).toBe('49000');
    expect(stopTrigger({ ...row, triggerDirection: 1 })).toBeNull(); // a sell as the price rises: a take-profit
    expect(stopTrigger({ ...row, side: 'Buy', triggerDirection: 1 })).toBe('49000');
    expect(stopTrigger({ ...row, reduceOnly: false, closeOnTrigger: false })).toBeNull(); // a conditional that opens
    expect(stopTrigger({ ...row, stopOrderType: 'TakeProfit' })).toBeNull();
    expect(stopTrigger({ ...row, stopOrderType: 'PartialTakeProfit' })).toBeNull();
    expect(stopTrigger({ ...row, stopOrderType: 'TrailingStop' })).toBeNull();
    expect(stopTrigger({ ...row, triggerPrice: '0' })).toBeNull();
  });

  it('names its key variables BYBIT_<MODE>_<TRADER>_API_KEY and _SECRET', () => {
    expect(keyVarNames(bybit, 'demo', 'trader-phantom')).toEqual(['BYBIT_DEMO_TRADER_PHANTOM_API_KEY', 'BYBIT_DEMO_TRADER_PHANTOM_API_SECRET']);
    expect(bybit).toMatchObject({ name: 'bybit', label: 'Bybit', hasDemo: true, ipRequestsPerMinute: 7200 });
  });
});
