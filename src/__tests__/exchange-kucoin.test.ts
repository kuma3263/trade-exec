import { describe, expect, it } from 'vitest';
import { runConformance, STEPS, suitePassed } from '../exchange/conformance';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../exchange/errors';
import { UnprotectedOrderError } from '../exchange/guard';
import { connectAccount, keyVarNames } from '../exchange/registry';
import { assertBodyKucoin, AMEND, bodyText, instIdOf, kucoinSymbol, PLACE, signKucoin, signPassphrase } from '../exchanges/kucoin/client';
import { FakeKucoin } from '../exchanges/kucoin/fake';
import { kucoin } from '../exchanges/kucoin';
import { KEYS, madeUpKeys, suiteAgainst } from './helpers';

const fakeClient = (keys: Record<string, string> = KEYS) => {
  const fake = new FakeKucoin();
  fake.setPrice('BTC-USDT', '60000');
  const { client, quiet } = connectAccount(kucoin, 'live', keys, { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined });
  return { fake, client, quiet };
};
const fast = { settleMs: 50, wait: async () => undefined };
const entry = (id: string) => ({ instId: 'BTC-USDT', side: 'buy' as const, type: 'post_only' as const, price: '50000', size: '1', reduceOnly: false, clientOrderId: id.repeat(32), stop: '49000' });
const places = (fake: FakeKucoin) => fake.posts.filter(post => post.path === PLACE).map(post => post.body);

