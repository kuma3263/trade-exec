import { describe, expect, it } from 'vitest';
import { connectAccount } from '../exchange/registry';
import { blofin } from '../exchanges/blofin';
import { FakeBlofin } from '../exchanges/blofin/fake';
import { flatInstrument, priceReadMs, verifyAccount } from '../verify';
import { KEYS } from './helpers';

const PLACE = '/api/v1/trade/order';
const fast = { settleMs: 50, wait: async () => undefined };

const fakeClient = () => {
  const fake = new FakeBlofin();
  fake.setPrice('BTC-USDT', '60000');
  fake.setPrice('ETH-USDT', '3000');
  return { fake, client: connectAccount(blofin, 'demo', KEYS, { fetcher: fake.fetch, unlimited: true }).client };
};

const liveOrders = (fake: FakeBlofin) => fake.orders.filter(order => order.state === 'live');

describe('the key test (pnpm verify)', () => {
  it('places an order with its stop-loss far from the price, moves the stop, cancels it, and leaves nothing behind', async () => {
    const { fake, client } = fakeClient();
    const verified = await verifyAccount(client, fast);
    expect(verified.results.filter(result => !result.ok)).toEqual([]);
    expect(verified).toMatchObject({ ok: true, instId: 'BTC-USDT' });
    expect(verified.results.map(result => result.step)).toEqual([
      'public data: the instrument and its price',
      'the key and the sub-account',
      'the guard refuses an order with no stop-loss, and a market order, before any request',
      'a post-only entry rests with its stop-loss, listed and found by our id',
      'the entry\'s stop-loss moves, and is never removed',
      'a clientOrderId already used is refused as a duplicate',
      'cancel: cancelled, then gone; the order shows as cancelled',
      'clean up',
    ]);
    // Nothing filled, nothing held, nothing left resting.
    expect(fake.fillRows).toEqual([]);
    expect(fake.held.size).toBe(0);
    expect(liveOrders(fake)).toEqual([]);
    expect(fake.tpsl.filter(row => row.state === 'live')).toEqual([]);
    // Every order it sent was post-only, carried its stop, and sat far under the price.
    const sent = fake.posts.filter(post => post.path === PLACE).map(post => post.body as Record<string, string>);
    expect(sent.length).toBeGreaterThan(0);
    for (const body of sent) {
      expect(body.orderType).toBe('post_only');
      expect(body.slTriggerPrice).toBeTruthy();
      expect(Number(body.price)).toBeLessThan(60000 * 0.81);
    }
  });

  it('uses the next instrument when the sub-account holds something on the first, and leaves that alone', async () => {
    const { fake, client } = fakeClient();
    await client.placeOrder({ instId: 'BTC-USDT', side: 'buy', type: 'post_only', price: '50000', size: '0.1', reduceOnly: false, clientOrderId: 'f'.repeat(32), stop: '49000' });
    const verified = await verifyAccount(client, fast);
    expect(verified).toMatchObject({ ok: true, instId: 'ETH-USDT' });
    expect(liveOrders(fake).map(order => order.instId)).toEqual(['BTC-USDT']);
    expect(await flatInstrument(client, ['BTC-USDT'])).toBeNull();
  });

  it('fails a read-only key before any order, and an order the exchange refuses with the exchange\'s own words', async () => {
    const readOnly = fakeClient();
    readOnly.fake.readOnly = 1;
    const first = await verifyAccount(readOnly.client, fast);
    expect(first.ok).toBe(false);
    expect(first.results.at(-1)).toMatchObject({ step: 'the key and the sub-account', ok: false, detail: expect.stringMatching(/read-only/) });
    expect(readOnly.fake.posts.filter(post => post.path === PLACE)).toEqual([]);

    const refused = fakeClient();
    refused.fake.failNext(PLACE, { kind: 'code', code: '102038', msg: 'Insufficient margin for the order' });
    const second = await verifyAccount(refused.client, fast);
    expect(second.ok).toBe(false);
    expect(second.results.find(result => /post-only entry rests/.test(result.step))).toMatchObject({ ok: false, detail: expect.stringMatching(/102038.*Insufficient margin/) });
    expect(second.results.at(-1)).toMatchObject({ step: 'clean up', ok: true });
    expect(liveOrders(refused.fake)).toEqual([]);
    expect(refused.fake.held.size).toBe(0);
  });

  it('times the fastest of a few price reads', async () => {
    const { client } = fakeClient();
    const stamps = [0, 40, 100, 112, 200, 230, 300, 390, 400, 425];
    expect(await priceReadMs(client, 'BTC-USDT', 5, () => stamps.shift()!)).toBe(12);
  });
});
