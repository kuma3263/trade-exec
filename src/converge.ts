/**
 * One trader's sub-account moved toward his paper book, as the newest snapshot gives it. Run on
 * every snapshot taken and every reconcile pass, inside the trader's queue, coin by coin (a coin
 * that fails doesn't stop the others; the next pass tries it again).
 *
 * Per coin, with P the paper's position there, E its resting entry, W what this copy is doing there
 * (`DesiredRow`) and what the exchange holds:
 * - **A new position** (P, no W, the exchange flat): entered at the market (a worked limit) when it opened
 *   less than `maxEntryAgeSeconds` ago and the snapshot is fresh; otherwise not entered late.
 *   Each engine key is acted on once (`seen`), so a given-up or refused entry is never sent again.
 * - **A resting entry** (E, no W): a limit at his price with its stop, until it expires (on an exchange
 *   whose entries are fill-or-kill, nothing rests: a fill-or-kill limit at his price each pass the book
 *   is there, `working.ts`), and the
 *   take-profit the paper position will have (E's `tp`), which the reconciler puts on as soon as the
 *   limit fills here, whole or part, sized to what is held: a copy's limit can fill before the paper
 *   book's (16 minutes before it on ryukxbt's demo copy on 2026-12-14), and is not left with its stop
 *   alone until then. A changed `tp` is followed while it rests; an engine that sends none leaves it to
 *   the paper position's.
 * - **E filled in the paper book** (P, W following E): W follows P from then on, its take-profit
 *   included (P's `tp` replaces E's, also while this copy's limit still rests), and what this copy
 *   entered stands for what P entered (`refSize`): the engine sizes its own entry when it places it,
 *   so that can differ a little from E's planned size, and the difference is no part he took.
 * - **W following P**: the stop and the take-profit follow P's; an add is a warning, never entered (a
 *   copy never adds); a part closed in the paper book is the same share closed here (`full × size ÷ refSize` is kept);
 *   a position the exchange's own stop or take-profit already closed is left closed.
 * - **Gone from the paper book** (W, no P or E): what the exchange holds is closed (at once after a stop
 *   or a liquidation, else joining the book first) and the entries on the coin cancelled.
 * - A trader missing from the snapshot is left alone, never closed.
 */

import type { Account, ExecContext } from './account';
import type { BookState, EntryState, PositionState } from './contract';
import { d, floorTo, plain, ZERO } from './decimal';
import { passes } from './exchange/errors';
import { priceOn } from './exchange/instruments';
import type { OrderInfo, PositionInfo } from './exchange/types';
import { moveStop, placeEntry, setTakeProfit, startExit } from './executor';
import { type ReasonCode, reasonOf } from './reasons';
import type { DesiredRow, NewEvent } from './store';
import { toErrorMessage } from './util';
import { cleanUp, derivedId, type Orders } from './working';

export interface ConvergeInput {
  book: BookState;
  /** The engine account the snapshot came from: part of every order id. */
  source: string;
  /** False when the newest snapshot is older than `snapshotStaleSeconds`: no new entries. */
  fresh: boolean;
}

const URGENT = /STOP|LIQUID/i;

