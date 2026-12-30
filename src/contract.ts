/**
 * The wire format between the paper engine (localLambdas) and each copy of this service. Version 3.
 *
 * The same file is copied, not imported, into both repos: `trade-exec/src/contract.ts` and
 * `localLambdas/exec/contract.ts`. Change both together, and bump `v` for a change an older peer
 * would misread.
 *
 * The engine sends state, not commands: `PUT /v1/snapshot` with one `Snapshot`, signed with the
 * engine's private key (`auth.ts`), to every copy it serves, after every step that changed a book
 * and every 30 s besides. A snapshot says, per trader and per strategy, what that paper book holds
 * now: positions with their stops and take-profits, resting entries with the take-profit each will
 * have, and what closed in the last minutes and why. A call taken and a step of his decided are
 * shown at once, as the engine will certainly apply them at its next bar (a minute or two later).
 * Each copy follows the traders it chose (only traders in `followed`), each on his own sub-account
 * with the strategy chosen for him there (its config), and moves those sub-accounts to match. A
 * snapshot lost on the way changes nothing: the next one says it all again. One older than the last
 * one taken (`seq`) is ignored.
 *
 * Sizes are in the coin and are the paper book's: a copy follows them as shares (a part he took is
 * the same share of what the copy entered), and never sizes its own entries from them. It works out
 * each entry's size itself (since 2026-12-17), from its own sub-account's equity and settings, the
 * entry and the stop, and the trader's `risk` in R. Prices are plain decimal strings. Nothing here
 * is ever a key.
 */

import * as z from 'zod/v4';

export const CONTRACT_VERSION = 3;

/**
 * The strategies a copy can follow: the engine's exit plans, by the names its books carry. Both take
 * the same calls at the same size and the same stop (a stop hit costs 1% of the account); they differ
 * in how they get out.
 */
export const STRATEGIES = {
  /** The trader's own account: one take-profit for the whole position at 1R (the fill plus the stop's distance). His closes, partial closes and stop moves are followed too; his last target closes it first when it is nearer than 1R. */
  'one-r-and-out': 'all out at 1R',
  /** A shadow of the account that copies him: his targets (the position split over them), his closes, partial closes and stop moves, and the stop to breakeven after his first take-profit. */
  'copy-him': 'copy the trader exactly',
} as const;
export type StrategyName = keyof typeof STRATEGIES;
/** A strategy's name on the wire: any exit plan the engine runs, so a newer engine never breaks an older copy. */
export const strategyName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

const num = z.string().regex(/^\d+(\.\d+)?$/, 'a positive decimal as a string');
const direction = z.enum(['LONG', 'SHORT']);
const key = z.string().min(1).max(64);
const instId = z.string().regex(/^[A-Z0-9]{1,24}-USDT$/);
const ms = z.number().int().nonnegative();
const leverage = z.number().int().min(1).max(125);
export const traderName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);

/** An open position of the paper book. One per coin. */
export const positionSchema = z.object({
  /** The engine's position key: the same for the life of the position. */
  key,
  instId,
  direction,
  /** Open now, less what his closes still to fill take off (the engine's limit at his price, or his step decided and not played yet). */
  size: num,
  /** Entered in all (the open plus any adds): a copy holds `size ÷ entered` of what it entered. */
  entered: num,
  /** When it opened, and when it was last added to (ms): an entry at the market is not sent late. */
  openedAt: ms,
  enteredAt: ms,
  /** The engine's average entry. */
  entry: num,
  stop: num,
  /** The take-profit that closes everything still open, or null. */
  tp: num.nullable(),
  leverage,
  /**
   * His risk on the trade in R, as his words gave it ("0.3R": 0.1 to 1), 1 when they gave none. A copy sizes its own
   * entry from it (2026-12-17): its equity, its own 1R and the trader's multiple there, the entry and the stop. Absent
   * from an engine before then, and a copy then enters nothing new from it.
   */
  risk: num.optional(),
});

/** A resting entry of the paper book: a limit at his entry, or post-only at the price then. */
export const entrySchema = z.object({
  key,
  instId,
  direction,
  price: num,
  size: num,
  postOnly: z.boolean(),
  stop: num,
  leverage,
  placedAt: ms,
  expiresAt: ms,
  /**
   * The take-profit its plan rests once it fills at `price`, as the position's `tp` will be: for a copy whose own entry
   * fills before the paper book's. Null when the plan rests none; absent from an engine before 2026-12-15 (a copy then
   * waits for the paper position's).
   */
  tp: num.nullable().optional(),
  /** His risk on the trade in R, as a position's `risk`. */
  risk: num.optional(),
});

