import { describe, expect, it } from 'vitest';
import { RateGate } from '../exchange/gate';
import { assertProtected, UnprotectedOrderError } from '../exchange/guard';
import { assertBodyProtected, BlofinClient, signBlofin } from '../exchanges/blofin/client';
import { reconcile } from '../reconcile';
import { btcEntry, btcPosition, closed, ethPosition, orderPosts, pass, push, texts, world } from './helpers';

const KEYS = { key: 'test-key', secret: 'test-secret', passphrase: 'test-pass' };

describe('the second rule: every order is a limit, even one at the market price', () => {
  it('refuses a market order, typed or in the body, and an order with no price', () => {
    expect(() => assertProtected({ side: 'buy', type: 'market', reduceOnly: false, stop: '90' })).toThrow(/never sent/);
    expect(() => assertProtected({ side: 'sell', type: 'market', reduceOnly: true })).toThrow(/never sent/);
    expect(() => assertProtected({ side: 'sell', type: 'limit', reduceOnly: true })).toThrow(/needs its price/);
    expect(() => assertProtected({ side: 'sell', type: 'limit', reduceOnly: true, price: '100' })).not.toThrow();
    expect(() => assertBodyProtected({ orderType: 'market', reduceOnly: 'true' })).toThrow(/never sent/);
    expect(() => assertBodyProtected({ orderType: 'post_only', reduceOnly: 'true' })).toThrow(/needs its price/);
  });

  it('cannot reach BloFin\'s close-at-market endpoint at all', async () => {
    const client = new BlofinClient('live', KEYS, { gate: new RateGate(0), fetcher: async () => { throw new Error('nothing may be sent'); } });
    const request = (client as unknown as { request(method: string, path: string, params?: object, body?: unknown): Promise<unknown> }).request.bind(client);
    await expect(request('POST', '/api/v1/trade/close-position', {}, {})).rejects.toThrow(/may not call/);
  });

  it('sends no market order through a whole trade: entry, stop past the price, part, close, cancel', async () => {
    const w = world();
    await push(w, { positions: [ethPosition(w)] });
    w.fake.setPrice('ETH-USDT', '2000.01');
    await pass(w);
    await push(w, { positions: [ethPosition(w)], entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [ethPosition(w), btcPosition(w)] });
    await push(w, { positions: [ethPosition(w), btcPosition(w, { size: '0.005' })] });
    await pass(w, 31_000);
    await push(w, { positions: [ethPosition(w, { stop: '2000' }), btcPosition(w, { size: '0.005' })] });
    await push(w, { closed: [closed(w, 'd1', 'MESSAGE'), closed(w, 'd2', 'STOP', { instId: 'ETH-USDT', direction: 'SHORT' })] });
    await pass(w, 31_000);
    await pass(w);
    expect(w.fake.held.size).toBe(0);
    expect(orderPosts(w.fake).length).toBeGreaterThan(4);
    expect(orderPosts(w.fake).filter(body => body.orderType !== 'limit' && body.orderType !== 'post_only')).toEqual([]);
    expect(orderPosts(w.fake).every(body => /^\d+(\.\d+)?$/.test(body.price))).toBe(true);
    expect(w.fake.calls.filter(call => /close-position/.test(call))).toEqual([]);
  });
});

