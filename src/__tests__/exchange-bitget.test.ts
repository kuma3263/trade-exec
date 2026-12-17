import { describe, expect, it } from 'vitest';
import { d } from '../decimal';
import { runConformance, STEPS, suitePassed } from '../exchange/conformance';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../exchange/errors';
import { UnprotectedOrderError } from '../exchange/guard';
import { connectAccount, keyVarNames } from '../exchange/registry';
import type { Exchange } from '../exchange/types';
import { bitget } from '../exchanges/bitget';
import { assertBodyBitget, BitgetClient, signBitget, unlimitedGates } from '../exchanges/bitget/client';
import { FakeBitget } from '../exchanges/bitget/fake';
import { RateGate } from '../exchange/gate';
import { KEYS, madeUpKeys, suiteAgainst } from './helpers';

const fast = { settleMs: 50, wait: async () => undefined };
const ID = (n: number) => n.toString(16).padStart(32, '0');

function setup(venue: 'demo' | 'live' = 'demo', fake = new FakeBitget()): { fake: FakeBitget; client: Exchange } {
  fake.setPrice('BTC-USDT', '60000');
  fake.setPrice('ETH-USDT', '2000');
  return { fake, client: connectAccount(bitget, venue, KEYS, { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined }).client };
}

/** The client itself, without the guard around it: proves its own checks. */
function bare(fake: FakeBitget, venue: 'demo' | 'live' = 'demo', keys: typeof KEYS | null = KEYS): BitgetClient {
  return bitget.connect(venue, keys, { fetcher: fake.fetch, unlimited: true }).client as BitgetClient;
}

/** A client whose answers are written by the test, for shapes the fake doesn't make. */
function canned(answers: Record<string, unknown>): BitgetClient {
  const fetcher = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (!(path in answers)) return new Response(JSON.stringify({ code: '40404', msg: 'not here', data: null }), { status: 400 });
    return new Response(JSON.stringify({ code: '00000', msg: 'success', requestTime: 1, data: answers[path] }), { status: 200 });
  }) as typeof fetch;
  return new BitgetClient('demo', { key: 'k', secret: 's', passphrase: 'p' }, { fetcher, ipGate: new RateGate(0), publicGate: new RateGate(0), gates: unlimitedGates() });
}

const entry = {
  symbol: 'BTCUSDT', productType: 'USDT-FUTURES', marginMode: 'isolated', marginCoin: 'USDT', size: '0.001', price: '59000', side: 'buy',
  orderType: 'limit', force: 'post_only', clientOid: ID(1), reduceOnly: 'NO', presetStopLossPrice: '57000',
};
const PLACE = '/api/v2/mix/order/place-order';
const MODIFY = '/api/v2/mix/order/modify-order';
const TPSL = '/api/v2/mix/order/place-tpsl-order';
const CANCEL_PLAN = '/api/v2/mix/order/cancel-plan-order';
const stopBody = { marginCoin: 'USDT', productType: 'USDT-FUTURES', symbol: 'BTCUSDT', planType: 'loss_plan', triggerPrice: '57000', triggerType: 'fill_price', executePrice: '0', holdSide: 'buy', size: '0.001', clientOid: ID(2) };

