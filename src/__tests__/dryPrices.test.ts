import { describe, expect, it } from 'vitest';
import { refreshDryPrices, type DryFake } from '../build';
import { FakeBlofin } from '../exchanges/blofin/fake';
import { btcEntry, orderPosts, push, texts, world } from './helpers';

/** The exchange's public prices, as dry mode reads them. */
const market = (prices: Record<string, string>) => ({
  ticker: async (instId: string) => ({ last: prices[instId], bid: null, ask: null }),
});

/** The simulator's ticker, as the copy reads it. */
async function lastOf(fake: FakeBlofin, instId: string): Promise<string> {
  const answer = await fake.fetch(`https://openapi.blofin.com/api/v1/market/tickers?instId=${instId}`);
  return ((await answer.json()) as { data: { last: string }[] }).data[0].last;
}

describe('dry mode prices', () => {
  it("doesn't refuse an entry off a price left over from a closed trade (the ian copy, 2026-12-21)", async () => {
    const w = world('ryukxbt');
    const now = { 'BTC-USDT': '45820' };
    w.fake.quote = async instId => now[instId as keyof typeof now];
    // Its last BTC trade closed at 46,331; nothing held or resting on BTC since, and the market fell.
    w.fake.setPrice('BTC-USDT', '46331');
    await refreshDryPrices(new Map<string, DryFake>([['ryukxbt', w.fake]]), market(now));
    expect(await lastOf(w.fake, 'BTC-USDT')).toBe('45820');
    await push(w, { entries: [btcEntry(w, { direction: 'SHORT', price: '45850', stop: '46198.5' })] }, 'ryukxbt');
    expect(texts(w).join('\n')).not.toMatch(/refused/);
    expect(orderPosts(w.fake)).toEqual([expect.objectContaining({ side: 'sell', orderType: 'post_only', slTriggerPrice: '46198.5' })]);
  });

  it('moves every coin in play in every simulator, and forgets only the others', async () => {
    const w = world();
    // A long resting at 59,000 (BTC at 60,000): in play.
    await push(w, { entries: [btcEntry(w)] });
    expect(w.fake.orders[0].state).toBe('live');
    const other = new FakeBlofin();
    other.setPrice('BTC-USDT', '61000');
    other.setPrice('ETH-USDT', '2500');
    const now = { 'BTC-USDT': '58900', 'ETH-USDT': '1900' };
    other.quote = async instId => now[instId as keyof typeof now];
    await refreshDryPrices(new Map<string, DryFake>([['raizel', w.fake], ['ryukxbt', other]]), market(now));
    // The resting long filled at its price, and the other simulator's BTC moved with it.
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    expect(other.prices.get('BTC-USDT')?.toString()).toBe('58900');
    // ETH is in play in neither: forgotten, and read afresh.
    expect(other.prices.has('ETH-USDT')).toBe(false);
    expect(await lastOf(other, 'ETH-USDT')).toBe('1900');
  });
});
