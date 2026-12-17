import { newAccount, type Account, type ExecContext } from '../account';
import { CONTRACT_VERSION, type BookState, type ClosedState, type EntryState, type PositionState, type Snapshot, type SnapshotAnswer, type StrategyName } from '../contract';
import { d } from '../decimal';
import { Instruments } from '../exchange/instruments';
import { connectAccount } from '../exchange/registry';
import type { Exchange } from '../exchange/types';
import { blofin } from '../exchanges/blofin';
import { FakeBlofin } from '../exchanges/blofin/fake';
import { log } from '../log';
import { ExecService } from '../service';
import { NO_COSTS } from '../sizing';
import { Store } from '../store';

log.quiet = true;

export const KEYS = { KEY: 'test-key', SECRET: 'test-secret', PASSPHRASE: 'test-pass' };

/** A key no fake knows, with every part an exchange asks for. */
export const madeUpKeys = (parts: readonly string[]): Record<string, string> => Object.fromEntries(parts.map(part => [part, `made-up-${part.toLowerCase()}`]));

/**
 * The full exchange suite's options against a fake: no waiting, a client of the same fake with a
 * made-up key (which it must refuse), and the fake's price taken under the stop while "the stop runs"
 * waits (a fake's price moves only when told).
 */
export const suiteAgainst = (stranger: Exchange, setPrice: (instId: string, price: string) => void) => ({
  settleMs: 50,
  wait: async () => undefined,
  stranger,
  moveMarket: (instId: string, stop: string) => setPrice(instId, d(stop).mul('0.999').toFixed()),
});
export const SOURCE = 'acc-1';
/** The strategy a test copy follows unless it says otherwise. */
export const STRATEGY: StrategyName = 'one-r-and-out';

export interface World {
  fake: FakeBlofin;
  /** The sub-account's client, behind the guard, as the service holds it. */
  client: Exchange;
  account: Account;
  store: Store;
  ctx: ExecContext;
  service: ExecService;
  clock: { now: number };
}

export function world(trader = 'raizel', strategy: StrategyName = STRATEGY): World {
  const clock = { now: Date.UTC(2026, 11, 9, 12) };
  const fake = new FakeBlofin(() => clock.now);
  fake.setPrice('BTC-USDT', '60000');
  fake.setPrice('ETH-USDT', '2000');
  const { client, quiet } = connectAccount(blofin, 'demo', KEYS, { fetcher: fake.fetch, unlimited: true });
  const account = newAccount(trader, strategy, client, quiet, new Instruments(() => client.instruments()));
  const store = new Store(null);
  const ctx: ExecContext = {
    store, now: () => clock.now, sleep: async () => {},
    limits: { maxEntryAgeMs: 300_000, maxMarginShare: d('0.5'), closeJoinMs: 30_000, entryChaseMs: 60_000, entryChaseMax: d('0.002'), crossCap: d('0.003') },
    // No fees or slippage, so an entry at his full 1R risks exactly 1% of the sub-account from its entry to its stop: each
    // trade below is one such (0.01 BTC from 59,000 to 58,000, 0.1 ETH from 2,000 to 2,100: 10 USDT of 1,000), and its
    // size comes out round. The sizing tests use the real `COSTS`.
    costs: NO_COSTS,
  };
  const service = new ExecService(new Map([[trader, account]]), ctx, { mode: 'dry', name: 'test', exchange: 'blofin', staleMs: 90_000 });
  return { fake, client, account, store, ctx, service, clock };
}

export type Paper = Partial<BookState>;

let seq = 0;

/** A snapshot with each trader's paper book under the test account's strategy; every trader in it followed unless `over` says otherwise. */
export function snapshot(w: World, traders: Record<string, Paper>, over: Partial<Snapshot> = {}): Snapshot {
  return {
    v: CONTRACT_VERSION, source: SOURCE, seq: ++seq, at: w.clock.now, sentAt: w.clock.now,
    followed: Object.keys(traders),
    traders: Object.fromEntries(Object.entries(traders).map(([name, book]) => [name, { [w.account.strategy]: { equity: '1000', positions: [], entries: [], closed: [], ...book } }])),
    ...over,
  };
}

/** Sends raizel's paper book as a snapshot and waits for his sub-account to move. */
export async function push(w: World, paper: Paper, trader = 'raizel'): Promise<SnapshotAnswer> {
  const answer = await w.service.receive(snapshot(w, { [trader]: paper }));
  await w.service.idle();
  return answer;
}

/** A long limit entry on BTC: 0.01 BTC at 59,000, stop 58,000, from a 1,000 USD paper book. */
export const btcEntry = (w: World, over: Partial<EntryState> = {}): EntryState => ({
  key: 'd1', instId: 'BTC-USDT', direction: 'LONG', price: '59000', size: '0.01', postOnly: true, stop: '58000', leverage: 30, placedAt: w.clock.now, expiresAt: w.clock.now + 86_400_000, risk: '1', ...over,
});

/** The same call once the paper book filled it. */
export const btcPosition = (w: World, over: Partial<PositionState> = {}): PositionState => ({
  key: 'd1', instId: 'BTC-USDT', direction: 'LONG', size: '0.01', entered: '0.01', openedAt: w.clock.now, enteredAt: w.clock.now, entry: '59000', stop: '58000', tp: null, leverage: 30, risk: '1', ...over,
});

/** An ETH short the paper book opened at the market just now: 0.1 ETH (10 contracts), stop 2,100. */
export const ethPosition = (w: World, over: Partial<PositionState> = {}): PositionState => ({
  key: 'd2', instId: 'ETH-USDT', direction: 'SHORT', size: '0.1', entered: '0.1', openedAt: w.clock.now, enteredAt: w.clock.now, entry: '2000', stop: '2100', tp: null, leverage: 10, risk: '1', ...over,
});

export const closed = (w: World, key: string, by: string, over: Partial<ClosedState> = {}): ClosedState => ({
  key, instId: 'BTC-USDT', direction: 'LONG', by, at: w.clock.now, ...over,
});

/** The coin's row in this copy's state. */
export const row = async (w: World, instId = 'BTC-USDT', trader = 'raizel') => (await w.store.desired(trader)).get(instId);

/** The text of every event so far. */
export const texts = (w: World) => w.store.events.map(event => event.text);

/** Moves the clock and runs one pass: the newest snapshot again, then the reconciler. */
export async function pass(w: World, ms = 10_000): Promise<void> {
  w.clock.now += ms;
  await w.service.passAll();
}

/** Posts to BloFin's order endpoint, in order. */
export const orderPosts = (fake: FakeBlofin) => fake.posts.filter(post => post.path === '/api/v1/trade/order').map(post => post.body as Record<string, string>);