describe('the KuCoin client (UTA futures)', () => {
  it('passes every step of the conformance check, and leaves the sub-account as it found it', async () => {
    const { fake, client } = fakeClient();
    const stranger = connectAccount(kucoin, 'live', madeUpKeys(kucoin.keyParts), { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined }).client;
    const results = await runConformance(client, suiteAgainst(stranger, (instId, price) => fake.setPrice(instId, price)));
    expect(results.filter(result => !result.ok)).toEqual([]);
    expect(results.map(result => result.step)).toEqual(Object.values(STEPS));
    expect(suitePassed(results)).toBe(true);
    expect(fake.held.size).toBe(0);
    expect(fake.liveOrders()).toEqual([]);
    expect(fake.liveStops()).toEqual([]);
    const bodies = places(fake);
    const plain = bodies.filter(body => body.triggerPrice === undefined);
    const conditional = bodies.filter(body => body.triggerPrice !== undefined);
    // Every order is a limit; every one that can open carried its stop, run at the market.
    expect(plain.filter(body => body.orderType !== 'LIMIT')).toEqual([]);
    expect(plain.filter(body => body.reduceOnly !== true && !body.slTriggerPrice)).toEqual([]);
    expect(plain.filter(body => 'slOrderPrice' in body || 'closeOrder' in body)).toEqual([]);
    // The only market orders are stop-losses on the position: conditional, reduce-only, with our id.
    expect(conditional.length).toBeGreaterThan(0);
    expect(conditional.filter(body => body.orderType !== 'MARKET' || body.reduceOnly !== true || !body.clientOid)).toEqual([]);
    expect(bodies.every(body => body.marginMode === 'ISOLATED' && body.sizeUnit === 'UNIT')).toBe(true);
    // The amend moved the stop alone, written as a number.
    const amends = fake.posts.filter(post => post.path === AMEND);
    expect(amends.length).toBeGreaterThan(0);
    expect(amends.every(post => typeof post.body.slTriggerPrice === 'number' && Object.keys(post.body).sort().join() === 'orderId,slTriggerPrice,slTriggerPriceType,symbol')).toBe(true);
  });

  it('an entry\'s stop shows as KuCoin\'s own conditional order once it fills, without our id; a take-profit trigger shows with no stop', async () => {
    const { fake, client } = fakeClient();
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '60100', size: '2', reduceOnly: false, clientOrderId: 'a'.repeat(32), stop: '58000' });
    expect(await client.positions('BTC-USDT')).toEqual([{ instId: 'BTC-USDT', contracts: '2', entryPrice: '60000', leverage: 1 }]);
    const [stop] = await client.stops('BTC-USDT');
    expect(stop).toMatchObject({ instId: 'BTC-USDT', side: 'sell', trigger: '58000', clientOrderId: null });
    fake.directions.set(stop.stopId, 'UP');
    expect((await client.stops())[0].trigger).toBeNull();
  });

  it('the body check refuses anything but a protected limit, a reduce-only stop-loss, or an amend of the stop', () => {
    const order = { tradeType: 'FUTURES', symbol: 'XBTUSDTM', side: 'BUY', orderType: 'LIMIT', size: '1', sizeUnit: 'UNIT', price: '50000', postOnly: false, reduceOnly: false, marginMode: 'ISOLATED', clientOid: 'a'.repeat(32) };
    const stop = { tradeType: 'FUTURES', symbol: 'XBTUSDTM', side: 'SELL', orderType: 'MARKET', size: '1', sizeUnit: 'UNIT', reduceOnly: true, marginMode: 'ISOLATED', clientOid: 'b'.repeat(32), triggerDirection: 'DOWN', triggerPrice: '49000', triggerPriceType: 'TP' };
    expect(() => assertBodyKucoin(PLACE, { ...order, slTriggerPrice: '49000', slTriggerPriceType: 'TP' })).not.toThrow();
    expect(() => assertBodyKucoin(PLACE, { ...order, postOnly: true, slTriggerPrice: '49000' })).not.toThrow();
    expect(() => assertBodyKucoin(PLACE, { ...order, side: 'SELL', reduceOnly: true })).not.toThrow();
    expect(() => assertBodyKucoin(PLACE, stop)).not.toThrow();
    expect(() => assertBodyKucoin(AMEND, { symbol: 'XBTUSDTM', orderId: '1', slTriggerPrice: '48000', slTriggerPriceType: 'TP' })).not.toThrow();
    const refused: [string, unknown, RegExp][] = [
      [PLACE, order, /no stop-loss/],
      [PLACE, { ...order, slTriggerPrice: '0' }, /no stop-loss/],
      [PLACE, { ...order, slTriggerPrice: '' }, /no stop-loss/],
      [PLACE, { ...order, reduceOnly: 'true', slTriggerPrice: undefined }, /no stop-loss/],
      [PLACE, { ...order, slTriggerPrice: '49000', slOrderPrice: '48900' }, /not a market stop/],
      [PLACE, { ...order, orderType: 'MARKET', slTriggerPrice: '49000' }, /never sent/],
      [PLACE, { ...order, price: '', slTriggerPrice: '49000' }, /needs its price/],
      [PLACE, { ...order, side: 'SELL', reduceOnly: true, closeOrder: true }, /closeOrder/],
      [PLACE, { ...order, tradeType: 'SPOT', slTriggerPrice: '49000' }, /FUTURES/],
      [PLACE, { ...stop, reduceOnly: false }, /not reduce-only/],
      [PLACE, { ...stop, orderType: 'LIMIT', price: '49000' }, /only ever a stop-loss/],
      [PLACE, { ...stop, triggerDirection: 'UP' }, /not a stop-loss/],
      [PLACE, { ...stop, clientOid: '' }, /clientOid/],
      [PLACE, { ...stop, triggerPrice: '0' }, /trigger price/],
      [PLACE, { ...stop, slTriggerPrice: '48000' }, /never sends slTriggerPrice/],
      [AMEND, { symbol: 'XBTUSDTM', orderId: '1', slTriggerPrice: '0' }, /never removed/],
      [AMEND, { symbol: 'XBTUSDTM', orderId: '1' }, /never removed/],
      [AMEND, { symbol: 'XBTUSDTM', orderId: '1', slTriggerPrice: '48000', newPrice: '51000' }, /only moves the stop/],
      [AMEND, { symbol: 'XBTUSDTM', orderId: '1', slTriggerPrice: '48000', newSize: '2' }, /only moves the stop/],
      ['/api/ua/v2/unified/order/close', order, /no order is sent/],
      [PLACE, [order], /not one object/],
    ];
    for (const [path, body, why] of refused) expect(() => assertBodyKucoin(path, body), JSON.stringify(body)).toThrow(why);
    expect(() => assertBodyKucoin(PLACE, order)).toThrow(UnprotectedOrderError);
  });

  it('writes the amend\'s stop as a number with its exact digits, and nothing else changes', () => {
    expect(bodyText(AMEND, { symbol: 'PEPEUSDTM', orderId: '1', slTriggerPrice: '0.0000000012', slTriggerPriceType: 'TP' })).toBe('{"symbol":"PEPEUSDTM","orderId":"1","slTriggerPrice":0.0000000012,"slTriggerPriceType":"TP"}');
    expect(bodyText(PLACE, { slTriggerPrice: '49000' })).toBe('{"slTriggerPrice":"49000"}');
  });

  it('refuses an unprotected order before any request: in the guard, and in the client itself', async () => {
    const { fake, client } = fakeClient();
    const bare = kucoin.connect('live', KEYS, { fetcher: fake.fetch, unlimited: true }).client;
    for (const target of [client, bare]) {
      await expect(target.placeOrder({ ...entry('c'), stop: undefined })).rejects.toThrow(UnprotectedOrderError);
      await expect(target.placeOrder({ ...entry('c'), type: 'market' as 'limit' })).rejects.toThrow(/never sent/);
      await expect(target.placeOrder({ ...entry('c'), stop: '51000' })).rejects.toThrow(/not below/);
      await expect(target.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '0', clientOrderId: 'd'.repeat(32) })).rejects.toThrow(/never removed/);
      await expect(target.moveEntryStop({ instId: 'BTC-USDT', orderId: '1', stop: '', requestId: 'r' })).rejects.toThrow(/never removed/);
      expect(target.requests).toBe(0);
    }
    expect(fake.calls).toEqual([]);
  });

  it('turns KuCoin\'s codes into the service\'s errors', async () => {
    const { fake, client } = fakeClient();
    const { orderId } = await client.placeOrder(entry('e'));
    await expect(client.placeOrder(entry('e'))).rejects.toBeInstanceOf(DuplicateClientId);
    expect(await client.cancelOrder('BTC-USDT', orderId)).toBe('cancelled');
    expect(await client.cancelOrder('BTC-USDT', orderId)).toBe('gone');
    expect(await client.cancelStop('BTC-USDT', '424242')).toBe('gone');
    expect(await client.findOrder('BTC-USDT', 'f'.repeat(32))).toBeNull();

    // A read is tried three times before it is Busy; a write is never sent again.
    for (let i = 0; i < 3; i++) fake.failNext('/api/ua/v2/unified/position/open-list', { kind: 'code', code: '429000', msg: 'Too Many Requests' });
    await expect(client.positions()).rejects.toBeInstanceOf(Busy);
    fake.failNext('/api/ua/v2/unified/position/open-list', { kind: 'status', status: 502 });
    expect(await client.positions()).toEqual([]);
    const posted = fake.posts.length;
    fake.failNext(PLACE, { kind: 'status', status: 429 });
    await expect(client.placeOrder(entry('1'))).rejects.toBeInstanceOf(Busy);
    fake.failNext(PLACE, { kind: 'code', code: '400002', msg: 'KC-API-TIMESTAMP Invalid' });
    await expect(client.placeOrder(entry('2'))).rejects.toBeInstanceOf(Busy);
    fake.failNext(PLACE, { kind: 'lose-answer' });
    await expect(client.placeOrder(entry('3'))).rejects.toBeInstanceOf(Uncertain);
    fake.failNext(PLACE, { kind: 'status', status: 503 });
    await expect(client.placeOrder(entry('4'))).rejects.toBeInstanceOf(Uncertain);
    fake.failNext(PLACE, { kind: 'code', code: '500000', msg: 'Internal Server Error' });
    await expect(client.placeOrder(entry('5'))).rejects.toBeInstanceOf(Uncertain);
    expect(fake.posts.length - posted).toBe(5);
    // The order whose answer was lost was placed: found by its id.
    expect(await client.findOrder('BTC-USDT', '3'.repeat(32))).toMatchObject({ clientOrderId: '3'.repeat(32), state: 'open' });

    const refusal = await client.placeOrder({ ...entry('6'), size: '1000000' }).catch(error => error);
    expect(refusal).toBeInstanceOf(ExchangeError);
    expect(refusal).toMatchObject({ code: '116150', detail: 'Insufficient available margin.' });

    fake.failNext('/api/ua/v2/unified/account/overview', { kind: 'code', code: '400006', msg: 'Invalid request ip' });
    await expect(client.balance()).rejects.toBeInstanceOf(KeyRejected);
    expect(client.keyRejected).toBe(true);
    const sent = client.requests;
    await expect(client.positions()).rejects.toBeInstanceOf(KeyRejected);
    expect(client.requests).toBe(sent);
  });

  it('a wrong secret or passphrase is a rejected key: the fake checks the version-3 signature', async () => {
    for (const keys of [{ ...KEYS, SECRET: 'wrong' }, { ...KEYS, PASSPHRASE: 'wrong' }, { ...KEYS, KEY: 'wrong' }]) {
      const { client } = fakeClient(keys);
      await expect(client.keyInfo()).rejects.toBeInstanceOf(KeyRejected);
      expect(client.keyRejected).toBe(true);
    }
    const { client } = fakeClient();
    expect((await client.keyInfo()).canTrade).toBe(true);
  });

  it('reads public data with no key, and sends no key with it', async () => {
    const fake = new FakeKucoin();
    fake.setPrice('BTC-USDT', '60000');
    const { client } = connectAccount(kucoin, 'live', null, { fetcher: fake.fetch, unlimited: true });
    const all = await client.instruments();
    expect(all.find(row => row.instId === 'BTC-USDT')).toEqual({ instId: 'BTC-USDT', contractValue: '0.001', lotSize: '1', minSize: '1', tickSize: '0.1', maxLeverage: 100, live: true });
    expect(all.find(row => row.instId === 'DOGE-USDT')?.contractValue).toBe('100');
    expect(all.map(row => row.instId)).not.toContain('BTC-USD');
    expect(all).toHaveLength(4);
    expect(await client.ticker('BTC-USDT')).toEqual({ last: '60000', bid: '59999.9', ask: '60000.1' });
    await expect(client.balance()).rejects.toThrow(/needs a key/);
    expect(fake.keyed.every(keyed => !keyed)).toBe(true);
  });

  it('has no demo', () => {
    expect(kucoin.hasDemo).toBe(false);
    expect(() => kucoin.connect('demo', KEYS)).toThrow(/no demo/);
    expect(() => connectAccount(kucoin, 'demo', null)).toThrow(/no demo/);
  });

  it('names contracts as KuCoin does, and its keys as the registry does', () => {
    expect(kucoinSymbol('BTC-USDT')).toBe('XBTUSDTM');
    expect(kucoinSymbol('ETH-USDT')).toBe('ETHUSDTM');
    expect(kucoinSymbol('XAUT-USDT')).toBe('XAUTUSDTM');
    expect(() => kucoinSymbol('BTC-USD')).toThrow(/not a COIN-USDT perpetual/);
    expect(instIdOf('XBTUSDTM')).toBe('BTC-USDT');
    expect(instIdOf('PEPEUSDTM')).toBe('PEPE-USDT');
    expect(instIdOf('XBTUSDM')).toBeNull();
    expect(instIdOf('XBTUSDCM')).toBeNull();
    expect(instIdOf('XBTMZ26')).toBeNull();
    expect(keyVarNames(kucoin, 'live', 'trader-phantom')).toEqual(['KUCOIN_LIVE_TRADER_PHANTOM_API_KEY', 'KUCOIN_LIVE_TRADER_PHANTOM_API_SECRET', 'KUCOIN_LIVE_TRADER_PHANTOM_API_PASSPHRASE']);
    expect(kucoin).toMatchObject({ name: 'kucoin', label: 'KuCoin', envPrefix: 'KUCOIN', ipRequestsPerMinute: 4000 });
  });

  it('reads what KuCoin says about the key', async () => {
    const { fake, client } = fakeClient();
    expect(await client.keyInfo()).toEqual({ canTrade: true, accountId: String(fake.uid), subAccount: true, ipCount: 1, expiresAt: null });
    Object.assign(fake, { isMaster: true, parentUid: null, permission: 'General', ipWhitelist: '', expiredAt: 1_800_000_000_000 });
    expect(await client.keyInfo()).toEqual({ canTrade: false, accountId: String(fake.uid), subAccount: false, ipCount: 0, expiresAt: 1_800_000_000_000 });
    Object.assign(fake, { isMaster: false, ipWhitelist: null, permission: 'General,Spot,Unified' });
    expect(await client.keyInfo()).toMatchObject({ canTrade: true, subAccount: true, ipCount: null });
  });

  it('one-way is a unified account; isolated is every contract isolated, which setModes and setLeverage put right', async () => {
    const { fake, client } = fakeClient();
    expect(await client.modes()).toMatchObject({ oneWay: true, isolated: true });
    fake.marginModes.set('XBTUSDTM', 'CROSS');
    fake.marginModes.set('ETHUSDTM', 'CROSS');
    expect(await client.modes()).toMatchObject({ oneWay: true, isolated: false, detail: expect.stringMatching(/2 of 4/) });
    await client.setModes();
    expect(await client.modes()).toMatchObject({ isolated: true });

    fake.marginModes.set('XBTUSDTM', 'CROSS');
    await expect(client.placeOrder(entry('7'))).rejects.toMatchObject({ code: '116218' });
    await client.setLeverage('BTC-USDT', 5);
    expect(fake.modeOf('XBTUSDTM')).toBe('ISOLATED');
    expect(fake.leverage.get('BTC-USDT')).toBe(5);
    await client.placeOrder(entry('8'));

    fake.accountMode = 'CLASSIC';
    expect(await client.modes()).toMatchObject({ oneWay: false, isolated: false, detail: expect.stringMatching(/CLASSIC/) });
    await expect(client.setModes()).rejects.toThrow(/Unified Trading Account/);
  });

  it('finds a fill\'s clientOid through the order when KuCoin\'s fill comes without it, once', async () => {
    const { fake, client } = fakeClient();
    const since = Date.now() - 1_000;
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '60100', size: '1', reduceOnly: false, clientOrderId: 'a'.repeat(32), stop: '58000' });
    // Another sub-account client, as after a restart: it never saw the order placed.
    const other = connectAccount(kucoin, 'live', KEYS, { fetcher: fake.fetch, unlimited: true }).quiet;
    const [fill] = await other.fills(since);
    expect(fill).toMatchObject({ instId: 'BTC-USDT', side: 'buy', price: '60000', contracts: '1', clientOrderId: 'a'.repeat(32) });
    expect(fill.at).toBeGreaterThanOrEqual(since);
    const lookups = fake.calls.filter(call => call.endsWith('/order/detail')).length;
    expect(lookups).toBe(1);
    await other.fills(since);
    expect(fake.calls.filter(call => call.endsWith('/order/detail')).length).toBe(lookups);
  });

  it('signs as KuCoin documents it (pinned vectors, worked out with openssl)', () => {
    expect(signKucoin('test-secret', '1765400000000', 'POST', '/api/ua/v2/unified/order/cancel', '{"tradeType":"FUTURES","symbol":"XBTUSDTM","orderId":"1"}')).toBe('Hc6o0B+xThjttJ8ov3QJF77LGAN8WlR0zfqrTzMNQNU=');
    expect(signKucoin('test-secret', '1765400000000', 'GET', '/api/ua/v2/unified/order/open-list?tradeType=FUTURES&symbol=XBTUSDTM', '')).toBe('lqQssDs5LD/7GGZuIdNV2MkLoycJ1puO/UyZfyIqgPs=');
    expect(signPassphrase('test-secret', 'test-pass')).toBe('+KGfNXdTCAFagUD1lg/kgwlqIgMFeba97YWwVk6avzw=');
  });
});
