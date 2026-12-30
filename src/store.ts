/**
 * What a copy keeps, in one small JSON file (the config's `stateFile`), so a restart goes on where it
 * stopped. No database: BloFin holds the orders and positions, the engine's next snapshot holds
 * what the books should be, and this file only what neither knows:
 *
 * - per trader and coin (`DesiredRow`): what this copy is doing there, its stop and take-profit,
 *   which paper position or entry it follows, the contracts it entered for it (so a part closed in
 *   the paper book is the same share here), and a limit being worked at the market;
 * - the engine keys already acted on (`seen`), so an entry is never placed twice for one call;
 * - halts, the fills already reported, and the last snapshot taken (`source`, `seq`, whom the
 *   engine followed in it);
 * - the exchange it was kept for, and each trader's strategy (`claim`).
 *
 * The file is written whole on every change (a temporary file, then renamed), so it is never half
 * written. With no path (the tests, a dry run) it lives in memory only. The event feed is memory
 * only: the last 1,000.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Direction, EventKind, EventLevel, ExecEvent, SnapshotAnswer } from './contract';
import { log } from './log';
import type { ReasonCode } from './reasons';

export interface DesiredRow {
  instId: string;
  direction: Direction;
  /** Never null: no position or entry exists without its stop. */
  stop: string;
  tp: string | null;
  /** The paper position this coin follows (the engine's decision id), once there is one. */
  positionKey: string | null;
  /** The paper book's resting entry this coin's limit follows (the same decision id), and that limit's clientOrderId while it rests. */
  entryKey: string | null;
  entryId: string | null;
  /**
   * Contracts this copy entered (`full`) for a paper size of `refSize` coins: when the paper book
   * holds `size`, this copy holds `full × size ÷ refSize`. `refSize` is the resting entry's planned
   * size until the paper book's entry fills, then what it entered (`converge.ts`). `entered` is the
   * paper's entered total when last seen: a larger one is an add.
   */
  full: string | null;
  refSize: string | null;
  entered: string | null;
  /** A limit at the market being worked: re-priced to the book each pass until it is done (`working.ts`). */
  work: Work | null;
  updatedAt: number;
}

/**
 * What a market order would have done, done with limits (the owner's rule: every order is a limit).
 * - ENTRY: an entry at the market, a post-only limit at the near side of the book, re-priced each
 *   pass until `size` contracts are held, it drifts too far from `anchor`, or `giveUpAt`.
 * - EXIT: a close at the market, down to `size` contracts kept ('0': all of it). It joins the book
 *   (maker) until `crossAt`, then crosses the spread with a limit capped at the config's `crossCap`.
 */
export interface Work {
  kind: 'ENTRY' | 'EXIT';
  /** The order working now; null between orders. */
  clientOrderId: string | null;
  /** Each order's clientOrderId: the seed itself first, then derived from it and `n`. */
  seed: string;
  n: number;
  /** ENTRY: the contracts to hold. EXIT: the contracts to keep. */
  size: string;
  since: number;
  crossAt: number | null;
  giveUpAt: number | null;
  anchor: string | null;
  /**
   * ENTRY of a new position: never risks more than it was sized for (the trader's
   * `riskPercent` of the sub-account, times his R: `sizing.ts`). It risks `size` contracts from `anchor` to the stop; each order is sized
   * so that what is held plus that order, at its price, loses no more at the stop (a worse fill buys
   * fewer contracts). Absent on rows written before 2026-12-11.
   */
  capRisk?: boolean;
  /**
   * ENTRY on an exchange whose entries are fill-or-kill (`Exchange.fillOrKillEntries`): nothing rests;
   * each pass a fill-or-kill limit for the contracts still missing is sent when the book is at its
   * price. `rest`: the paper book's resting entry, at his price and never past it, until the paper book
   * fills or drops it. `chase`: at the market, at most `entryChaseMax` past `chaseFrom` (else `anchor`),
   * until `giveUpAt`.
   */
  fillOrKill?: 'rest' | 'chase';
  /**
   * `chase` only: the price the chase is measured from when it isn't `anchor`. Set when the paper
   * book fills a `rest` entry at a worse price than his (its entry rule took the market at its next
   * bar's open, where the plan sent at the decision rested a limit at his price): the paper's own fill.
   * The risk stays sized from `anchor`, so a worse price buys fewer contracts. Absent before 2026-12-21.
   */
  chaseFrom?: string;
  why: string;
}

export interface NewEvent {
  trader: string | null;
  kind: EventKind;
  level: EventLevel;
  text: string;
  data?: Record<string, unknown>;
  /** Why, in one word: every warn and error has one, and the event that ends a failure (`OK`). */
  code?: ReasonCode;
}

export interface FillRecord {
  tradeId: string;
  orderId: string;
  clientOrderId: string | null;
  instId: string;
  side: string;
  price: string;
  contracts: string;
  fee: string;
  at: number;
}

