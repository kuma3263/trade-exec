/**
 * The service: one `Account` per trader's sub-account, moved toward the newest snapshot the engine
 * sent: the trader's book for the strategy the config gives him (`Account.strategy`; each trader
 * has his own, so one copy can follow raizel at 1R and ryukxbt exactly). A sub-account's converge and
 * reconcile never run at once (`KeyedQueue`); different sub-accounts run side by side. A converge is
 * queued at most once per sub-account at a time, and it reads the newest snapshot when it starts,
 * so snapshots arriving quickly don't pile up.
 *
 * Each snapshot also says whom the engine follows now (`followed`). A trader of this copy the
 * engine does not follow is reported once per change (an error in the answer, which the engine
 * posts to its health channel) and shown in /v1/status: no new trade of his comes, and his open
 * ones are still managed from his book, which the engine keeps sending until they close.
 */

import type { Account, ExecContext } from './account';
import type { Snapshot, SnapshotAnswer, StrategyName } from './contract';
import { converge } from './converge';
import { log } from './log';
import { reconcile } from './reconcile';
import { ALL } from './store';
import { KeyedQueue } from './util';

export interface AccountStatus {
  trader: string;
  /** The engine's book his sub-account copies. */
  strategy: StrategyName;
  /** The % of its equity a full-size trade of his risks at its stop (`riskPercent` in the config). */
  riskPercent: string;
  ready: boolean;
  notReady: string | null;
  halted: string | null;
  lastReconcileAt: number | null;
  lastError: string | null;
  /** The engine follows him now (null before the first snapshot). */
  followed: boolean | null;
  /** His book for his strategy is in the newest snapshot. */
  inSnapshot: boolean;
  /** Why it isn't, when the engine sent his books but not his strategy's. */
  noBook: string | null;
  positions: number;
  /** USDT, as the reconciler last read it (once a minute); null before the first read. */
  equity: string | null;
}

export interface ServiceOptions {
  mode: string;
  name: string;
  exchange: string;
  /** No new entries once the newest snapshot is older than this. */
  staleMs: number;
}

export interface Holding {
  trader: string;
  strategy: StrategyName;
  positions: { instId: string; contracts: string; averagePrice: string | null; stops: string[]; takeProfits: { price: string; size: string | null }[] }[];
  entries: { instId: string; side: string | null; price: string | null; size: string | null; stop: string | null }[];
  error: string | null;
}

export class ExecService {
  private readonly queue = new KeyedQueue();
  private readonly queued = new Set<string>();
  /** The newest snapshot taken in this process, and when (this clock). None after a restart until the engine's next push. */
  private latest: { snapshot: Snapshot; takenAt: number } | null = null;
  private readonly unknownTraders = new Set<string>();
  readonly mode: string;
  readonly name: string;
  readonly exchange: string;
  private readonly staleMs: number;

  constructor(
    readonly accounts: Map<string, Account>,
    readonly ctx: ExecContext,
    options: ServiceOptions
  ) {
    ({ mode: this.mode, name: this.name, exchange: this.exchange, staleMs: this.staleMs } = options);
  }

  /** Takes a snapshot unless an equal or newer one was taken, starts the sub-accounts moving, and answers at once. */
  async receive(snapshot: Snapshot): Promise<SnapshotAnswer> {
    const { store } = this.ctx;
    const now = this.ctx.now();
    const newSource = store.source() !== null && store.source() !== snapshot.source;
    const taken = newSource || store.source() === null || snapshot.seq > store.lastSeq();
    if (taken) {
      if (newSource) {
        await store.event({ trader: null, kind: 'SNAPSHOT', level: 'warn', text: `snapshots now come from another engine account (${snapshot.source}); what the old one held is moved to the new one's books`, code: 'NEW_ENGINE' }, now);
        log.warn('a new engine account', { source: snapshot.source });
      }
      store.setSnapshot(snapshot.source, snapshot.seq, { traders: snapshot.followed, at: now });
      this.latest = { snapshot, takenAt: now };
      for (const account of this.accounts.values()) await this.checkFollowed(account, snapshot, now);
      for (const trader of Object.keys(snapshot.traders)) {
        if (this.accounts.has(trader)) this.schedule(trader);
        else if (!this.unknownTraders.has(trader)) {
          this.unknownTraders.add(trader);
          log.info('the engine runs a trader this copy does not follow: not copied', { trader });
        }
      }
    }
    const statuses = await this.status();
    return {
      name: this.name, taken, seq: store.lastSeq(), exchange: this.exchange,
      accounts: statuses.map(row => ({ trader: row.trader, strategy: row.strategy, ready: row.ready, halted: row.halted, positions: row.positions, lastError: row.lastError, followed: row.followed === true, equity: row.equity })),
      ...store.takeReport(),
    };
  }

