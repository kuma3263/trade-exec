/**
 * The orders behind each change `converge.ts` decides on. Each reads the exchange's state for the coin
 * first and does only what is still needed, so a step taken twice does no harm.
 *
 * Every order is a limit (the owner's rule): what a market order would have done is a limit that
 * is worked at the market price (`working.ts`). Only a stop-loss runs at the market, when it
 * triggers.
 *
 * - `placeEntry` LIMIT: an entry at his price (post-only ones kept off the other side of the book).
 *   OPEN: an entry at the market, as a post-only limit at the book, moved with it for up to a
 *   minute. Both sized to the sub-account (the paper size × its equity ÷ the paper book's), with the
 *   stop attached to the order itself, so the exchange protects the fill the moment it happens.
 * - `moveStop`: the new stop is placed first; the old one is cancelled only once the new is live.
 *   On a resting entry, the stop attached to it is moved. Past the price already: closed, crossing
 *   the spread with a limit.
 * - `setTakeProfit`: one reduce-only limit at the take-profit (post-only unless the price is
 *   already through it).
 * - `startExit`: part or all of the position closed with a reduce-only limit that joins the book
 *   and crosses the spread after `closeJoinSeconds`, or at once for a stop or a liquidation.
 */

import type { Account, ExecContext } from './account';
import type { Direction } from './contract';
import { d, Dec, plain, ZERO } from './decimal';
import { DuplicateClientId, isRefusal } from './exchange/errors';
import { coinOf, contractsFor, priceOn } from './exchange/instruments';
import type { Exchange } from './exchange/types';
import type { DesiredRow } from './store';
import { sleep as realSleep } from './util';
import { advance, derivedId, priceAtMarket, type Orders, type Step } from './working';

/**
 * How a post-only entry is checked once placed: up to this many looks at the order itself, this far
 * apart. BloFin's list of open orders lags its order book by about a second (seen on demo on
 * 2026-12-11), so an order not listed yet is not taken for a cancelled one.
 */
export const POST_ONLY_LOOKS = 5;
export const POST_ONLY_LOOK_MS = 500;

export { derivedId, type Orders } from './working';

const openSide = (direction: Direction) => (direction === 'LONG' ? 'buy' : 'sell');
const longOf = (signedContracts: string) => Number(signedContracts) > 0;

export interface EntryArgs {
  instId: string;
  direction: Direction;
  /** LIMIT: rests at `price`. OPEN: at the market, worked at the book. */
  kind: 'LIMIT' | 'OPEN';
  /** The clientOrderId (OPEN: of its first order), the same every time for one engine key. */
  id: string;
  price?: string;
  postOnly: boolean;
  /** Paper coins to enter. */
  size: string;
  leverage: number;
  stop: string;
  /** The paper book's equity: the sub-account enters `size × its equity ÷ bookEquity`. */
  bookEquity: string;
  /** OPEN: the engine's price, which the entry is not chased far from. */
  anchor?: string;
  /** What the coin's row says once it is placed: the paper position or entry it follows. */
  positionKey: string | null;
  entryKey: string | null;
  /** The paper size the contracts stand for (`DesiredRow.refSize`), and the paper's `entered`. */
  refSize: string;
  entered: string;
  tp: string | null;
}

export interface EntryOutcome {
  /** `crossed`: a post-only limit the exchange cancelled on arrival because it would have crossed the book. */
  state: 'placed' | 'working' | 'refused' | 'crossed';
  detail: string;
  orders: Orders;
}

