/**
 * Every order is a limit order, even one at the market price (the owner's rule, 2026-12-09).
 * What a market order would have done is done here with limits that are worked:
 *
 * - **An entry at the market** (`ENTRY`): a post-only limit at the near side of the book (a buy at
 *   the bid, a sell at the ask), with its stop attached. Each pass it is moved to the book again
 *   until the contracts are held. It is given up after `entryChaseSeconds` (60), or once the
 *   book has moved `entryChaseMax` (0.2%) against the engine's price: an entry never crosses
 *   the spread, as the paper book's post-only entries don't.
 * - **A close at the market** (`EXIT`): a reduce-only limit down to the contracts to keep. It joins
 *   the book (the maker fee) for `closeJoinSeconds` (30), then crosses the spread with a
 *   limit at most `crossCap` (0.3%) past the best price, so it fills now and never worse. A
 *   close that protects (his stop hit in the paper book, the price past our stop) crosses at once.
 *   The stop stays on the exchange until the position is flat.
 *
 * The work is saved with the coin's desired state, so a restart goes on with it; the reconciler
 * calls `advance` every pass, and `converge` calls it once to place the first order.
 */

import type { Account, ExecContext } from './account';
import { DuplicateClientId, isRefusal } from './exchange/errors';
import { priceOn, type Spec } from './exchange/instruments';
import type { Exchange, NewOrder, OrderInfo } from './exchange/types';
import { d, Dec, floorTo, plain, ZERO } from './decimal';
import type { DesiredRow, Work } from './store';
import { createHash } from 'node:crypto';

/** Orders placed or cancelled on the exchange for one step, for its event. */
export type Orders = { clientOrderId: string | null; orderId: string | null; what: string }[];

/** A 32-hex clientOrderId made from a seed and a tag, the same on every try. */
export const derivedId = (...parts: string[]): string => createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);

export type Urgency = 'join' | 'cross';

/**
 * A limit price at the market. `join` rests on the near side of the book (a buy at the bid, a sell
 * at the ask) and earns the maker fee; `cross` takes the other side, at most `cap` beyond it, and so
 * fills now, never worse than its price.
 */
export function priceAtMarket(spec: Spec, side: 'buy' | 'sell', ticker: { last: string; bid: string | null; ask: string | null }, urgency: Urgency, cap: Dec): string {
  const bid = d(ticker.bid ?? ticker.last);
  const ask = d(ticker.ask ?? ticker.last);
  if (urgency === 'join') return side === 'buy' ? priceOn(spec, bid, 'down') : priceOn(spec, ask, 'up');
  return side === 'buy' ? priceOn(spec, ask.mul(cap.plus(1)), 'up') : priceOn(spec, bid.mul(d(1).minus(cap)), 'down');
}

const open = (order: OrderInfo) => d(order.size).minus(d(order.filled));

/** With no position left: every exit order and stop on the coin goes. */
export async function cleanUp(client: Exchange, instId: string, orders: Orders): Promise<void> {
  if ((await client.positions(instId)).length) return;
  for (const order of (await client.openOrders(instId)).filter(row => row.reduceOnly)) {
    if ((await client.cancelOrder(instId, order.orderId)) === 'cancelled') orders.push({ clientOrderId: order.clientOrderId, orderId: order.orderId, what: 'cancelled a left-over exit order' });
  }
  for (const row of await client.stops(instId)) {
    if ((await client.cancelStop(instId, row.stopId)) === 'cancelled') orders.push({ clientOrderId: row.clientOrderId, orderId: row.stopId, what: 'cancelled a left-over stop' });
  }
}

export interface Step {
  state: 'working' | 'done' | 'gave-up';
  detail: string;
}

/**
 * One step of the coin's working order: keeps it, moves it to the book, crosses the spread, or ends
 * it. Saves the new state. Throws what the exchange throws when it may have reached it.
 */
