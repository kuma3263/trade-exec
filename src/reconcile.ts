/**
 * Every pass (the config's `reconcileSeconds`, 10 s), per sub-account, after `converge`, the exchange is held to
 * what this copy is doing on each coin (`DesiredRow`):
 *
 * - **No position without a stop.** A position with no live stop gets the asked stop at once; one
 *   with no stop that the engine doesn't know is closed with a limit crossing the spread (the hard
 *   rule outranks everything). A stop at another price is moved to the asked one; a stop the price
 *   is already past closes the position the same way.
 * - A limit being worked at the market (an entry, or a close) is moved to the book or ends
 *   (`working.ts`).
 * - A position the engine doesn't know (with its stop) halts new entries on that sub-account and
 *   is reported: a person decides.
 * - The take-profit is placed once the entry has filled; with no position left, every exit order
 *   and stop on the coin goes.
 * - Fills since the last pass, and positions opened, changed or closed, go to the event feed.
 *
 * It uses the account's quiet client, so a snapshot's orders never wait behind it.
 */

import type { Account, ExecContext } from './account';
import { d, plain } from './decimal';
import { ExchangeError } from './exchange/errors';
import { ensureStop, ensureTp, startExit } from './executor';
import { advance, cleanUp, closeNow, derivedId, type Orders, type Step } from './working';
import { type ReasonCode, reasonOf } from './reasons';
import type { NewEvent } from './store';
import { toErrorMessage } from './util';

/** How often the reconciler reads each sub-account's balance for the status: one request a minute. */
export const EQUITY_EVERY_MS = 60_000;