/** The trader name a halt of every account is kept under. */
export const ALL = '*';

interface TraderData {
  desired: Record<string, DesiredRow>;
  /** Engine keys already acted on, newest last (at most `SEEN_KEPT`). */
  seen: string[];
  halted: string | null;
  fillsAfter: number;
  /** Fill ids already reported, newest last (at most `FILLS_KEPT`). */
  fillIds: string[];
}

interface FileData {
  v: 1;
  /** The exchange the file was kept for (absent in a file from before it was kept). */
  exchange?: string;
  /** The strategy each trader's sub-account copied. */
  strategies?: Record<string, string>;
  /** One strategy for every trader, in a file from before each trader had his own: read as each one's. */
  strategy?: string;
  source: string | null;
  seq: number;
  /** Whom the engine followed in the last snapshot taken, and when it was taken (ms). */
  followed?: { traders: string[]; at: number };
  halted: string | null;
  traders: Record<string, TraderData>;
}

const SEEN_KEPT = 2_000;
const FILLS_KEPT = 2_000;
const EVENTS_KEPT = 1_000;
/** The most events one answer carries (the engine posts each answer's as one Discord message). */
export const REPORTED_EVENTS = 50;
const emptyTrader = (): TraderData => ({ desired: {}, seen: [], halted: null, fillsAfter: 0, fillIds: [] });
const copy = <T>(value: T): T => structuredClone(value);

export class Store {
  private data: FileData = { v: 1, source: null, seq: 0, halted: null, traders: {} };
  readonly events: ExecEvent[] = [];
  private eventSeq = 0;
  private reported = 0;
  private lockPath: string | null = null;

  /** `path` null: memory only. */
  constructor(readonly path: string | null = null) {
    if (path && existsSync(path)) {
      const loaded = JSON.parse(readFileSync(path, 'utf8')) as FileData;
      if (loaded.v !== 1) throw new Error(`${path}: an unknown state file version`);
      this.data = loaded;
    }
  }