/** Places an entry. A refusal (too small, past its stop, the exchange said no) is an outcome; a failure that may have reached the exchange throws. */
export async function placeEntry(account: Account, ctx: ExecContext, args: EntryArgs): Promise<EntryOutcome> {
  const orders: Orders = [];
  const refused = (detail: string): EntryOutcome => ({ state: 'refused', detail, orders });
  const { client } = account;
  const { instId, direction } = args;
  const long = direction === 'LONG';
  const side = openSide(direction);
  const what = args.kind === 'LIMIT' ? 'limit entry' : 'entry at the market';

  // Everything the checks need, read at once: one round trip instead of five.
  const [positions, pending, spec, { equity }, ticker] = await Promise.all([
    client.positions(instId), client.openOrders(instId), account.instruments.get(instId), client.balance(), client.ticker(instId),
  ]);
  // A copy never adds to a position (the owner's rule, 2026-12-11): an entry opens one, or nothing.
  if (positions[0]) return refused('the sub-account already holds a position on this coin');
  if (pending.some(order => !order.reduceOnly)) return refused('an entry already rests on this coin');
  if (args.leverage > spec.maxLeverage) return refused(`the exchange allows at most ${spec.maxLeverage}x on ${instId}`);
  const bookEquity = d(args.bookEquity);
  if (!bookEquity.gt(0)) return refused('the paper book has no equity to scale from');
  const scale = d(equity).div(bookEquity);
  const coin = d(args.size).mul(scale);
  const contracts = contractsFor(spec, coin);
  const coinName = instId.replace(/-USDT$/, '');
  if (contracts.isZero()) {
    return refused(`too small for the exchange: ${plain(coin.toDecimalPlaces(8))} ${coinName} (the paper's ${args.size} × ${scale.toFixed(4)}) is under the minimum of ${plain(coinOf(spec, spec.minSize))}`);
  }
  const last = d(ticker.last);
  const stop = priceOn(spec, d(args.stop));
  if (long ? last.lte(stop) : last.gte(stop)) return refused(`the price ${ticker.last} is already past the stop ${stop}`);

  let orderType: 'limit' | 'post_only';
  let price: string;
  if (args.kind === 'LIMIT') {
    let want = d(args.price!);
    if (args.postOnly) {
      // Never across the book: the exchange cancels a post-only order that would take liquidity.
      const best = d((long ? ticker.bid : ticker.ask) ?? ticker.last);
      if (long ? want.gt(best) : want.lt(best)) want = best;
      orderType = 'post_only';
    } else orderType = 'limit';
    price = priceOn(spec, want, long ? 'down' : 'up');
  } else {
    orderType = 'post_only';
    price = priceAtMarket(spec, side, ticker, 'join', ctx.limits.crossCap);
  }
  if (long ? d(price).lte(stop) : d(price).gte(stop)) return refused(`the entry ${price} is not ${long ? 'above' : 'below'} the stop ${stop}`);
  const margin = coinOf(spec, contracts).mul(d(price)).div(args.leverage);
  if (margin.gt(d(equity).mul(ctx.limits.maxMarginShare))) {
    return refused(`its margin, ${margin.toFixed(2)} USDT, is over ${ctx.limits.maxMarginShare.mul(100).toString()}% of the sub-account's ${d(equity).toFixed(2)} USDT`);
  }
  if (account.leverage.get(instId) !== args.leverage) {
    await client.setLeverage(instId, args.leverage);
    account.leverage.set(instId, args.leverage);
  }
  const sizeText = `${plain(contracts)} contracts (${plain(coinOf(spec, contracts))} ${coinName}, the paper's ${args.size} × ${scale.toFixed(4)})`;

  // What the sub-account should hold, saved before the order goes, so the reconciler knows the stop of any fill.
  const now = ctx.now();
  const row: DesiredRow = {
    instId, direction, stop, tp: args.tp, positionKey: args.positionKey, entryKey: args.entryKey, entryId: null,
    full: plain(contracts), refSize: args.refSize, entered: args.entered, work: null, updatedAt: now,
  };

  if (args.kind === 'OPEN') {
    // At the market, as a limit: worked at the book until it fills (`working.ts`).
    await ctx.store.setDesired(account.trader, {
      ...row,
      work: { kind: 'ENTRY', clientOrderId: null, seed: args.id, n: 0, size: plain(contracts), since: now, crossAt: null, giveUpAt: now + ctx.limits.entryChaseMs, anchor: args.anchor ?? null, capRisk: true, why: what },
    });
    const step = await advance(account, client, ctx, instId, orders);
    if (step.state === 'gave-up') return refused(step.detail);
    return { state: 'working', detail: `${what}: ${side} ${sizeText}, stop ${stop}; ${step.detail}`, orders };
  }

  await ctx.store.setDesired(account.trader, { ...row, entryId: args.id });
  let orderId: string;
  try {
    ({ orderId } = await client.placeOrder({ instId, side, type: orderType, size: plain(contracts), price, reduceOnly: false, clientOrderId: args.id, stop }));
  } catch (error) {
    if (error instanceof DuplicateClientId) {
      const found = await client.findOrder(instId, args.id);
      orders.push({ clientOrderId: args.id, orderId: found?.orderId ?? null, what: `${what}, already on the exchange` });
      return { state: 'placed', detail: `${what} already placed on an earlier try`, orders };
    }
    if (isRefusal(error)) {
      await ctx.store.clearDesired(account.trader, instId);
      return refused(`the exchange refused it: ${error.message}`);
    }
    throw error;
  }
  orders.push({ clientOrderId: args.id, orderId, what: `${what}: ${side} ${sizeText} at ${price}, stop ${stop} attached` });

  if (orderType === 'post_only' && (await crossedOnArrival(client, instId, args.id, ctx))) {
    await ctx.store.clearDesired(account.trader, instId);
    return { state: 'crossed', detail: `the exchange cancelled the post-only entry at ${price}: the book moved through it before it arrived`, orders };
  }
  return { state: 'placed', detail: `${what} placed: ${side} ${sizeText} at ${price}, stop ${stop}`, orders };
}

