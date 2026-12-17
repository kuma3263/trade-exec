import { describe, expect, it } from 'vitest';
import { newAccount, type ExecContext } from '../account';
import { CONTRACT_VERSION, type BookState, type Snapshot, type StrategyName } from '../contract';
import { d } from '../decimal';
import { Instruments } from '../exchange/instruments';
import { connectAccount } from '../exchange/registry';
import { blofin } from '../exchanges/blofin';
import { FakeBlofin } from '../exchanges/blofin/fake';
import { ExecService } from '../service';
import { NO_COSTS } from '../sizing';
import { Store } from '../store';
import { btcEntry, btcPosition, closed, KEYS, orderPosts, snapshot, SOURCE, texts, world, type Paper, type World } from './helpers';

const book = (paper: Paper): BookState => ({ equity: '1000', positions: [], entries: [], closed: [], ...paper });

/** A snapshot with both of raizel's books, as the engine sends them. */
const both = (w: World, oneR: Paper, copy: Paper, over: Partial<Snapshot> = {}): Snapshot => ({
  ...snapshot(w, {}),
  followed: ['raizel'],
  traders: { raizel: { 'one-r-and-out': book(oneR), 'copy-him': book(copy) } },
  ...over,
});

async function send(w: World, body: Snapshot) {
  const answer = await w.service.receive(body);
  await w.service.idle();
  return answer;
}

const liveExits = (w: World) => w.fake.orders.filter(order => order.reduceOnly && order.state === 'live').map(order => order.price?.toString());

describe('the strategy a trader\'s sub-account follows', () => {
  for (const [strategy, tp, afterOneR] of [['one-r-and-out', '61000', false], ['copy-him', '77000', true]] as [StrategyName, string, boolean][]) {
    it(`${strategy}: follows that book alone, its take-profit and its close`, async () => {
      const w = world('raizel', strategy);
      await send(w, both(w, { entries: [btcEntry(w)] }, { entries: [btcEntry(w)] }));
      expect(orderPosts(w.fake)).toHaveLength(1);
      w.fake.setPrice('BTC-USDT', '58900');
      await send(w, both(w, { positions: [btcPosition(w, { tp: '61000' })] }, { positions: [btcPosition(w, { tp: '77000' })] }));
      expect(liveExits(w)).toEqual([tp]);

      // 1R is reached: the 1R book closes everything; the copy of him holds on for his target.
      await send(w, both(w, { closed: [closed(w, 'd1', 'PROFIT')] }, { positions: [btcPosition(w, { tp: '77000' })] }));
      await send(w, both(w, { closed: [closed(w, 'd1', 'PROFIT')] }, { positions: [btcPosition(w, { tp: '77000' })] }));
      w.clock.now += 31_000;
      await w.service.passAll();
      w.fake.setPrice('BTC-USDT', '58900.1');
      await w.service.passAll();
      expect(w.fake.held.has('BTC-USDT')).toBe(afterOneR);
    });
  }

  it('leaves a trader alone, and says so once, when the engine sends no book for its strategy', async () => {
    const w = world('raizel', 'copy-him');
    const oneROnly = () => ({ ...snapshot(w, {}), followed: ['raizel'], traders: { raizel: { 'one-r-and-out': book({ entries: [btcEntry(w)] }) } } });
    const answer = await send(w, oneROnly());
    expect(orderPosts(w.fake)).toEqual([]);
    expect(answer.errors.map(error => error.text)).toEqual(["the engine sent raizel's one-r-and-out book, not copy-him: his sub-account is left as it is"]);
    expect((await send(w, oneROnly())).errors).toEqual([]);
    expect(await w.service.status()).toMatchObject([{ trader: 'raizel', inSnapshot: false, noBook: expect.stringMatching(/not copy-him/) }]);
  });

  it('answers with its exchange, and per trader his strategy and whether the engine follows him', async () => {
    const w = world('raizel', 'copy-him');
    const answer = await send(w, both(w, {}, {}));
    expect(answer).toMatchObject({ exchange: 'blofin', accounts: [{ trader: 'raizel', strategy: 'copy-him', followed: true }] });
    expect(answer).not.toHaveProperty('strategy');
    expect(await w.service.status()).toMatchObject([{ trader: 'raizel', strategy: 'copy-him' }]);
  });
});