  /** Whether the engine follows him, and sends his book for his strategy: said once per change. */
  private async checkFollowed(account: Account, snapshot: Snapshot, now: number): Promise<void> {
    const { store } = this.ctx;
    const trader = account.trader;
    const followed = snapshot.followed.includes(trader);
    if (followed !== account.followed) {
      const first = account.followed === null;
      if (!followed) {
        const open = Boolean(snapshot.traders[trader]);
        await store.event({
          trader, kind: 'SNAPSHOT', level: 'error',
          text: first
            ? `the engine does not follow ${trader}, whom the config names: nothing new of his will come (a trader's name is as the engine writes it; it follows ${snapshot.followed.join(', ') || 'no one'})${open ? '; his open trades are still managed' : ''}`
            : `the engine no longer follows ${trader}: no new trade of his comes${open ? '; his open trades are still managed until they close' : ''}`,
          code: 'NOT_FOLLOWED',
        }, now);
      } else if (!first) {
        await store.event({ trader, kind: 'SNAPSHOT', level: 'info', text: `the engine follows ${trader} again`, code: 'OK' }, now);
      }
      account.followed = followed;
    }
    const books = snapshot.traders[trader];
    const noBook = books && !books[account.strategy] ? `the engine sent ${trader}'s ${Object.keys(books).join(', ') || 'no'} book${Object.keys(books).length === 1 ? '' : 's'}, not ${account.strategy}` : null;
    if (noBook !== account.noBook) {
      if (noBook) await store.event({ trader, kind: 'SNAPSHOT', level: 'error', text: `${noBook}: his sub-account is left as it is`, code: 'NO_BOOK' }, now);
      account.noBook = noBook;
    }
  }

  /** Queues one converge of the sub-account, unless one is already waiting to start. */
  private schedule(trader: string): void {
    if (this.queued.has(trader)) return;
    const account = this.accounts.get(trader);
    if (!account) return;
    this.queued.add(trader);
    void this.queue.run(trader, async () => {
      this.queued.delete(trader);
      await this.convergeOne(account);
    }).catch(error => log.error('converge failed', { trader, error }));
  }

  private async convergeOne(account: Account): Promise<void> {
    const latest = this.latest;
    const book = latest?.snapshot.traders[account.trader]?.[account.strategy];
    if (!latest || !book) return; // No snapshot yet, or no book of his for this strategy: left alone.
    await converge(account, this.ctx, { book, source: latest.snapshot.source, fresh: this.ctx.now() - latest.takenAt <= this.staleMs });
  }

  /** One pass over every sub-account: the newest snapshot again (it heals anything a lost step missed), then the reconciler. */
  async passAll(): Promise<void> {
    await Promise.all([...this.accounts.values()].map(account => this.queue.run(account.trader, async () => {
      await this.convergeOne(account);
      await reconcile(account, this.ctx);
    })));
  }

  /** Resolves once every converge queued so far has run (the tests, and the dry run). */
  async idle(): Promise<void> {
    await Promise.all([...this.accounts.keys()].map(trader => this.queue.run(trader, async () => undefined)));
  }

  /** How old the newest snapshot is (ms), or null with none since this process started. */
  snapshotAge(): number | null {
    return this.latest ? this.ctx.now() - this.latest.takenAt : null;
  }

  async halt(trader: string | null, reason: string): Promise<void> {
    await this.ctx.store.setHalted(trader ?? ALL, reason, this.ctx.now());
    await this.ctx.store.event({ trader, kind: 'HALT', level: 'warn', text: `new entries halted${trader ? ` for ${trader}` : ' for every sub-account'}: ${reason}`, code: 'HALTED' }, this.ctx.now());
  }

  async resume(trader: string | null): Promise<void> {
    await this.ctx.store.setHalted(trader ?? ALL, null, this.ctx.now());
    if (trader) this.accounts.get(trader)?.strangers.clear();
    else for (const account of this.accounts.values()) account.strangers.clear();
    await this.ctx.store.event({ trader, kind: 'HALT', level: 'info', text: `new entries allowed again${trader ? ` for ${trader}` : ''}`, code: 'OK' }, this.ctx.now());
  }

  /** What each sub-account holds on the exchange now, read through its quiet client: positions with their stops, resting entries. */
  async holdings(): Promise<Holding[]> {
    return Promise.all([...this.accounts.values()].map(async account => {
      try {
        const [positions, pending, stops] = [await account.quiet.positions(), await account.quiet.openOrders(), await account.quiet.stops()];
        return {
          trader: account.trader, strategy: account.strategy,
          positions: positions.map(row => ({
            instId: row.instId, contracts: row.contracts, averagePrice: row.entryPrice,
            stops: stops.filter(stop => stop.instId === row.instId && stop.trigger).map(stop => stop.trigger!),
            takeProfits: pending.filter(order => order.instId === row.instId && order.reduceOnly && order.price).map(order => ({ price: order.price!, size: order.size })),
          })),
          entries: pending.filter(order => !order.reduceOnly).map(order => ({ instId: order.instId, side: order.side, price: order.price, size: order.size, stop: order.stop })),
          error: null,
        };
      } catch (error) {
        return { trader: account.trader, strategy: account.strategy, positions: [], entries: [], error: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  async status(): Promise<AccountStatus[]> {
    return Promise.all([...this.accounts.values()].map(async account => ({
      trader: account.trader, strategy: account.strategy, riskPercent: account.riskPercent.toString(), ready: account.notReady === null, notReady: account.notReady, halted: await this.ctx.store.halted(account.trader),
      lastReconcileAt: account.lastReconcileAt, lastError: account.lastError,
      followed: account.followed, inSnapshot: Boolean(this.latest?.snapshot.traders[account.trader]?.[account.strategy]), noBook: account.noBook,
      positions: account.lastPositions?.size ?? 0, equity: account.equity,
    })));
  }
}