/**
 * Whether the exchange cancelled a post-only order on arrival (it would have crossed the book).
 * Only a definite answer counts: the order itself, found cancelled with nothing filled. An order
 * resting, filling or filled is not, and nor is one the exchange does not list yet after a few
 * looks: the reconciler finds it on its next pass. Before 2026-12-11 this read only the list of open
 * orders, at once, and took an order resting on BloFin demo (listed a second later) for a crossed
 * one; the reconciler then cancelled it as an entry nobody asked for.
 */
async function crossedOnArrival(client: Exchange, instId: string, clientOrderId: string, ctx: ExecContext): Promise<boolean> {
  const wait = ctx.sleep ?? realSleep;
  for (let look = 0; look < POST_ONLY_LOOKS; look++) {
    if (look) await wait(POST_ONLY_LOOK_MS);
    const order = await client.findOrder(instId, clientOrderId);
    if (!order) continue;
    return order.state === 'canceled' && d(order.filled).isZero();
  }
  return false;
}

/**
 * Makes the position's stop `stop`: kept if it is there, else placed, and only then are the other
 * stops cancelled. Returns `past` without placing anything when the price is already past it: the
 * caller closes the position (`startExit`, crossing the spread).
 */
export async function ensureStop(client: Exchange, instId: string, stop: string, clientOrderId: string, orders: Orders): Promise<'kept' | 'placed' | 'past' | 'no-position'> {
  const [positions, pending] = await Promise.all([client.positions(instId), client.stops(instId)]);
  const held = positions[0];
  if (!held) return 'no-position';
  const long = longOf(held.contracts);
  const want = d(stop);
  const stops = pending.filter(row => row.trigger !== null);
  const same = stops.filter(row => d(row.trigger!).eq(want));
  let outcome: 'kept' | 'placed' = 'kept';
  if (!same.length) {
    const last = d((await client.ticker(instId)).last);
    if (long ? last.lte(want) : last.gte(want)) return 'past';
    try {
      const placed = await client.placeStop({ instId, side: long ? 'sell' : 'buy', trigger: stop, clientOrderId });
      orders.push({ clientOrderId, orderId: placed.stopId, what: `stop at ${stop}` });
    } catch (error) {
      if (!(error instanceof DuplicateClientId)) throw error;
    }
    outcome = 'placed';
  }
  // Only now, with the new stop live, do the others go. Stops at the same price stay: an entry
  // filled in pieces has one attached to each piece.
  for (const old of stops.filter(row => !d(row.trigger!).eq(want))) {
    await client.cancelStop(instId, old.stopId);
    orders.push({ clientOrderId: old.clientOrderId, orderId: old.stopId, what: `cancelled the stop at ${old.trigger}` });
  }
  return outcome;
}