export async function converge(account: Account, ctx: ExecContext, input: ConvergeInput): Promise<void> {
  const { trader, client } = account;
  const events: NewEvent[] = [];
  const say = (level: NewEvent['level'], kind: NewEvent['kind'], text: string, data: Record<string, unknown> = {}, code?: ReasonCode) => events.push({ trader, kind, level, text, data, code });
  // Converge runs every pass and every snapshot: an error that stays (a refused key, a coin that keeps
  // failing) is said once, again only when it changes, and its end once.
  const failing = account.convergeErrors;
  const failed = (where: string, level: NewEvent['level'], code: ReasonCode, text: string, data: Record<string, unknown> = {}) => {
    if (failing.get(where) !== text) say(level, 'ERROR', text, data, code);
    failing.set(where, text);
  };
  const cleared = (where: string, text: string, data: Record<string, unknown> = {}) => {
    if (failing.delete(where)) say('info', 'ERROR', text, data, 'OK');
  };
  try {
    const [positions, pending, desired, halted] = await Promise.all([client.positions(), client.openOrders(), ctx.store.desired(trader), ctx.store.halted(trader)]);
    cleared('', 'the sub-account can be read again');
    const instIds = new Set([...input.book.positions.map(row => row.instId), ...input.book.entries.map(row => row.instId), ...desired.keys()]);
    for (const instId of instIds) {
      try {
        await coin(account, ctx, input, {
          instId,
          paper: input.book.positions.find(row => row.instId === instId) ?? null,
          entry: input.book.entries.find(row => row.instId === instId) ?? null,
          want: desired.get(instId) ?? null,
          held: positions.find(row => row.instId === instId) ?? null,
          entries: pending.filter(row => row.instId === instId && !row.reduceOnly),
          halted,
        }, say);
        cleared(instId, `${instId}: goes through again`, { instId });
      } catch (error) {
        failed(instId, passes(error) ? 'warn' : 'error', reasonOf(error), `${instId}: ${toErrorMessage(error)}; tried again next pass`, { instId });
      }
    }
    // A coin no longer in play forgets its error: if it comes back failing, that is said again.
    for (const where of failing.keys()) if (where !== '' && !instIds.has(where)) failing.delete(where);
  } catch (error) {
    if (client.keyRejected) {
      // Refused keys stay refused for the life of the process (`KeyRejected`): say that it has stopped,
      // and answer the engine "not ready", so it is not mistaken for a read that fails now and then.
      const why = `the exchange refused ${trader}'s key, so nothing more is sent for him until trade-exec is restarted: fix the key (or bind it to the address this copy connects from), then restart (${toErrorMessage(error)})`;
      account.notReady ??= why;
      failed('', 'error', 'KEY_REFUSED', why);
    } else failed('', 'error', reasonOf(error), `could not read the sub-account: ${toErrorMessage(error)}`);
  } finally {
    for (const event of events) await ctx.store.event(event, ctx.now());
  }
}

interface Coin {
  instId: string;
  paper: PositionState | null;
  entry: EntryState | null;
  want: DesiredRow | null;
  held: PositionInfo | null;
  entries: OrderInfo[];
  halted: string | null;
}

type Say = (level: NewEvent['level'], kind: NewEvent['kind'], text: string, data?: Record<string, unknown>, code?: ReasonCode) => void;
type Report = (level: NewEvent['level'], text: string, orders: Orders, code?: ReasonCode) => void;