/** A position the paper book closed in the last minutes, and what closed it. */
export const closedSchema = z.object({
  key,
  instId,
  direction,
  /**
   * The engine's cause: STOP, TARGET, MESSAGE (his close), MANUAL (the owner's), LIQUIDATION, ... A stop or a liquidation
   * is closed at once; anything else joins the book first.
   */
  by: z.string().max(40),
  at: ms,
});

export const bookSchema = z.object({
  /** The paper book's equity: what its sizes were sized from. A copy sizes its own entries (`risk`), not from this. */
  equity: num,
  positions: z.array(positionSchema).max(200),
  entries: z.array(entrySchema).max(200),
  closed: z.array(closedSchema).max(200),
});

export const snapshotSchema = z.object({
  v: z.literal(CONTRACT_VERSION),
  /** The engine's account id. A new account is a new source. */
  source: key,
  /** Only grows. A copy ignores a snapshot whose seq is not above the last one it took. */
  seq: z.number().int().positive(),
  /** The engine's clock when the books were last changed (ms). */
  at: ms,
  /** When it was sent (ms). */
  sentAt: ms,
  /**
   * The traders the engine follows now: a copy follows at most these. A trader the engine stopped
   * following keeps his book in `traders` until his open trades close, and opens nothing new.
   */
  followed: z.array(traderName).max(200),
  /**
   * Every trader whose account has had a call, by name, then his books by strategy (`STRATEGIES`):
   * each book is sized from the same equity, the account's. A trader missing here, or a strategy
   * missing for him, is left alone on a copy, never closed.
   */
  traders: z.record(traderName, z.record(strategyName, bookSchema)),
});

export type Snapshot = z.infer<typeof snapshotSchema>;
/** One trader's books, by strategy. */
export type TraderBooks = Snapshot['traders'][string];
export type BookState = z.infer<typeof bookSchema>;
export type PositionState = z.infer<typeof positionSchema>;
export type EntryState = z.infer<typeof entrySchema>;
export type ClosedState = z.infer<typeof closedSchema>;
export type Direction = z.infer<typeof direction>;

export type EventKind = 'SNAPSHOT' | 'ORDER' | 'FILL' | 'POSITION' | 'PROTECTION' | 'RECONCILE' | 'HALT' | 'ERROR';
export type EventLevel = 'info' | 'warn' | 'error';

export interface ExecEvent {
  /** Only grows while the process runs. */
  seq: number;
  at: number;
  trader: string | null;
  kind: EventKind;
  level: EventLevel;
  text: string;
  /** The short reason of a warn or an error, and `OK` when what failed works again; null on the rest. */
  code: string | null;
  data: Record<string, unknown>;
}

/** What a copy answers to a snapshot: whether it took it, and how each of its sub-accounts is. */
export const snapshotAnswerSchema = z.object({
  /** Who answers: the copy's own name (its config's `name`). */
  name: z.string(),
  /** False when the snapshot was older than one already taken. */
  taken: z.boolean(),
  /** The newest seq this copy has taken. */
  seq: z.number().int().nonnegative(),
  /** The exchange its sub-accounts are on (its config's `exchange`). */
  exchange: z.string().max(40),
  accounts: z.array(z.object({
    trader: z.string(),
    /** The strategy this trader's sub-account follows: each trader has his own. */
    strategy: z.string().max(40),
    ready: z.boolean(),
    halted: z.string().nullable(),
    positions: z.number().int().nonnegative(),
    lastError: z.string().nullable(),
    /** The engine follows him (in the newest snapshot's `followed`). */
    followed: z.boolean(),
    /** The sub-account's equity in USDT as last read (once a minute), or null before the first read. Optional: a copy from before 2026-12-12 sends none. */
    equity: z.string().nullable().optional(),
  })),
  /** Errors since the last answer (at most 20), for an engine from before `events`. */
  errors: z.array(z.object({ at: z.number(), trader: z.string().nullable(), text: z.string() })),
  /**
   * Everything the copy did or hit since the last answer, errors included, oldest first (at most 50:
   * the newest, after a note of how many were left out). The engine posts them to its trade-exec
   * channel, and reads these instead of `errors` when they are there. Optional: a copy from before
   * 2026-12-12 sends none, and an older engine ignores them. `level` is info, warn or error. `code` is
   * the short reason of a warn or an error ("NET", "EXCH_DOWN": trade-exec `src/reasons.ts`), and "OK"
   * when what failed works again; a copy from before 2026-12-25 sends none.
   */
  events: z.array(z.object({ at: z.number(), trader: z.string().nullable(), kind: z.string(), level: z.string(), text: z.string(), code: z.string().max(24).optional() })).optional(),
});

export type SnapshotAnswer = z.infer<typeof snapshotAnswerSchema>;