describe('the hard rule: no order that can open a position goes to BloFin without a stop-loss', () => {
  it('refuses an opening order with no stop, a stop on the wrong side, or one too far', () => {
    expect(() => assertProtected({ side: 'buy', type: 'limit', reduceOnly: false, price: '100' })).toThrow(UnprotectedOrderError);
    expect(() => assertProtected({ side: 'buy', type: 'limit', reduceOnly: false, price: '100', stop: '101' })).toThrow(/not below/);
    expect(() => assertProtected({ side: 'sell', type: 'limit', reduceOnly: false, price: '100', stop: '99' })).toThrow(/not above/);
    expect(() => assertProtected({ side: 'buy', type: 'limit', reduceOnly: false, price: '100', stop: '40' })).toThrow(/more than 50%/);
    expect(() => assertProtected({ side: 'buy', type: 'limit', reduceOnly: false, price: '100', stop: '0' })).toThrow(UnprotectedOrderError);
    expect(() => assertProtected({ side: 'buy', type: 'limit', reduceOnly: false, price: '100', stop: '95' })).not.toThrow();
    expect(() => assertProtected({ side: 'sell', type: 'post_only', price: '100', reduceOnly: true })).not.toThrow();
  });

  it('checks the exact body too: no stop, or a stop that is not a market stop, is refused', () => {
    const limit = { orderType: 'limit', price: '100' };
    expect(() => assertBodyProtected({ ...limit, reduceOnly: 'false' })).toThrow(/no stop-loss/);
    expect(() => assertBodyProtected({ ...limit, reduceOnly: 'false', slTriggerPrice: '95', slOrderPrice: '94' })).toThrow(/market stop/);
    expect(() => assertBodyProtected([{ ...limit, reduceOnly: 'true' }, { ...limit, reduceOnly: 'false' }])).toThrow();
    expect(() => assertBodyProtected({ ...limit, reduceOnly: 'false', slTriggerPrice: '95', slOrderPrice: '-1' })).not.toThrow();
  });

  it('never sends an unprotected order: the client refuses before anything is signed', async () => {
    const w = world();
    await expect(w.client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '60000', size: '1', reduceOnly: false, clientOrderId: 'a'.repeat(32) })).rejects.toThrow(UnprotectedOrderError);
    await expect(w.client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'market' as 'limit', price: '60000', size: '1', reduceOnly: false, clientOrderId: 'c'.repeat(32), stop: '59000' })).rejects.toThrow(/never sent/);
    await expect(w.client.placeOrder({ instId: 'BTC-USDT', side: 'sell', type: 'limit', price: '61000', size: '1', reduceOnly: false, clientOrderId: 'b'.repeat(32), stop: '60000' })).rejects.toThrow(/not above/);
    expect(w.fake.calls.filter(call => call.startsWith('POST'))).toEqual([]);
  });

  it('refuses an unprotected order in the exchange\'s own client too, behind the guard', async () => {
    const client = new BlofinClient('live', KEYS, { gate: new RateGate(0), fetcher: async () => { throw new Error('nothing may be sent'); } });
    await expect(client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'limit', price: '60000', size: '1', reduceOnly: false, clientOrderId: 'a'.repeat(32) })).rejects.toThrow(UnprotectedOrderError);
    expect(client.requests).toBe(0);
  });

  it('can move a stop but never remove one', async () => {
    const w = world();
    await expect(w.client.moveEntryStop({ instId: 'BTC-USDT', orderId: '1', stop: '0', requestId: 'r' })).rejects.toThrow(/never removed/);
    expect(w.fake.calls.filter(call => call.startsWith('POST'))).toEqual([]);
  });

  it('may not call anything that moves money or opens without the guard', async () => {
    const client = new BlofinClient('live', KEYS, { gate: new RateGate(0), fetcher: async () => { throw new Error('nothing may be sent'); } });
    const request = (client as unknown as { request(method: string, path: string, params?: object, body?: unknown): Promise<unknown> }).request.bind(client);
    for (const path of ['/api/v1/asset/transfer', '/api/v1/asset/withdrawal-apply', '/api/v1/trade/batch-orders', '/api/v1/trade/order-algo', '/api/v1/trade/close-position']) {
      await expect(request('POST', path, {}, {})).rejects.toThrow(/may not call/);
    }
  });

  it('every entry carries its stop, and every filled position is protected the moment it fills', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    const [body] = orderPosts(w.fake);
    expect(body).toMatchObject({ reduceOnly: 'false', slTriggerPrice: '58000', slOrderPrice: '-1', marginMode: 'isolated', positionSide: 'net', orderType: 'post_only' });
    w.fake.setPrice('BTC-USDT', '58900');
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    expect(w.fake.unprotected()).toEqual([]);

    await push(w, { entries: [btcEntry(w)], positions: [ethPosition(w)] });
    expect(orderPosts(w.fake)[1]).toMatchObject({ side: 'sell', orderType: 'post_only', price: '2000.01', reduceOnly: 'false', slTriggerPrice: '2100' });
    w.fake.setPrice('ETH-USDT', '2000.01');
    expect(w.fake.held.get('ETH-USDT')?.contracts.isNegative()).toBe(true);
    expect(w.fake.unprotected()).toEqual([]);
  });

  it('gives a position found without a stop the engine\'s stop within one pass', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    // BloFin lost the stop (or someone cancelled it).
    for (const stop of w.fake.tpsl) stop.state = 'canceled';
    expect(w.fake.unprotected()).toEqual(['BTC-USDT']);
    await reconcile(w.account, w.ctx);
    expect(w.fake.unprotected()).toEqual([]);
    expect(w.fake.tpsl.find(stop => stop.state === 'live')?.sl?.toString()).toBe('58000');
    expect(w.store.events.find(event => event.kind === 'PROTECTION')).toMatchObject({ level: 'error' });
    expect(texts(w).length).toBeGreaterThan(0);
  });

  it('closes, with a limit across the spread, a position with no stop that the engine knows nothing of', async () => {
    const w = world();
    // An order placed by hand on BloFin, with no stop.
    const body = JSON.stringify({ instId: 'BTC-USDT', marginMode: 'isolated', positionSide: 'net', side: 'buy', orderType: 'market', size: '1', reduceOnly: 'false' });
    const timestamp = String(Date.now());
    await w.fake.fetch('https://demo-trading-openapi.blofin.com/api/v1/trade/order', { method: 'POST', body, headers: { 'ACCESS-SIGN': signBlofin('x', 'POST', '/api/v1/trade/order', timestamp, 'n', body) } });
    expect(w.fake.held.has('BTC-USDT')).toBe(true);
    await reconcile(w.account, w.ctx);
    expect(w.fake.held.has('BTC-USDT')).toBe(false);
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', orderType: 'limit', reduceOnly: 'true', price: '59819.9' });
    expect(w.store.events.some(event => event.kind === 'PROTECTION' && /limit across the spread/.test(event.text))).toBe(true);
  });
});