describe('one copy, each trader on his own strategy', () => {
  it('follows raizel\'s 1R book on his sub-account and ryukxbt\'s copy of him on his', async () => {
    const clock = { now: Date.UTC(2026, 11, 9, 12) };
    const w = { clock } as World;
    const subAccount = (trader: string, strategy: StrategyName) => {
      const fake = new FakeBlofin(() => clock.now);
      fake.setPrice('BTC-USDT', '60000');
      const { client, quiet } = connectAccount(blofin, 'demo', KEYS, { fetcher: fake.fetch, unlimited: true });
      return { fake, account: newAccount(trader, strategy, client, quiet, new Instruments(() => client.instruments())) };
    };
    const raizel = subAccount('raizel', 'one-r-and-out');
    const ryuk = subAccount('ryukxbt', 'copy-him');
    const ctx: ExecContext = {
      store: new Store(null), now: () => clock.now,
      limits: { maxEntryAgeMs: 300_000, maxMarginShare: d('0.5'), closeJoinMs: 30_000, entryChaseMs: 60_000, entryChaseMax: d('0.002'), crossCap: d('0.003') },
      costs: NO_COSTS,
    };
    const service = new ExecService(new Map([['raizel', raizel.account], ['ryukxbt', ryuk.account]]), ctx, { mode: 'dry', name: 'test', exchange: 'blofin', staleMs: 90_000 });
    let seq = 1000;
    const books = (oneR: Paper, copy: Paper) => ({ 'one-r-and-out': book(oneR), 'copy-him': book(copy) });
    const sendBoth = async (oneR: Paper, copy: Paper) => {
      const answer = await service.receive({ v: CONTRACT_VERSION, source: SOURCE, seq: ++seq, at: clock.now, sentAt: clock.now, followed: ['raizel', 'ryukxbt'], traders: { raizel: books(oneR, copy), ryukxbt: books(oneR, copy) } });
      await service.idle();
      return answer;
    };

    await sendBoth({ entries: [btcEntry(w)] }, { entries: [btcEntry(w)] });
    raizel.fake.setPrice('BTC-USDT', '58900');
    ryuk.fake.setPrice('BTC-USDT', '58900');
    const answer = await sendBoth({ positions: [btcPosition(w, { tp: '61000' })] }, { positions: [btcPosition(w, { tp: '77000' })] });
    const exits = (fake: FakeBlofin) => fake.orders.filter(order => order.reduceOnly && order.state === 'live').map(order => order.price?.toString());
    expect(exits(raizel.fake)).toEqual(['61000']);
    expect(exits(ryuk.fake)).toEqual(['77000']);
    expect(answer.accounts.map(account => [account.trader, account.strategy])).toEqual([['raizel', 'one-r-and-out'], ['ryukxbt', 'copy-him']]);
  });
});

describe('a trader the engine does not follow', () => {
  it('says so when the engine never followed him: no new trade of his will come', async () => {
    const w = world('raizelx');
    const answer = await send(w, snapshot(w, { raizel: {} }));
    expect(answer.accounts).toMatchObject([{ trader: 'raizelx', followed: false }]);
    expect(answer.errors.map(error => error.text)).toEqual(['the engine does not follow raizelx, whom the config names: nothing new of his will come (a trader\'s name is as the engine writes it; it follows raizel)']);
  });

  it('when the engine stops following him, his open trade is still managed to its end, and his return is noted', async () => {
    const w = world();
    await send(w, snapshot(w, { raizel: { entries: [btcEntry(w)] } }));
    w.fake.setPrice('BTC-USDT', '58900');
    await send(w, snapshot(w, { raizel: { positions: [btcPosition(w)] } }));

    // Unfollowed with a trade open: his stop still moves, and it still closes.
    const unfollowed = await send(w, snapshot(w, { raizel: { positions: [btcPosition(w, { stop: '58500' })] } }, { followed: ['ryukxbt'] }));
    expect(unfollowed.accounts).toMatchObject([{ followed: false }]);
    expect(unfollowed.errors.map(error => error.text)).toEqual(['the engine no longer follows raizel: no new trade of his comes; his open trades are still managed until they close']);
    expect(w.fake.tpsl.filter(stop => stop.state === 'live').map(stop => stop.sl?.toString())).toEqual(['58500']);
    expect((await send(w, snapshot(w, { raizel: { positions: [btcPosition(w, { stop: '58500' })] } }, { followed: ['ryukxbt'] }))).errors).toEqual([]);

    const back = await send(w, snapshot(w, { raizel: { positions: [btcPosition(w, { stop: '58500' })] } }));
    expect(back.accounts).toMatchObject([{ followed: true }]);
    expect(texts(w)).toContain('the engine follows raizel again');
  });
});

describe('the state file remembers its exchange, each trader\'s strategy and whom the engine followed', () => {
  it('keeps the follow list of the last snapshot taken, for the check at the next start', async () => {
    const w = world();
    expect(w.ctx.store.lastFollowed()).toBeNull();
    await send(w, snapshot(w, { raizel: {} }, { followed: ['raizel', 'ryukxbt'] }));
    expect(w.ctx.store.lastFollowed()).toEqual({ traders: ['raizel', 'ryukxbt'], at: w.clock.now });
  });

  it('refuses another exchange, and names each trader whose strategy changed', () => {
    const store = new Store(null);
    expect(store.claim('blofin', { raizel: 'copy-him', ryukxbt: 'copy-him' })).toEqual({ changed: [] });
    expect(store.claim('blofin', { raizel: 'copy-him', ryukxbt: 'copy-him' })).toEqual({ changed: [] });
    expect(store.claim('blofin', { raizel: 'one-r-and-out', ryukxbt: 'copy-him', paladin: 'one-r-and-out' })).toEqual({ changed: [{ trader: 'raizel', before: 'copy-him', after: 'one-r-and-out' }] });
    expect(() => store.claim('bybit', { raizel: 'one-r-and-out' })).toThrow(/was kept for blofin, not bybit: set another "stateFile" in the config/);
  });
});