/**
 * One reduce-only limit at `tp` (none when null) for `size` contracts (the whole position when
 * absent); any other exit order goes first, except the working close `exclude`.
 */
export async function ensureTp(account: Account, client: Exchange, instId: string, tp: string | null, seed: string, orders: Orders, options: { size?: Dec; exclude?: string | null } = {}): Promise<'kept' | 'placed' | 'removed' | 'no-position'> {
  const held = (await client.positions(instId))[0];
  if (!held) return 'no-position';
  const long = longOf(held.contracts);
  const size = options.size ?? d(held.contracts).abs();
  const spec = await account.instruments.get(instId);
  const price = tp && size.gt(0) ? priceOn(spec, d(tp)) : null;
  const exits = (await client.openOrders(instId)).filter(order => order.reduceOnly && order.clientOrderId !== (options.exclude ?? undefined));
  const keep = price ? exits.find(order => order.price && d(order.price).eq(d(price)) && d(order.size).minus(d(order.filled)).eq(size)) : undefined;
  for (const order of exits) {
    if (order === keep) continue;
    await client.cancelOrder(instId, order.orderId);
    orders.push({ clientOrderId: order.clientOrderId, orderId: order.orderId, what: `cancelled the take-profit at ${order.price}` });
  }
  if (!price) return exits.length ? 'removed' : 'kept';
  if (keep) return 'kept';
  const last = d((await client.ticker(instId)).last);
  const through = long ? last.gte(d(price)) : last.lte(d(price));
  const id = derivedId(seed, 'tp', price, plain(size));
  try {
    const placed = await client.placeOrder({ instId, side: long ? 'sell' : 'buy', type: through ? 'limit' : 'post_only', price, size: plain(size), reduceOnly: true, clientOrderId: id });
    orders.push({ clientOrderId: id, orderId: placed.orderId, what: `take-profit: ${long ? 'sell' : 'buy'} ${plain(size)} contracts at ${price}${through ? ' (the price is already through it)' : ''}` });
  } catch (error) {
    if (!(error instanceof DuplicateClientId)) throw error;
  }
  return 'placed';
}

/**
 * Starts (or hurries) closing the coin's position down to `keep` contracts with a worked limit,
 * then takes its first step. The take-profit is cut to what is kept first, so the two reduce-only
 * orders together never exceed the position. Null when there is no record of the coin.
 */
export async function startExit(account: Account, client: Exchange, ctx: ExecContext, instId: string, args: { keep: Dec; crossNow: boolean; seed: string; why: string }, orders: Orders): Promise<Step | null> {
  const want = (await ctx.store.desired(account.trader)).get(instId);
  if (!want) return null;
  const now = ctx.now();
  const crossAt = args.crossNow ? now : now + ctx.limits.closeJoinMs;
  const was = want.work?.kind === 'EXIT' ? want.work : null;
  const keep = was ? Dec.min(d(was.size), args.keep) : args.keep;
  // Joining a close already worked: its next order carries this step's id.
  const work = was
    ? { ...was, ...(was.seed === args.seed ? {} : { seed: args.seed, n: 0 }), size: plain(keep), crossAt: Math.min(was.crossAt ?? crossAt, crossAt), why: args.why }
    : { kind: 'EXIT' as const, clientOrderId: null, seed: args.seed, n: 0, size: plain(keep), since: now, crossAt, giveUpAt: null, anchor: null, why: args.why };
  // An exit ends an entry still being worked: what filled is the position. A whole close also
  // takes any other entry on the coin with it.
  if (want.work?.kind === 'ENTRY' || keep.isZero()) {
    for (const order of (await client.openOrders(instId)).filter(row => !row.reduceOnly)) {
      if ((await client.cancelOrder(instId, order.orderId)) === 'cancelled') orders.push({ clientOrderId: order.clientOrderId, orderId: order.orderId, what: 'cancelled the entry on the coin' });
    }
  }
  await ctx.store.setDesired(account.trader, {
    ...want, tp: keep.isZero() ? null : want.tp, entryId: keep.isZero() || want.work?.kind === 'ENTRY' ? null : want.entryId, work, updatedAt: now,
  });
  await ensureTp(account, client, instId, keep.isZero() ? null : want.tp, args.seed, orders, { size: keep, exclude: work.clientOrderId });
  return advance(account, client, ctx, instId, orders);
}

