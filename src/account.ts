/** A sub-account as the service holds it: one trader, his own key, two clients on it (both behind the guard). */

import type { StrategyName } from './contract';
import type { Instruments } from './exchange/instruments';
import type { Exchange } from './exchange/types';
import { d, type Dec } from './decimal';
import type { Costs } from './sizing';
import type { Store } from './store';

export interface Account {
  trader: string;
  /** The engine's book this sub-account copies, from the config: each trader has his own. */
  strategy: StrategyName;
  /** The % of its equity a full-size trade of his risks at its stop (the config's `riskPercent`; `sizing.ts`). */
  riskPercent: Dec;
  /** For snapshots: its requests go first through the IP gate. */
  client: Exchange;
  /** For the reconciler: waits for the snapshots' requests. */
  quiet: Exchange;
  instruments: Instruments;
  /** Why no entry may be placed on it (its key or its settings), or null. Exits still run. */
  notReady: string | null;
  /** Leverage already set per instrument, so an entry doesn't set it again. */
  leverage: Map<string, number>;
  /** Signed contracts per instrument at the last pass, for the position events. Null before the first. */
  lastPositions: Map<string, string> | null;
  /** Instruments already reported as holding a position the engine doesn't know. */
  strangers: Set<string>;
  /** The last reconcile error, so a repeated one is reported once. */
  lastError: string | null;
  /**
   * Converge's errors as last reported, so a repeated one is reported once (each pass and each
   * snapshot runs converge, about four times a minute): `''` for reading the sub-account, else the
   * coin's instrument. Removed, with one info event, once that read or coin goes through again.
   */
  convergeErrors: Map<string, string>;
  lastReconcileAt: number | null;
  /** The sub-account's equity (USDT) as the reconciler last read it, and when: read once a minute, for the status. */
  equity: string | null;
  equityAt: number | null;
  /** In the newest snapshot's `followed`: false once the engine no longer follows him (his open trades are still managed). Null before the first snapshot. */
  followed: boolean | null;
  /** The engine sent his books but none for his strategy (the strategies it sent), or null. */
  noBook: string | null;
}

export interface Limits {
  /** A position the paper book opened (or added to) longer ago than this is not entered at the market. */
  maxEntryAgeMs: number;
  /** An entry's margin may be at most this share of the sub-account's equity. */
  maxMarginShare: Dec;
  /** A close joins the book this long before it crosses the spread. */
  closeJoinMs: number;
  /** An entry at the market is re-priced to the book this long, then given up. */
  entryChaseMs: number;
  /** ...and no further than this share from the engine's price. */
  entryChaseMax: Dec;
  /** A limit that crosses the spread goes at most this share past the best price. */
  crossCap: Dec;
}

export interface ExecContext {
  store: Store;
  now: () => number;
  limits: Limits;
  /** The fees and slippage an entry's risk is sized with (`sizing.ts`: `COSTS`; the tests' `NO_COSTS`). */
  costs: Costs;
  /** Waits (a short pause while the exchange's lists catch up); the tests pass one that returns at once. Default: real time. */
  sleep?: (ms: number) => Promise<void>;
}

export function newAccount(trader: string, strategy: StrategyName, client: Exchange, quiet: Exchange, instruments: Instruments, riskPercent: Dec = d(1)): Account {
  return { trader, strategy, riskPercent, client, quiet, instruments, notReady: null, leverage: new Map(), lastPositions: null, strangers: new Set(), lastError: null, convergeErrors: new Map(), lastReconcileAt: null, equity: null, equityAt: null, followed: null, noBook: null };
}