async function coin(account: Account, ctx: ExecContext, input: ConvergeInput, c: Coin, say: Say): Promise<void> {
  const { trader, client } = account;
  const { store } = ctx;
  const { instId, paper, entry, held } = c;
  let want = c.want;
  const now = ctx.now();
  const id = (...parts: string[]) => derivedId(input.source, trader, ...parts);
  const report: Report = (level, text, orders, code) => say(level, 'ORDER', `${instId}: ${text}`, { instId, orders }, code);
  const heldLong = held ? Number(held.contracts) > 0 : null;
  const spec = await account.instruments.get(instId);
  /** Two prices the same on the exchange's tick. */
  const same = (a: string | null, b: string | null) => (a === null || b === null ? a === b : priceOn(spec, d(a)) === priceOn(spec, d(b)));
  const closeAll = async (key: string, why: string) => {
    const closed = input.book.closed.find(row => row.key === key);
    const orders: Orders = [];
    const step = await startExit(account, client, ctx, instId, { keep: ZERO, crossNow: closed ? URGENT.test(closed.by) : false, seed: id(key, 'close'), why }, orders);
    if (orders.length || step?.state !== 'working') report('info', `${why}: ${step?.detail ?? 'nothing held'}`, orders);
  };
  const dropRow = async (text: string | null) => {
    const orders: Orders = [];
    for (const order of c.entries) {
      if ((await client.cancelOrder(instId, order.orderId)) === 'cancelled') orders.push({ clientOrderId: order.clientOrderId, orderId: order.orderId, what: 'cancelled the resting entry' });
    }
    await cleanUp(client, instId, orders);
    await store.clearDesired(trader, instId);
    if (text && orders.length) report('info', text, orders);
  };
  /** An earlier trade on the coin goes before the paper's new one is followed. */
  const clearEarlier = async () => {
    if (held) await closeAll(want!.positionKey ?? want!.entryKey ?? instId, 'an earlier trade on this coin is closed first');
    else await dropRow('an earlier entry on this coin is cancelled first');
  };

  // A close being worked runs to its end, and on to all of it once the paper book has closed too.
  if (want?.work?.kind === 'EXIT' && !(paper && want.positionKey === paper.key)) {
    if (held && !d(want.work.size).isZero() && !(paper && want.positionKey === paper.key)) {
      await closeAll(want.positionKey ?? want.entryKey ?? instId, 'closed in the paper book');
    }
    return;
  }

  if (paper) {
    if (want && want.positionKey !== paper.key) {
      if (want.entryKey === paper.key) {
        // His limit filled in the paper book: this coin follows the position now.
        // A worked entry (`working.ts`) is placed again each pass, so it may be between orders.
        if (!held && want.work?.kind !== 'ENTRY' && !c.entries.some(order => order.clientOrderId === want!.entryId)) {
          await dropRow(null);
          say('error', 'SNAPSHOT', `${instId}: the paper book's limit entry filled, but this sub-account's is gone from the exchange with nothing held: not entered at the market, so this sub-account differs from the paper book`, { instId, key: paper.key }, 'ENTRY_GONE');
          return;
        }
        // What this copy entered stands for what the paper book entered. The engine sizes its own entry
        // when it places it (at its next bar's open, from the account as it is then), so that can differ
        // a little from the planned entry this copy's order was sized from. Kept at the planned size, the
        // difference was closed here as a part he never took (3 of ryukxbt's 7 demo trades, 13–14 Dec),
        // and every later part of his was off by it.
        want = { ...want, positionKey: paper.key, refSize: paper.entered, entered: paper.entered, updatedAt: now };
        // On an exchange whose entries are fill-or-kill, nothing of ours rested at his price: once the
        // paper book filled it, the entry goes at the book, at most `entryChaseMax` past what the paper
        // book paid, for `entryChaseSeconds`, as an entry the exchange cancelled on arrival does
        // (`placeLimit`). What it paid is his price, or its own fill when that is worse: the plan sent at
        // the decision can rest a limit at his price while the engine, at its next bar's open, finds the
        // price within its chase and enters at the market (ryukxbt's BTC long of 21 Dec: planned at his
        // 45,056.2, filled at 45,182.2; chased from his price, the cap of 45,146.3 was under the paper's
        // own fill and the entry was given up). The risk stays sized from his price (`anchor`).
        if (want.work?.kind === 'ENTRY' && want.work.fillOrKill === 'rest') {
          const his = want.work.anchor;
          const filled = d(paper.entry);
          const worse = his !== null && (paper.direction === 'LONG' ? filled.gt(d(his)) : filled.lt(d(his)));
          const from = worse ? plain(filled) : (his ?? plain(filled));
          want = { ...want, work: { ...want.work, fillOrKill: 'chase', since: now, giveUpAt: now + ctx.limits.entryChaseMs, ...(worse ? { chaseFrom: from } : {}) } };
          const what = worse ? `entered at ${from}, past his ${his}` : `filled his limit at ${from}`;
          say('info', 'SNAPSHOT', `${instId}: the paper book ${what}; entering at the book with fill-or-kill limits, at most ${ctx.limits.entryChaseMax.mul(100).toString()}% past ${from}, for ${Math.round(ctx.limits.entryChaseMs / 1000)} s${worse ? `, sized to risk no more than at ${his}` : ''}`, { instId, key: paper.key });
        }
        await store.setDesired(trader, want);
      } else {
        await clearEarlier();
        return;
      }
    }
    if (!want) {
      if (held || c.entries.length) return; // Not this copy's: the reconciler reports it.
      if (store.seen(trader, paper.key)) return;
      if (!input.fresh) return; // Decided once a fresh snapshot comes.
      store.markSeen(trader, paper.key);
      const age = now - paper.openedAt;
      if (age > ctx.limits.maxEntryAgeMs) {
        say('warn', 'SNAPSHOT', `${instId}: the paper book opened this ${paper.direction.toLowerCase()} ${Math.round(age / 1000)} s ago; an entry at the market is not sent after ${Math.round(ctx.limits.maxEntryAgeMs / 1000)} s`, { instId, key: paper.key }, 'TOO_LATE');
        return;
      }
      const refusal = c.halted ? `entries are halted: ${c.halted}` : account.notReady ? `the sub-account is not ready: ${account.notReady}` : null;
      if (refusal) {
        say('warn', 'SNAPSHOT', `${instId}: not entered: ${refusal}`, { instId, key: paper.key }, c.halted ? 'HALTED' : 'NOT_READY');
        return;
      }
      const placed = await placeEntry(account, ctx, {
        instId, direction: paper.direction, kind: 'OPEN', id: id(paper.key, 'open'), postOnly: true, leverage: paper.leverage, stop: paper.stop,
        risk: paper.risk, anchor: paper.entry, positionKey: paper.key, entryKey: null, refSize: paper.size, entered: paper.entered, tp: paper.tp,
      });
      report(placed.state === 'refused' ? 'error' : 'info', placed.state === 'refused' ? `the entry at the market was refused, so this sub-account differs from the paper book: ${placed.detail}` : placed.detail, placed.orders, placed.code);
      return;
    }

    // This coin follows the paper position.
    const orders: Orders = [];
    if (!same(want.stop, paper.stop)) report('info', await moveStop(account, ctx, instId, paper.stop, id(paper.key), orders), orders.splice(0));
    want = (await store.desired(trader)).get(instId) ?? null;
    if (!want || want.work?.kind === 'ENTRY') return; // Still entering: the reconciler works it.
    const exiting = want.work?.kind === 'EXIT' ? want.work : null;
    if (exiting && d(exiting.size).isZero()) return; // Closing all of it (the stop was past): the reconciler finishes it.
    if (!held) {
      if (exiting) return; // A part being closed, and the exchange is flat: the reconciler ends it.
      if (c.entries.some(order => order.clientOrderId === want!.entryId)) {
        // His limit filled; ours still rests. It takes the paper position's take-profit when it fills.
        if (!same(want.tp, paper.tp)) report('info', await setTakeProfit(account, ctx, instId, paper.tp, id(paper.key, 'tp'), orders), orders.splice(0));
        return;
      }
      // The exchange's own stop or take-profit closed it first; it stays closed.
      await dropRow(null);
      say('info', 'POSITION', `${instId}: the exchange closed this position before the paper book did; it is not entered again`, { instId, key: paper.key });
      return;
    }
    if (heldLong !== (paper.direction === 'LONG')) return; // Not ours: the reconciler reports it.
    // An add in the paper book: a copy never adds to a position (the owner's rule, 2026-12-11; the
    // paper engine makes no adds today). What is held now stands for the paper size after the add, so
    // a part he takes later is the same share here.
    if (!exiting && want.entered !== null && d(paper.entered).gt(d(want.entered))) {
      const added = d(paper.entered).minus(d(want.entered));
      say('warn', 'SNAPSHOT', `${instId}: the paper book added ${plain(added)} to this position; a copy never adds, so it keeps the ${plain(d(held.contracts).abs())} contracts it holds`, { instId, key: paper.key }, 'NO_ADD');
      want = { ...want, full: plain(d(held.contracts).abs()), refSize: paper.size, entered: paper.entered, updatedAt: now };
      await store.setDesired(trader, want);
    }
    // A part closed in the paper book: the same share here. One taken while another is still being
    // closed lowers what that close keeps.
    if (want.full !== null && want.refSize !== null && d(want.refSize).gt(0)) {
      const target = floorTo(d(want.full).mul(d(paper.size)).div(d(want.refSize)), spec.lotSize);
      const from = exiting ? d(exiting.size) : d(held.contracts).abs();
      if (from.minus(target).gte(spec.minSize)) {
        const step = await startExit(account, client, ctx, instId, { keep: target, crossNow: false, seed: id(paper.key, 'part', paper.size), why: `the paper book holds ${paper.size} of ${want.refSize}` }, orders);
        report('info', `part closed in the paper book: keeping ${plain(target)} of ${plain(d(held.contracts).abs())} contracts; ${step?.detail ?? ''}`, orders.splice(0));
        return;
      }
    }
    if (!same(want.tp, paper.tp)) report('info', await setTakeProfit(account, ctx, instId, paper.tp, id(paper.key, 'tp'), orders), orders.splice(0));
    return;
  }

  if (entry) {
    if (want && want.entryKey === entry.key) {
      const orders: Orders = [];
      if (!same(want.stop, entry.stop)) report('info', await moveStop(account, ctx, instId, entry.stop, id(entry.key), orders), orders.splice(0));
      // The take-profit it will have: put on by the reconciler once it fills here (on what is held, if part filled already).
      if (entry.tp !== undefined && !same(want.tp, entry.tp)) report('info', await setTakeProfit(account, ctx, instId, entry.tp, id(entry.key, 'tp'), orders), orders.splice(0));
      // A worked entry (`working.ts`) is placed again each pass by the reconciler: its order may be between tries.
      if (!held && want.work?.kind !== 'ENTRY' && want.entryId && !c.entries.some(order => order.clientOrderId === want!.entryId)) {
        const found = await client.findOrder(instId, want.entryId);
        await store.clearDesired(trader, instId);
        if (!found) {
          // Never reached the exchange (an answer lost on the way): placed again, with the same id.
          await placeLimit(account, ctx, input, entry, want.entryId, report);
        } else {
          say('error', 'SNAPSHOT', `${instId}: the resting entry is gone from the exchange (${found.state}) with nothing held: not placed again, so this sub-account differs from the paper book`, { instId, key: entry.key }, 'ENTRY_GONE');
        }
      }
      return;
    }
    if (want) {
      await clearEarlier();
      return;
    }
    if (held || c.entries.length) return; // Not this copy's.
    if (store.seen(trader, entry.key) || now >= entry.expiresAt) return;
    if (!input.fresh || c.halted || account.notReady) return; // Placed once entries may go.
    await placeLimit(account, ctx, input, entry, id(entry.key, 'limit'), report);
    return;
  }

  // Gone from the paper book.
  if (!want) return;
  if (held) {
    if (heldLong !== (want.direction === 'LONG')) return; // Not ours: the reconciler reports it.
    await closeAll(want.positionKey ?? want.entryKey ?? instId, want.positionKey ? 'closed in the paper book' : 'the paper book never filled this entry; what filled of it here is closed');
    return;
  }
  await dropRow(want.positionKey ? 'closed in the paper book: left-over orders cancelled' : 'the paper book cancelled its entry: cancelled here too');
}