/** The coin's stop moved: on the position (placed first, then the old one goes), or on the resting entry. */
export async function moveStop(account: Account, ctx: ExecContext, instId: string, stopWanted: string, seed: string, orders: Orders): Promise<string> {
  const { client } = account;
  const want = (await ctx.store.desired(account.trader)).get(instId);
  if (!want) return 'nothing on this coin';
  const spec = await account.instruments.get(instId);
  const stop = priceOn(spec, d(stopWanted));
  await ctx.store.setDesired(account.trader, { ...want, stop, updatedAt: ctx.now() });
  const outcome = await ensureStop(client, instId, stop, derivedId(seed, 'stop', stop, String(ctx.now())), orders);
  if (outcome === 'kept') return `the stop was already at ${stop}`;
  if (outcome === 'placed') return `stop at ${stop}`;
  if (outcome === 'past') {
    const step = await startExit(account, client, ctx, instId, { keep: ZERO, crossNow: true, seed: derivedId(seed, 'past', stop), why: `the price was past the new stop ${stop}` }, orders);
    return `the price was already past the new stop ${stop}: closing, ${step?.detail ?? 'nothing held'}`;
  }
  const resting = (await client.openOrders(instId)).find(order => !order.reduceOnly);
  if (!resting) return `no position or resting entry on the exchange; the stop ${stop} is kept for when one appears`;
  if (resting.stop && d(resting.stop).eq(d(stop))) return `the resting entry already carries the stop ${stop}`;
  const long = want.direction === 'LONG';
  if (resting.price && (long ? d(stop).gte(d(resting.price)) : d(stop).lte(d(resting.price)))) {
    return `the stop ${stop} is not ${long ? 'below' : 'above'} the resting entry at ${resting.price}; its stop stays at ${resting.stop}`;
  }
  await client.moveEntryStop({ instId, orderId: resting.orderId, stop, requestId: derivedId(seed, 'amend', stop, String(ctx.now())) });
  orders.push({ clientOrderId: resting.clientOrderId, orderId: resting.orderId, what: `moved the resting entry's stop to ${stop}` });
  return `moved the resting entry's stop to ${stop}`;
}

/** The coin's take-profit, new, moved or removed. While a close is worked it covers only what that close keeps. */
export async function setTakeProfit(account: Account, ctx: ExecContext, instId: string, tp: string | null, seed: string, orders: Orders): Promise<string> {
  const want = (await ctx.store.desired(account.trader)).get(instId);
  if (!want) return 'nothing on this coin';
  await ctx.store.setDesired(account.trader, { ...want, tp, updatedAt: ctx.now() });
  const exit = want.work?.kind === 'EXIT' ? want.work : null;
  const outcome = await ensureTp(account, account.client, instId, tp, derivedId(seed, String(ctx.now())), orders, exit ? { size: d(exit.size), exclude: exit.clientOrderId } : {});
  if (outcome === 'no-position') return 'no position on the exchange yet; the take-profit is kept for when the entry fills';
  if (outcome === 'removed') return 'take-profit removed';
  return outcome === 'kept' ? `the take-profit was already at ${tp}` : `take-profit at ${tp}`;
}