export async function advance(account: Account, client: Exchange, ctx: ExecContext, instId: string, orders: Orders): Promise<Step> {
  const want = (await ctx.store.desired(account.trader)).get(instId);
  const work = want?.work;
  if (!want || !work) return { state: 'done', detail: 'nothing is being worked' };
  const [positions, pending, ticker, spec] = await Promise.all([client.positions(instId), client.openOrders(instId), client.ticker(instId), account.instruments.get(instId)]);
  const held = positions[0];
  const heldSize = held ? d(held.contracts).abs() : ZERO;
  const current = work.clientOrderId ? (pending.find(order => order.clientOrderId === work.clientOrderId) ?? null) : null;
  const now = ctx.now();
  const save = (next: Work | null, extra: Partial<DesiredRow> = {}) => ctx.store.setDesired(account.trader, { ...want, ...extra, work: next, updatedAt: now });
  const cancelCurrent = async () => {
    if (!current) return;
    if ((await client.cancelOrder(instId, current.orderId)) === 'cancelled') orders.push({ clientOrderId: current.clientOrderId, orderId: current.orderId, what: `took back the limit at ${current.price}` });
  };
  const nextId = () => (work.n === 0 ? work.seed : derivedId(work.seed, 'work', String(work.n)));
  /** Places one limit; false when the exchange refused it outright (the next pass tries again). */
  const place = async (order: NewOrder, what: string): Promise<boolean> => {
    try {
      const placed = await client.placeOrder(order);
      orders.push({ clientOrderId: order.clientOrderId, orderId: placed.orderId, what });
      return true;
    } catch (error) {
      if (error instanceof DuplicateClientId) return true;
      if (isRefusal(error)) {
        orders.push({ clientOrderId: order.clientOrderId, orderId: null, what: `the exchange refused ${what}: ${error.message}` });
        return false;
      }
      throw error;
    }
  };

  if (work.kind === 'EXIT') {
    const keep = d(work.size);
    if (!held || heldSize.lte(keep)) {
      await cancelCurrent();
      if (!held) {
        await cleanUp(client, instId, orders);
        await ctx.store.clearDesired(account.trader, instId);
        return { state: 'done', detail: 'closed: the sub-account is flat on this coin' };
      }
      await save(null);
      return { state: 'done', detail: `closed down to ${plain(heldSize)} contracts` };
    }
    const side = d(held.contracts).gt(0) ? 'sell' : 'buy';
    const urgency: Urgency = work.crossAt !== null && now >= work.crossAt ? 'cross' : 'join';
    const orderType = urgency === 'join' ? 'post_only' : 'limit';
    const price = priceAtMarket(spec, side, ticker, urgency, ctx.limits.crossCap);
    const need = heldSize.minus(keep);
    const how = urgency === 'join' ? 'joining the book' : 'crossing the spread';
    if (current && current.price && d(current.price).eq(d(price)) && open(current).eq(need) && current.type === orderType) {
      return { state: 'working', detail: `closing ${plain(need)} contracts with a limit at ${price}, ${how}` };
    }
    await cancelCurrent();
    const id = nextId();
    // Saved before it is sent: an answer that never comes is looked up by this id on the next pass.
    await save({ ...work, clientOrderId: id, n: work.n + 1 });
    await place({ instId, side, type: orderType, price, size: plain(need), reduceOnly: true, clientOrderId: id }, `a close ${how}: ${side} ${plain(need)} contracts at ${price}`);
    return { state: 'working', detail: `closing ${plain(need)} contracts with a limit at ${price}, ${how}${urgency === 'join' && work.crossAt !== null ? `; it crosses the spread after ${Math.round((work.crossAt - work.since) / 1000)} s` : ''}` };
  }

  // ENTRY
  const long = want.direction === 'LONG';
  const side = long ? 'buy' : 'sell';
  const missing = d(work.size).minus(heldSize);
  const finish = async (state: Step['state'], detail: string): Promise<Step> => {
    await cancelCurrent();
    // What did not fill is not held: the contracts this coin stands for are fewer by that much.
    const short = Dec.max(ZERO, d(work.size).minus(heldSize));
    const full = want.full ? plain(Dec.max(ZERO, d(want.full).minus(short))) : want.full;
    if (held) await save(null, { entryId: null, full });
    else await ctx.store.clearDesired(account.trader, instId);
    return { state, detail };
  };
  if (missing.lt(spec.minSize)) return finish('done', `filled: ${plain(heldSize)} contracts held`);
  const price = priceAtMarket(spec, side, ticker, 'join', ctx.limits.crossCap);
  const anchor = d(work.anchor ?? price);
  const against = (long ? d(price).minus(anchor) : anchor.minus(d(price))).div(anchor);
  const partly = held ? `; ${plain(heldSize)} of ${work.size} contracts filled` : '';
  if (work.giveUpAt !== null && now >= work.giveUpAt) return finish('gave-up', `the entry did not fill as a limit within ${Math.round((work.giveUpAt - work.since) / 1000)} s${partly}`);
  if (against.gt(ctx.limits.entryChaseMax)) {
    return finish('gave-up', `the book at ${price} is ${against.mul(100).toFixed(2)}% past the engine's ${plain(anchor)}; an entry is not chased past ${ctx.limits.entryChaseMax.mul(100).toString()}%${partly}`);
  }
  if (long ? d(price).lte(d(want.stop)) : d(price).gte(d(want.stop))) return finish('gave-up', `the price ${price} is past the stop ${want.stop}${partly}`);
  // The risk it was sized for (`sizing.ts`, at the engine's price): a worse price than the engine's buys
  // fewer contracts (2026-12-11, the owner: "as long as the trades ... only risk 1R"). A better one never
  // buys more than the size it was given.
  let size = missing;
  let capped = '';
  const limit = 'the risk it was sized for';
  if (work.capRisk && work.anchor) {
    const stop = d(want.stop);
    const budget = d(work.size).mul(d(work.anchor).minus(stop).abs());
    const used = held ? heldSize.mul(d(held.entryPrice ?? price).minus(stop).abs()) : ZERO;
    const perContract = d(price).minus(stop).abs();
    const fits = floorTo(Dec.max(ZERO, budget.minus(used)).div(perContract), spec.lotSize);
    if (fits.lt(missing)) {
      size = fits;
      capped = `; ${plain(fits)} of the ${plain(missing)} contracts, as more at ${price} would risk past ${limit}`;
    }
    if (size.lt(spec.minSize)) {
      if (held) return finish('done', `filled: ${plain(heldSize)} contracts held; more at ${price} would risk past ${limit}`);
      await cancelCurrent();
      if (current) await save({ ...work, clientOrderId: null }, { entryId: null });
      return { state: 'working', detail: `waiting: even the smallest entry at ${price} would risk past ${limit}` };
    }
  }
  if (current && current.price && d(current.price).eq(d(price)) && open(current).eq(size)) {
    return { state: 'working', detail: `entering with a post-only limit at ${price}${capped}` };
  }
  await cancelCurrent();
  const id = nextId();
  await save({ ...work, clientOrderId: id, n: work.n + 1 }, { entryId: id });
  const placed = await place(
    { instId, side, type: 'post_only', price, size: plain(size), reduceOnly: false, clientOrderId: id, stop: want.stop },
    `an entry joining the book: ${side} ${plain(size)} contracts at ${price}, stop ${want.stop} attached${capped}`
  );
  return { state: 'working', detail: placed ? `entering with a post-only limit at ${price}, moved to the book each pass for up to ${Math.round(((work.giveUpAt ?? now) - work.since) / 1000)} s${capped}` : 'the exchange refused the limit; tried again next pass' };
}

/**
 * Closes a position this service has no record of and no stop for (the hard rule outranks
 * everything): every exit order on the coin goes, then one reduce-only limit for all of it crosses
 * the spread. If the price runs past the limit, the next pass places it again at the new price.
 */
export async function closeNow(client: Exchange, spec: Spec, instId: string, signedContracts: string, cap: Dec, clientOrderId: string, orders: Orders): Promise<void> {
  for (const order of (await client.openOrders(instId)).filter(row => row.reduceOnly)) await client.cancelOrder(instId, order.orderId);
  const side = d(signedContracts).gt(0) ? 'sell' : 'buy';
  const price = priceAtMarket(spec, side, await client.ticker(instId), 'cross', cap);
  const size = plain(d(signedContracts).abs());
  try {
    const placed = await client.placeOrder({ instId, side, type: 'limit', price, size, reduceOnly: true, clientOrderId });
    orders.push({ clientOrderId, orderId: placed.orderId, what: `closed with a limit crossing the spread: ${side} ${size} contracts at ${price}` });
  } catch (error) {
    if (!(error instanceof DuplicateClientId)) throw error;
  }
}