  /**
   * One running copy per state file: a lock file holding this process's id, taken over only when
   * that process is gone. Released on exit.
   */
  lock(): void {
    if (!this.path) return;
    const lockPath = `${this.path}.lock`;
    mkdirSync(dirname(lockPath), { recursive: true });
    for (let tries = 0; tries < 2; tries++) {
      try {
        const fd = openSync(lockPath, 'wx', 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        this.lockPath = lockPath;
        process.on('exit', () => this.unlock());
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const pid = Number(readFileSync(lockPath, 'utf8'));
        if (Number.isInteger(pid) && pid > 0 && alive(pid)) throw new Error(`another copy of trade-exec (process ${pid}) uses ${this.path}`);
        unlinkSync(lockPath);
      }
    }
    throw new Error(`could not lock ${this.path}`);
  }

  unlock(): void {
    if (!this.lockPath) return;
    try {
      unlinkSync(this.lockPath);
    } catch {
      // Already gone.
    }
    this.lockPath = null;
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(temporary, this.path);
  }

  private trader(trader: string): TraderData {
    this.data.traders[trader] ??= emptyTrader();
    return this.data.traders[trader];
  }

  // ─── what the file is for ────────────────────────────────────────────

  /**
   * The file is for this exchange and these traders' strategies from now on. A file kept for another
   * exchange is refused (its rows name orders on that exchange); a trader's other strategy is taken,
   * and returned so the caller can say so. A trader new to the file has no strategy before.
   */
  claim(exchange: string, strategies: Record<string, string>): { changed: { trader: string; before: string; after: string }[] } {
    if (this.data.exchange && this.data.exchange !== exchange) {
      throw new Error(`${this.path ?? 'the state'} was kept for ${this.data.exchange}, not ${exchange}: set another "stateFile" in the config, or move this one away once nothing is open on ${this.data.exchange}`);
    }
    const kept = this.data.strategies ?? {};
    const changed: { trader: string; before: string; after: string }[] = [];
    for (const [trader, after] of Object.entries(strategies)) {
      const before = kept[trader] ?? (this.data.traders[trader] ? this.data.strategy : undefined);
      if (before && before !== after) changed.push({ trader, before, after });
    }
    this.data.exchange = exchange;
    this.data.strategies = { ...kept, ...strategies };
    delete this.data.strategy;
    this.save();
    return { changed };
  }

  // ─── the snapshot taken ──────────────────────────────────────────────

  lastSeq(): number {
    return this.data.seq;
  }

  source(): string | null {
    return this.data.source;
  }

  setSnapshot(source: string, seq: number, followed?: { traders: string[]; at: number }): void {
    this.data.source = source;
    this.data.seq = seq;
    if (followed) this.data.followed = { traders: [...followed.traders], at: followed.at };
    this.save();
  }

  /** Whom the engine followed in the last snapshot taken, for the check at start; null before the first. */
  lastFollowed(): { traders: string[]; at: number } | null {
    return this.data.followed ? copy(this.data.followed) : null;
  }

  // ─── per coin ────────────────────────────────────────────────────────

  async desired(trader: string): Promise<Map<string, DesiredRow>> {
    return new Map(Object.entries(copy(this.data.traders[trader]?.desired ?? {})));
  }

  async setDesired(trader: string, row: DesiredRow): Promise<void> {
    this.trader(trader).desired[row.instId] = copy(row);
    this.save();
  }

  async clearDesired(trader: string, instId: string): Promise<void> {
    if (!this.data.traders[trader]?.desired[instId]) return;
    delete this.data.traders[trader].desired[instId];
    this.save();
  }

  /** Whether this engine key (a position or an entry) was already acted on. */
  seen(trader: string, key: string): boolean {
    return this.data.traders[trader]?.seen.includes(key) ?? false;
  }

  markSeen(trader: string, key: string): void {
    const data = this.trader(trader);
    if (data.seen.includes(key)) return;
    data.seen.push(key);
    if (data.seen.length > SEEN_KEPT) data.seen.splice(0, data.seen.length - SEEN_KEPT);
    this.save();
  }

  // ─── halts ───────────────────────────────────────────────────────────

  /** Why new entries are halted for this trader (or every trader), or null. */
  async halted(trader: string): Promise<string | null> {
    return this.data.halted ?? this.data.traders[trader]?.halted ?? null;
  }

  async setHalted(trader: string, reason: string | null, _at?: number): Promise<void> {
    if (trader === ALL) this.data.halted = reason;
    else this.trader(trader).halted = reason;
    this.save();
  }

  // ─── fills ───────────────────────────────────────────────────────────

  async fillsAfter(trader: string): Promise<number> {
    return this.data.traders[trader]?.fillsAfter ?? 0;
  }

  /** Keeps the fills not seen before and returns them; moves the cursor. */
  async addFills(trader: string, fills: FillRecord[], after: number, _at?: number): Promise<FillRecord[]> {
    const data = this.trader(trader);
    const known = new Set(data.fillIds);
    const fresh = fills.filter(fill => !known.has(fill.tradeId));
    data.fillIds.push(...fresh.map(fill => fill.tradeId));
    if (data.fillIds.length > FILLS_KEPT) data.fillIds.splice(0, data.fillIds.length - FILLS_KEPT);
    data.fillsAfter = Math.max(after, data.fillsAfter);
    this.save();
    return fresh;
  }

  // ─── events (kept in memory for the API, and written to the log) ─────

  /**
   * One thing the copy did or found (an order placed, a fill, an entry given up). Kept for
   * `/v1/events` and the engine's answer (errors), and written to the log at its level, so the
   * journal shows every order decision (before 2026-12-11 they were in memory only, and two lost
   * entries left no trace in the journal).
   */
  async event(event: NewEvent, at: number): Promise<void> {
    log[event.level](event.text, { trader: event.trader, kind: event.kind, ...(event.code ? { code: event.code } : {}), ...(event.data ?? {}) });
    this.events.push({ seq: ++this.eventSeq, at, trader: event.trader, kind: event.kind, level: event.level, text: event.text, code: event.code ?? null, data: event.data ?? {} });
    if (this.events.length > EVENTS_KEPT) this.events.splice(0, this.events.length - EVENTS_KEPT);
  }

  eventsAfter(after: number, limit: number): ExecEvent[] {
    return this.events.filter(event => event.seq > after).slice(0, limit);
  }

  /**
   * What the engine has not been given yet, now counted as given: the errors (at most 20, for an
   * engine from before `events`) and every event (at most `REPORTED_EVENTS`: the newest, after a note
   * of how many were left out; `/v1/events` keeps them all).
   */
  takeReport(): Pick<SnapshotAnswer, 'errors'> & Required<Pick<SnapshotAnswer, 'events'>> {
    const fresh = this.events.filter(event => event.seq > this.reported);
    this.reported = this.eventSeq;
    const errors = fresh.filter(event => event.level === 'error').slice(-20).map(event => ({ at: event.at, trader: event.trader, text: event.text }));
    const kept = fresh.length > REPORTED_EVENTS ? fresh.slice(-(REPORTED_EVENTS - 1)) : fresh;
    const left = fresh.length - kept.length;
    const events: Required<Pick<SnapshotAnswer, 'events'>>['events'] = kept.map(event => ({ at: event.at, trader: event.trader, kind: event.kind, level: event.level, text: event.text, ...(event.code ? { code: event.code } : {}) }));
    if (left) events.unshift({ at: fresh[0].at, trader: null, kind: 'SNAPSHOT', level: 'warn', text: `${left} earlier event${left === 1 ? '' : 's'} left out of this answer (GET /v1/events on the copy has them)`, code: 'TRIMMED' });
    return { errors, events };
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