/**
 * The paper book's resting entry, placed once as a limit at its price (post-only made to rest: never
 * across the book). If the exchange cancels it on arrival because the book moved through it (a
 * post-only order that would have taken liquidity), the trade is not dropped: it is entered at the
 * book as a worked entry (`working.ts`: a post-only limit at the near side, moved to the book each
 * pass, given up after `entryChaseSeconds` or `entryChaseMax` past the paper's price). Before
 * 2026-12-11 one such cancel lost the trade (both of ryukxbt's demo entries that day).
 */
async function placeLimit(account: Account, ctx: ExecContext, input: ConvergeInput, entry: EntryState, orderId: string, report: Report): Promise<void> {
  const placed = await placeEntry(account, ctx, {
    instId: entry.instId, direction: entry.direction, kind: 'LIMIT', id: orderId, price: entry.price, postOnly: entry.postOnly, leverage: entry.leverage, stop: entry.stop,
    risk: entry.risk, positionKey: null, entryKey: entry.key, refSize: entry.size, entered: entry.size, tp: entry.tp ?? null,
  });
  ctx.store.markSeen(account.trader, entry.key);
  if (placed.state !== 'crossed') {
    report(placed.state === 'refused' ? 'error' : 'info', placed.state === 'refused' ? `the limit entry was refused, so this sub-account differs from the paper book: ${placed.detail}` : placed.detail, placed.orders, placed.code);
    return;
  }
  const worked = await placeEntry(account, ctx, {
    instId: entry.instId, direction: entry.direction, kind: 'OPEN', id: derivedId(orderId, 'at-the-book'), postOnly: true, leverage: entry.leverage, stop: entry.stop,
    risk: entry.risk, anchor: entry.price, positionKey: null, entryKey: entry.key, refSize: entry.size, entered: entry.size, tp: entry.tp ?? null,
  });
  report(
    worked.state === 'refused' ? 'error' : 'warn',
    worked.state === 'refused'
      ? `${placed.detail}; entering at the book instead was refused, so this sub-account differs from the paper book: ${worked.detail}`
      : `${placed.detail}; entering at the book instead: ${worked.detail}`,
    [...placed.orders, ...worked.orders],
    worked.state === 'refused' ? worked.code : 'CROSSED'
  );
}