describe('the Bitget client', () => {
  it('passes every step of the conformance check against the fake, and leaves the sub-account as it found it', async () => {
    const { fake, client } = setup();
    const stranger = connectAccount(bitget, 'demo', madeUpKeys(bitget.keyParts), { fetcher: fake.fetch, unlimited: true, sleep: async () => undefined }).client;
    const results = await runConformance(client, suiteAgainst(stranger, (instId, price) => fake.setPrice(instId, price)));
    expect(results.filter(row => !row.ok)).toEqual([]);
    expect(results.map(row => row.step)).toEqual(Object.values(STEPS));
    expect(suitePassed(results)).toBe(true);
    expect(fake.held.size).toBe(0);
    expect(fake.sim.liveOrders()).toEqual([]);
    expect(fake.sim.liveStops()).toEqual([]);
    // Every order a limit; every one that can open carries its market stop.
    const orders = fake.posts.filter(post => post.path === PLACE).map(post => post.body);
    expect(orders.length).toBeGreaterThanOrEqual(5);
    for (const body of orders) {
      expect(body.orderType).toBe('limit');
      expect(body.marginMode).toBe('isolated');
      if (body.reduceOnly !== 'YES') expect(Number(body.presetStopLossPrice)).toBeGreaterThan(0);
      expect(body.presetStopLossExecutePrice).toBeUndefined();
    }
    // The entry's stop moved with its own client id, and the position's new stop is a sized, market stop-loss plan.
    const modify = fake.posts.find(post => post.path === MODIFY)!.body;
    expect(Object.keys(modify).sort()).toEqual(['newClientOid', 'newPresetStopLossPrice', 'orderId', 'productType', 'symbol']);
    const tpsl = fake.posts.find(post => post.path === TPSL)!.body;
    expect(tpsl).toMatchObject({ planType: 'loss_plan', executePrice: '0', holdSide: 'buy', size: '0.001' });
    for (const post of fake.posts.filter(row => row.path === CANCEL_PLAN)) expect(post.body.orderIdList).toHaveLength(1);
  });

  it('keeps our client id when an entry\'s stop moves, refuses to move one that is no longer resting, and protects every add', async () => {
    const { fake, client } = setup();
    const { orderId } = await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'post_only', price: '59000', size: '0.002', reduceOnly: false, clientOrderId: ID(10), stop: '57000' });
    await client.moveEntryStop({ instId: 'BTC-USDT', orderId, stop: '57500', requestId: ID(11) });
    const listed = (await client.openOrders('BTC-USDT')).find(row => row.orderId === orderId)!;
    expect(listed).toMatchObject({ clientOrderId: ID(10), stop: '57500', type: 'post_only', state: 'open' });

    fake.setPrice('BTC-USDT', '58900');
    expect(fake.held.get('BTC-USDT')!.contracts.toString()).toBe('0.002');
    const before = fake.posts.length;
    await expect(client.moveEntryStop({ instId: 'BTC-USDT', orderId, stop: '57600', requestId: ID(12) })).rejects.toThrow(ExchangeError);
    expect(fake.posts.length).toBe(before);
    expect((await client.stops('BTC-USDT')).map(row => row.trigger)).toEqual(['57500']);

    // An add with its own stop moves the position's one stop (Bitget keeps one), never leaving two.
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '59000', size: '0.001', reduceOnly: false, clientOrderId: ID(13), stop: '57800' });
    expect(fake.held.get('BTC-USDT')!.contracts.toString()).toBe('0.003');
    expect((await client.stops('BTC-USDT')).map(row => row.trigger)).toEqual(['57800']);
    expect(fake.unprotected()).toEqual([]);
  });

  it('lists a partly filled entry as resting, with what filled', async () => {
    const { fake, client } = setup();
    const { orderId } = await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '59000', size: '0.003', reduceOnly: false, clientOrderId: ID(20), stop: '57000' });
    const order = fake.sim.findOrder(orderId)!;
    order.state = 'partially_filled';
    order.filled = d('0.001');
    const listed = (await client.openOrders('BTC-USDT')).find(row => row.orderId === orderId);
    expect(listed).toMatchObject({ state: 'partially_filled', filled: '0.001', size: '0.003', clientOrderId: ID(20), stop: '57000' });
  });

  it('finds a reduce-only order Bitget answers without its id (it pushed an older one out) by our id', async () => {
    const { fake, client } = setup();
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '60100', size: '0.002', reduceOnly: false, clientOrderId: ID(30), stop: '58000' });
    const first = await client.placeOrder({ instId: 'BTC-USDT', side: 'sell', type: 'post_only', price: '66000', size: '0.002', reduceOnly: true, clientOrderId: ID(31) });
    const second = await client.placeOrder({ instId: 'BTC-USDT', side: 'sell', type: 'post_only', price: '65000', size: '0.002', reduceOnly: true, clientOrderId: ID(32) });
    expect(second.orderId).not.toBe(first.orderId);
    const open = await client.openOrders('BTC-USDT');
    expect(open.map(row => row.clientOrderId)).toEqual([ID(32)]);
    expect(open[0].orderId).toBe(second.orderId);
    expect(fake.calls).toContain('GET /api/v2/mix/order/detail');
  });

  it('checks the exact body before signing: a limit with its market stop, a stop moved never removed, one sized stop-loss plan, one plan cancelled', () => {
    expect(() => assertBodyBitget(PLACE, entry)).not.toThrow();
    expect(() => assertBodyBitget(PLACE, { ...entry, force: 'gtc' })).not.toThrow();
    expect(() => assertBodyBitget(PLACE, { ...entry, reduceOnly: 'YES', presetStopLossPrice: undefined })).not.toThrow();
    expect(() => assertBodyBitget(PLACE, { ...entry, presetStopLossExecutePrice: '0' })).not.toThrow();
    expect(() => assertBodyBitget(MODIFY, { symbol: 'BTCUSDT', productType: 'USDT-FUTURES', orderId: '1', newClientOid: ID(1), newPresetStopLossPrice: '57000' })).not.toThrow();
    expect(() => assertBodyBitget(TPSL, stopBody)).not.toThrow();
    expect(() => assertBodyBitget(CANCEL_PLAN, { productType: 'USDT-FUTURES', symbol: 'BTCUSDT', marginCoin: 'USDT', planType: 'loss_plan', orderIdList: [{ orderId: '9' }] })).not.toThrow();

    const { presetStopLossPrice: _, ...noStop } = entry;
    const refused: [string, string, unknown][] = [
      ['a market order', PLACE, { ...entry, orderType: 'market' }],
      ['no stop', PLACE, noStop],
      ['a stop of 0', PLACE, { ...entry, presetStopLossPrice: '0' }],
      ['a stop run as a limit', PLACE, { ...entry, presetStopLossExecutePrice: '56900' }],
      ['an IOC', PLACE, { ...entry, force: 'ioc' }],
      ['no price', PLACE, { ...entry, price: undefined }],
      ['cross margin', PLACE, { ...entry, marginMode: 'crossed' }],
      ['reduceOnly as a boolean', PLACE, { ...entry, reduceOnly: false }],
      ['a take-profit preset (a field never sent)', PLACE, { ...entry, presetStopSurplusPrice: '70000' }],
      ['a hedge-mode side', PLACE, { ...entry, tradeSide: 'open' }],
      ['a modify that moves the price', MODIFY, { symbol: 'BTCUSDT', orderId: '1', newClientOid: ID(1), newPresetStopLossPrice: '57000', newPrice: '58000' }],
      ['a modify that removes the stop', MODIFY, { symbol: 'BTCUSDT', orderId: '1', newClientOid: ID(1), newPresetStopLossPrice: '0' }],
      ['a modify with no client id', MODIFY, { symbol: 'BTCUSDT', orderId: '1', newPresetStopLossPrice: '57000' }],
      ['a whole-position stop', TPSL, { ...stopBody, planType: 'pos_loss' }],
      ['a take-profit plan', TPSL, { ...stopBody, planType: 'profit_plan' }],
      ['a stop-loss run as a limit', TPSL, { ...stopBody, executePrice: '56900' }],
      ['a stop-loss plan with no size', TPSL, { ...stopBody, size: undefined }],
      ['a cancel of every plan on the coin', CANCEL_PLAN, { productType: 'USDT-FUTURES', symbol: 'BTCUSDT', marginCoin: 'USDT', planType: 'loss_plan' }],
      ['a cancel of two plans', CANCEL_PLAN, { productType: 'USDT-FUTURES', symbol: 'BTCUSDT', planType: 'loss_plan', orderIdList: [{ orderId: '1' }, { orderId: '2' }] }],
      ['an order call this client never makes', '/api/v2/mix/order/close-positions', { symbol: 'BTCUSDT' }],
    ];
    for (const [what, path, body] of refused) expect(() => assertBodyBitget(path, body), what).toThrow(UnprotectedOrderError);
  });

  it('refuses an unprotected order, a market order, or a stop removed, before any request', async () => {
    const fake = new FakeBitget();
    fake.setPrice('BTC-USDT', '60000');
    const client = bare(fake);
    const order = { instId: 'BTC-USDT', side: 'buy' as const, type: 'limit' as const, price: '59000', size: '0.001', reduceOnly: false, clientOrderId: ID(40) };
    await expect(client.placeOrder(order)).rejects.toThrow(UnprotectedOrderError);
    await expect(client.placeOrder({ ...order, type: 'market' as 'limit', stop: '57000' })).rejects.toThrow(UnprotectedOrderError);
    await expect(client.placeOrder({ ...order, stop: '61000' })).rejects.toThrow(UnprotectedOrderError);
    await expect(client.moveEntryStop({ instId: 'BTC-USDT', orderId: '1', stop: '0', requestId: ID(41) })).rejects.toThrow(UnprotectedOrderError);
    await expect(client.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '', clientOrderId: ID(42) })).rejects.toThrow(UnprotectedOrderError);
    expect(client.requests).toBe(0);
    expect(fake.calls).toEqual([]);
  });

  it('refuses a stop on no position, or one on the wrong side, without placing anything', async () => {
    const { fake, client } = setup();
    await expect(client.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '57000', clientOrderId: ID(50) })).rejects.toThrow(/no BTC-USDT position/);
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '60100', size: '0.001', reduceOnly: false, clientOrderId: ID(51), stop: '58000' });
    await expect(client.placeStop({ instId: 'BTC-USDT', side: 'buy', trigger: '57000', clientOrderId: ID(52) })).rejects.toThrow(/would not close/);
    expect(fake.posts.filter(post => post.path === TPSL)).toEqual([]);
  });

  it('turns Bitget\'s codes into the service\'s errors', async () => {
    const { fake, client } = setup();
    const order = { instId: 'BTC-USDT', side: 'buy' as const, type: 'post_only' as const, price: '59000', size: '0.001', reduceOnly: false, clientOrderId: ID(60), stop: '57000' };

    fake.failNext(PLACE, { kind: 'code', code: '43118', msg: 'clientOrderId duplicate' });
    await expect(client.placeOrder(order)).rejects.toThrow(DuplicateClientId);
    fake.failNext(PLACE, { kind: 'code', code: '429', msg: 'Too Many Requests' });
    await expect(client.placeOrder(order)).rejects.toThrow(Busy);
    fake.failNext(PLACE, { kind: 'code', code: '22035', msg: 'Demo trading: open position too frequently' });
    await expect(client.placeOrder(order)).rejects.toThrow(Busy);
    // Bitget's own trouble on a write: it may have gone through, so it is looked up first.
    fake.failNext(PLACE, { kind: 'code', code: '45001', msg: 'Unknown error' });
    await expect(client.placeOrder(order)).rejects.toThrow(Uncertain);
    fake.failNext(PLACE, { kind: 'status', status: 502 });
    await expect(client.placeOrder(order)).rejects.toThrow(Uncertain);
    fake.failNext(PLACE, { kind: 'lose-answer' });
    await expect(client.placeOrder(order)).rejects.toThrow(Uncertain);
    expect((await client.findOrder('BTC-USDT', ID(60)))?.clientOrderId).toBe(ID(60));
    // ... and on a read it passes by itself.
    fake.failNext('/api/v2/mix/account/accounts', { kind: 'code', code: '40015', msg: 'System is abnormal, please try again later' });
    await expect(client.balance()).rejects.toThrow(Busy);
    // A read that times out, or answers 5xx, is tried again.
    fake.failNext('/api/v2/mix/position/all-position', { kind: 'timeout' });
    fake.failNext('/api/v2/mix/position/all-position', { kind: 'status', status: 503 });
    expect(await client.positions()).toEqual([]);
    // A parameter Bitget won't take is a plain refusal, not "busy".
    fake.failNext(PLACE, { kind: 'code', code: '40808', msg: 'Parameter verification exception size' });
    const refused = await client.placeOrder({ ...order, clientOrderId: ID(61) }).catch(error => error);
    expect(refused).toBeInstanceOf(ExchangeError);
    expect(refused).not.toBeInstanceOf(Busy);
    expect(refused).not.toBeInstanceOf(Uncertain);
    // A Unified Trading Account is named, with what to do.
    fake.failNext('/api/v2/mix/account/accounts', { kind: 'code', code: '40084', msg: 'You are in unified account mode, this interface is not supported' });
    await expect(client.balance()).rejects.toThrow(/Classic/);

    // A refused key: nothing more is sent with it.
    fake.failNext('/api/v2/mix/account/accounts', { kind: 'code', code: '40037', msg: 'Apikey does not exist' });
    await expect(client.balance()).rejects.toThrow(KeyRejected);
    expect(client.keyRejected).toBe(true);
    const sent = client.requests;
    await expect(client.positions()).rejects.toThrow(KeyRejected);
    expect(client.requests).toBe(sent);
  });

  it('answers gone for an order or a plan already filled, cancelled or unknown, and cancels a plan by its one id', async () => {
    const { fake, client } = setup();
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '60100', size: '0.001', reduceOnly: false, clientOrderId: ID(70), stop: '58000' });
    const { orderId } = await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'post_only', price: '59000', size: '0.001', reduceOnly: false, clientOrderId: ID(71), stop: '57000' });
    expect(await client.cancelOrder('BTC-USDT', orderId)).toBe('cancelled');
    expect(await client.cancelOrder('BTC-USDT', orderId)).toBe('gone');
    expect(await client.cancelOrder('BTC-USDT', '999')).toBe('gone');

    const added = await client.placeStop({ instId: 'BTC-USDT', side: 'sell', trigger: '58500', clientOrderId: ID(72) });
    const stops = await client.stops('BTC-USDT');
    expect(stops.map(row => [row.trigger, row.side])).toEqual([['58000', 'sell'], ['58500', 'sell']]);
    expect(await client.cancelStop('BTC-USDT', stops[0].stopId)).toBe('cancelled');
    expect(await client.cancelStop('BTC-USDT', stops[0].stopId)).toBe('gone');
    expect((await client.stops('BTC-USDT')).map(row => row.stopId)).toEqual([added.stopId]);
    const cancels = fake.posts.filter(post => post.path === CANCEL_PLAN);
    expect(cancels).toHaveLength(1);
    expect(cancels[0].body).toMatchObject({ planType: 'pos_loss', orderIdList: [{ orderId: stops[0].stopId }] });
    // A plan cancelled between the read and the cancel is gone too.
    fake.failNext(CANCEL_PLAN, { kind: 'code', code: '43020', msg: 'The TP/SL order does not exist' });
    expect(await client.cancelStop('BTC-USDT', added.stopId!)).toBe('gone');
  });

  it('reads a take-profit plan as no stop, and a stop-loss plan of either kind as the side that closes', async () => {
    const client = canned({
      '/api/v2/mix/order/orders-plan-pending': {
        entrustedList: [
          { planType: 'pos_loss', symbol: 'ETHUSDT', orderId: '1', clientOid: '', triggerPrice: '1900', side: 'buy', size: '' },
          { planType: 'loss_plan', symbol: 'ETHUSDT', orderId: '2', clientOid: ID(1), triggerPrice: '2100', side: 'sell', size: '0.5' },
          { planType: 'pos_profit', symbol: 'ETHUSDT', orderId: '3', clientOid: '', triggerPrice: '2500', side: 'buy', size: '' },
          { planType: 'moving_plan', symbol: 'ETHUSDT', orderId: '4', clientOid: '', triggerPrice: '2050', side: 'buy', size: '0.5' },
        ],
        endId: '4',
      },
    });
    expect(await client.stops()).toEqual([
      { stopId: '1', clientOrderId: null, instId: 'ETH-USDT', side: 'sell', trigger: '1900' },
      { stopId: '2', clientOrderId: ID(1), instId: 'ETH-USDT', side: 'buy', trigger: '2100' },
      { stopId: '3', clientOrderId: null, instId: 'ETH-USDT', side: 'sell', trigger: null },
      { stopId: '4', clientOrderId: null, instId: 'ETH-USDT', side: 'sell', trigger: null },
    ]);
  });

  it('names USDT perpetuals COIN-USDT both ways, sized in the coin, and leaves out the rest', async () => {
    const client = canned({
      '/api/v2/mix/market/contracts': [
        { symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', minTradeNum: '0.0001', priceEndStep: '1', pricePlace: '1', sizeMultiplier: '0.0001', symbolType: 'perpetual', symbolStatus: 'normal', maxLever: '125', supportMarginCoins: ['USDT'] },
        { symbol: '1000PEPEUSDT', baseCoin: '1000PEPE', quoteCoin: 'USDT', minTradeNum: '100', priceEndStep: '5', pricePlace: '7', sizeMultiplier: '1', symbolType: 'perpetual', symbolStatus: 'maintain', maxLever: '50', supportMarginCoins: ['USDT'] },
        { symbol: 'ETHUSDT_251226', baseCoin: 'ETH', quoteCoin: 'USDT', minTradeNum: '0.01', priceEndStep: '1', pricePlace: '2', sizeMultiplier: '0.01', symbolType: 'delivery', symbolStatus: 'normal', maxLever: '50' },
      ],
      '/api/v2/mix/position/all-position': [
        { symbol: '1000PEPEUSDT', holdSide: 'short', total: '300', openPriceAvg: '0.0123455', leverage: '5' },
        { symbol: 'BTCUSDT', holdSide: 'long', total: '0', openPriceAvg: '0', leverage: '5' },
      ],
    });
    expect(await client.instruments()).toEqual([
      { instId: 'BTC-USDT', contractValue: '1', lotSize: '0.0001', minSize: '0.0001', tickSize: '0.1', maxLeverage: 125, live: true },
      { instId: '1000PEPE-USDT', contractValue: '1', lotSize: '1', minSize: '100', tickSize: '0.0000005', maxLeverage: 50, live: false },
    ]);
    expect(await client.positions()).toEqual([{ instId: '1000PEPE-USDT', contracts: '-300', entryPrice: '0.0123455', leverage: 5 }]);
    expect(await client.positions('BTC-USDT')).toEqual([]);
  });

  it('carries our client id on every fill, an order placed elsewhere looked up', async () => {
    const { fake, client } = setup();
    const since = Date.now() - 1_000;
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '60100', size: '0.002', reduceOnly: false, clientOrderId: ID(80), stop: '58000' });
    // An order the other client (or an earlier run) placed: this one has never seen its id.
    await fake.sim.placeOrder({ instId: 'BTC-USDT', side: 'sell', type: 'limit', price: d('59900'), size: d('0.001'), reduceOnly: true, clientId: ID(81), sl: null });
    fake.setPrice('BTC-USDT', '50000');
    const fills = await client.fills(since);
    expect(fills.map(row => [row.clientOrderId, row.side, row.contracts])).toEqual([[null, 'sell', '0.001'], [ID(81), 'sell', '0.001'], [ID(80), 'buy', '0.002']]);
    expect(Number(fills[2].fee)).toBeGreaterThan(0);
    expect(fills.every(row => row.instId === 'BTC-USDT' && row.at > 0)).toBe(true);
  });

  it('says what the key is: a sub-account\'s or the main account\'s, bound to IPs or not, read-only', async () => {
    const fake = new FakeBitget();
    const client = bare(fake);
    expect(await client.keyInfo()).toEqual({ canTrade: true, accountId: fake.userId, subAccount: true, ipCount: 1, expiresAt: null });
    fake.parentId = Number(fake.userId);
    fake.ips = '203.0.113.7,198.51.100.2';
    expect(await client.keyInfo()).toMatchObject({ subAccount: false, ipCount: 2 });
    fake.parentId = 0;
    fake.ips = '';
    fake.authorities = ['coor', 'cpor'];
    expect(await client.keyInfo()).toMatchObject({ canTrade: false, subAccount: null, ipCount: 0 });
    fake.ips = null;
    expect((await client.keyInfo()).ipCount).toBeNull();
  });

  it('reads and sets the modes: one-way positions, single-asset margin, each coin isolated', async () => {
    const { fake, client } = setup();
    fake.sim.oneWay = false;
    fake.assetMode = 'union';
    fake.marginModes.set('BTC-USDT', 'crossed');
    fake.marginModes.set('ETH-USDT', 'crossed');
    expect(await client.modes()).toMatchObject({ oneWay: false, isolated: false });
    await client.setModes();
    expect(await client.modes()).toMatchObject({ oneWay: true, isolated: true });
    await client.setLeverage('ETH-USDT', 5);
    expect(fake.marginModes.get('ETH-USDT')).toBe('isolated');
    expect(fake.sim.leverage.get('ETH-USDT')).toBe(5);
    expect(fake.posts.map(post => post.path).filter(path => path.includes('/account/set-'))).toEqual([
      '/api/v2/mix/account/set-position-mode', '/api/v2/mix/account/set-asset-mode', '/api/v2/mix/account/set-margin-mode',
      '/api/v2/mix/account/set-margin-mode', '/api/v2/mix/account/set-leverage',
    ]);
  });

  it('signs as Bitget documents: Base64 HMAC-SHA256 of timestamp + METHOD + path?query + body; a wrong secret or passphrase is a refused key', async () => {
    expect(signBitget('test-secret', '1700000000000', 'POST', PLACE, '{"symbol":"BTCUSDT","productType":"USDT-FUTURES"}')).toBe('tYaUs80enenHG3sKCm5lb6pFz1oyPx62+rmQNWtc5Ts=');
    expect(signBitget('test-secret', '1700000000000', 'GET', '/api/v2/mix/position/all-position?productType=USDT-FUTURES&marginCoin=USDT', '')).toBe('emMGWZYOKLrKcY7c96aEdPN08lIrCJPljM8GHg/xefg=');
    const wrongSecret = bare(new FakeBitget({ secret: 'another-secret' }));
    await expect(wrongSecret.balance()).rejects.toThrow(KeyRejected);
    const wrongPass = bare(new FakeBitget({ passphrase: 'another-pass' }));
    await expect(wrongPass.balance()).rejects.toThrow(KeyRejected);
  });

  it('reads public data with no key, and refuses a private call before sending it', async () => {
    const fake = new FakeBitget();
    fake.setPrice('BTC-USDT', '60000');
    const client = bare(fake, 'live', null);
    expect((await client.instruments()).map(row => row.instId)).toEqual(['BTC-USDT', 'ETH-USDT', 'SOL-USDT']);
    expect(await client.ticker('BTC-USDT')).toEqual({ last: '60000', bid: '59999.9', ask: '60000.1' });
    await expect(client.balance()).rejects.toThrow(/needs a key/);
    expect(fake.headers.every(headers => !('access-key' in headers))).toBe(true);
  });

  it('marks every demo request paptrading: 1, and no live one', async () => {
    const demo = setup('demo');
    await demo.client.balance();
    await demo.client.ticker('BTC-USDT');
    expect(demo.fake.headers.length).toBeGreaterThan(0);
    expect(demo.fake.headers.every(headers => headers.paptrading === '1')).toBe(true);
    const live = setup('live');
    await live.client.balance();
    await live.client.ticker('BTC-USDT');
    expect(live.fake.headers.some(headers => 'paptrading' in headers)).toBe(false);
  });

  it('names its key variables BITGET_<MODE>_<TRADER>_API_KEY, _SECRET and _PASSPHRASE', () => {
    expect(bitget).toMatchObject({ name: 'bitget', label: 'Bitget', hasDemo: true, envPrefix: 'BITGET' });
    expect(keyVarNames(bitget, 'live', 'trader-phantom')).toEqual(['BITGET_LIVE_TRADER_PHANTOM_API_KEY', 'BITGET_LIVE_TRADER_PHANTOM_API_SECRET', 'BITGET_LIVE_TRADER_PHANTOM_API_PASSPHRASE']);
  });
});