export async function reconcile(account: Account, ctx: ExecContext): Promise<void> {
  const { trader } = account;
  const client = account.quiet;
  const events: NewEvent[] = [];
  const say = (level: NewEvent['level'], kind: NewEvent['kind'], text: string, data: Record<string, unknown> = {}, code?: ReasonCode) => events.push({ trader, kind, level, text, data, code });
  /** One step of a limit being worked at the market, reported when it did something or ended. */
  const work = async (kind: 'ENTRY' | 'EXIT', instId: string, stamp: string) => {
    const orders: Orders = [];
    const step = await advance(account, client, ctx, instId, orders);
    if (step.state === 'gave-up') say('error', 'RECONCILE', `${instId}: the entry at the market was given up, so this sub-account differs from the paper book: ${step.detail}`, { instId, orders }, step.code);
    else if (orders.length || step.state === 'done') say('info', 'RECONCILE', `${instId}: ${kind === 'ENTRY' ? 'entry' : 'close'} ${step.state === 'done' ? 'done' : 'worked'}: ${step.detail}`, { instId, orders });
    if (kind === 'ENTRY' && step.state !== 'working') await tpAfterEntry(instId, stamp);
  };
  /**
   * An entry this pass finished (filled, or given up with part of it held): its take-profit goes on
   * now, not on the next pass. On BloFin demo on 2026-12-11 it went on 22 s after the fill: one pass
   * to see the fill, and the next to set the take-profit.
   */
  const tpAfterEntry = async (instId: string, stamp: string) => {
    const want = (await ctx.store.desired(trader)).get(instId);
    if (!want || want.work || !want.tp) return;
    const orders: Orders = [];
    const outcome = await ensureTp(account, client, instId, want.tp, stamp, orders);
    if (orders.length) say('info', 'PROTECTION', `${instId}: take-profit at ${want.tp} (${outcome})`, { instId, orders });
  };
  try {
    const positions = await client.positions();
    const pending = await client.openOrders();
    const stops = await client.stops();
    const desired = await ctx.store.desired(trader);
    // The equity, for the status the engine shows (its Health page and trade-exec channel): once a minute.
    if (account.equityAt === null || ctx.now() - account.equityAt >= EQUITY_EVERY_MS) {
      account.equity = (await client.balance()).equity;
      account.equityAt = ctx.now();
    }
    const instIds = new Set([...positions.map(row => row.instId), ...pending.map(row => row.instId), ...stops.map(row => row.instId), ...desired.keys()]);

    for (const instId of instIds) {
      const orders: Orders = [];
      const held = positions.find(row => row.instId === instId);
      const want = desired.get(instId);
      const entries = pending.filter(row => row.instId === instId && !row.reduceOnly);
      const exits = pending.filter(row => row.instId === instId && row.reduceOnly && row.type !== 'market');
      const live = stops.filter(row => row.instId === instId && row.trigger !== null);
      const stamp = derivedId(trader, instId, String(ctx.now()));

      if (held) {
        const long = Number(held.contracts) > 0;
        if (!want || (want.direction === 'LONG') !== long) {
          if (!live.length) {
            await closeNow(client, await account.instruments.get(instId), instId, held.contracts, ctx.limits.crossCap, derivedId(stamp, 'unprotected'), orders);
            say('error', 'PROTECTION', `${instId}: a position the engine doesn't know had no stop: closing it with a limit across the spread`, { instId, contracts: held.contracts, orders }, 'NO_STOP');
            continue;
          }
          if (!account.strangers.has(instId)) {
            account.strangers.add(instId);
            const reason = `a position the engine doesn't know is open on ${instId}`;
            await ctx.store.setHalted(trader, reason, ctx.now());
            say('error', 'RECONCILE', `${instId}: ${reason} (${held.contracts} contracts, with a stop): new entries halted until a person looks`, { instId, contracts: held.contracts }, 'UNKNOWN_POSITION');
          }
          continue;
        }
        if (!live.some(row => d(row.trigger!).eq(d(want.stop)))) {
          const outcome = await ensureStop(client, instId, want.stop, derivedId(stamp, 'stop'), orders);
          let closing: Step | null = null;
          if (outcome === 'past') {
            closing = await startExit(account, client, ctx, instId, { keep: d(0), crossNow: true, seed: derivedId(stamp, 'past'), why: `the price was past the stop ${want.stop}` }, orders);
          }
          const what = closing ? `the price was past ${want.stop}: ${closing.detail}` : outcome === 'placed' ? `stop placed at ${want.stop}` : outcome;
          if (!live.length) say('error', 'PROTECTION', `${instId}: the position had no stop on the exchange: ${what}`, { instId, orders }, 'NO_STOP');
          else say('warn', 'PROTECTION', `${instId}: the stop on the exchange was at ${live.map(row => row.trigger).join(', ')}, the engine's is ${want.stop}: ${what}`, { instId, orders }, 'STOP_FIXED');
          if (closing) continue;
        }
        if (want.work) {
          await work(want.work.kind, instId, stamp);
          continue;
        }
        const size = d(held.contracts).abs();
        const tpRight = want.tp
          ? exits.length === 1 && exits[0].price !== null && d(exits[0].price).eq(d(want.tp)) && d(exits[0].size).minus(d(exits[0].filled)).eq(size)
          : exits.length === 0;
        if (!tpRight) {
          const tpOrders: Orders = [];
          const outcome = await ensureTp(account, client, instId, want.tp, stamp, tpOrders);
          if (tpOrders.length) say('info', 'PROTECTION', `${instId}: take-profit ${want.tp ? `at ${want.tp}` : 'removed'} (${outcome})`, { instId, orders: tpOrders });
        }
        if (want.entryId && !entries.some(row => row.clientOrderId === want.entryId)) await ctx.store.setDesired(trader, { ...want, entryId: null, updatedAt: ctx.now() });
        continue;
      }

      if (want?.work) {
        await work(want.work.kind, instId, stamp);
        continue;
      }
      if (entries.length) {
        for (const entry of entries) {
          if (want && entry.clientOrderId === want.entryId && entry.stop) continue;
          // Not the engine's, or (never) without its stop: it goes.
          try {
            await client.cancelOrder(instId, entry.orderId);
          } catch (error) {
            if (!(error instanceof ExchangeError)) throw error;
          }
          say(entry.stop ? 'warn' : 'error', 'RECONCILE', `${instId}: cancelled a resting entry ${entry.stop ? 'the engine did not ask for' : 'with no stop'}`, { instId, orderId: entry.orderId }, entry.stop ? 'UNKNOWN_ORDER' : 'NO_STOP');
        }
        continue;
      }
      // Flat: nothing may be left on the coin.
      await cleanUp(client, instId, orders);
      if (orders.length) say('info', 'RECONCILE', `${instId}: flat, so ${orders.length} left-over order(s) cancelled`, { instId, orders });
      // A resting entry gone from the exchange: `converge` finds out why (never placed: placed again; filled and closed, or cancelled: not).
    }

    // Positions opened, changed and closed since the last pass.
    const now = new Map(positions.map(row => [row.instId, row.contracts]));
    if (account.lastPositions) {
      for (const [instId, contracts] of now) {
        const was = account.lastPositions.get(instId);
        if (was === undefined) say('info', 'POSITION', `${instId}: opened ${Number(contracts) > 0 ? 'LONG' : 'SHORT'} ${plain(d(contracts).abs())} contracts`, { instId, contracts });
        else if (was !== contracts) say('info', 'POSITION', `${instId}: now ${plain(d(contracts).abs())} contracts (was ${plain(d(was).abs())})`, { instId, contracts, was });
      }
      for (const [instId, contracts] of account.lastPositions) if (!now.has(instId)) say('info', 'POSITION', `${instId}: closed`, { instId, was: contracts });
    }
    account.lastPositions = now;

    // Fills. The first pass only marks where to start: older fills are not news.
    const after = await ctx.store.fillsAfter(trader);
    const fills = await client.fills(after || undefined);
    const newest = fills.reduce((top, row) => Math.max(top, row.at), after);
    const fresh = await ctx.store.addFills(trader, fills, newest || ctx.now(), ctx.now());
    if (after) {
      for (const fill of fresh.sort((a, b) => a.at - b.at)) {
        say('info', 'FILL', `${fill.instId}: ${fill.side} ${fill.contracts} contracts at ${fill.price}`, { ...fill });
      }
    }
    if (account.lastError !== null) say('info', 'ERROR', 'the checks of the sub-account go through again', {}, 'OK');
    account.lastError = null;
    account.lastReconcileAt = ctx.now();
  } catch (error) {
    const message = toErrorMessage(error);
    if (account.lastError !== message) say('error', 'ERROR', `reconcile failed: ${message}`, {}, reasonOf(error));
    account.lastError = message;
  } finally {
    for (const event of events) await ctx.store.event(event, ctx.now());
  }
}
