/**
 * THE HARD RULE: no order that can open or add to a position is ever sent to an exchange without a
 * stop-loss attached to it.
 *
 * THE SECOND RULE (the owner's, 2026-12-09): every order is a limit order, even one at the market
 * price. The one exception is what a stop-loss does when it triggers: it runs at the market, because
 * a stop that rests as a limit can be jumped and leave the position open with no stop at all.
 *
 * Where an exchange protects an order with its attached stop only once all of it has filled (MEXC,
 * `Exchange.fillOrKillEntries`), an order that can open a position must be fill-or-kill: it fills
 * whole at once or not at all, so no part of it is ever held without its stop. Any other entry is
 * refused there, and fill-or-kill is refused on every other exchange.
 *
 * Enforced at four places, so no code path and no exchange client can skip them:
 * 1. `guarded()` wraps every client the service uses (`registry.ts` hands out nothing else): it checks
 *    each order before the client sees it;
 * 2. each client checks the typed order again (`assertProtected`) before anything is signed;
 * 3. each client checks the exact body it is about to send (BloFin: `assertBodyProtected` in
 *    `exchanges/blofin/client.ts`), and may call no endpoint that opens a position another way;
 * 4. the reconciler (`reconcile.ts`) gives any position found without a live stop its stop within one
 *    pass, or closes it with a limit across the spread when no stop is known.
 *
 * A stop can be moved but never removed: `moveEntryStop` refuses anything but a price, and an old
 * stop is cancelled only after its replacement is live.
 */

import { type Dec, d } from '../decimal';
import type { Exchange, NewOrder } from './types';

export class UnprotectedOrderError extends Error {
  constructor(message: string) {
    super(`refused before sending: ${message}`);
    this.name = 'UnprotectedOrderError';
  }
}

/** The furthest a stop may be from the price: a stop further away is a misread, not a trade. */
export const MAX_STOP_DISTANCE = d('0.5');

export interface GuardedOrder {
  side: 'buy' | 'sell';
  type: string;
  reduceOnly: boolean;
  price?: string | null;
  stop?: string | null;
}

/** A positive plain decimal, or null. */
export const positive = (value: string | null | undefined): Dec | null => {
  if (!value || !/^\d+(\.\d+)?$/.test(value)) return null;
  const parsed = d(value);
  return parsed.gt(0) ? parsed : null;
};

/** The order types that may be sent: limits only. */
const LIMIT_TYPES = new Set(['limit', 'post_only']);

/**
 * On an exchange whose attached stop-loss protects an order only once all of it has filled
 * (`Exchange.fillOrKillEntries`), a fill-or-kill limit is the one order that may open a position: it
 * fills whole at once or not at all, so no part of it is ever held without its stop.
 */
export interface GuardOptions {
  fillOrKill?: boolean;
}

/** Throws unless the order is a limit order with a price (fill-or-kill too, where the exchange takes it). */
export function assertLimit(order: { type: string; price?: string | null }, options: GuardOptions = {}): void {
  if (!LIMIT_TYPES.has(order.type) && !(options.fillOrKill && order.type === 'fok')) throw new UnprotectedOrderError(`every order is a limit order: a ${order.type} order is never sent`);
  if (!positive(order.price)) throw new UnprotectedOrderError('a limit order needs its price');
}

/**
 * Throws unless the order is a limit, and only reduces or carries a stop on the right side of its
 * price; with `fillOrKill`, unless an order that can open a position is fill-or-kill.
 */
export function assertProtected(order: GuardedOrder, options: GuardOptions = {}): void {
  assertLimit(order, options);
  if (order.type === 'fok' && order.reduceOnly === true) throw new UnprotectedOrderError('fill-or-kill is for entries only: a close is a limit or a post-only limit');
  if (order.reduceOnly === true) return;
  if (options.fillOrKill && order.type !== 'fok') {
    throw new UnprotectedOrderError(`on this exchange an entry's stop-loss protects it only once the whole order has filled, so an order that can open a position is fill-or-kill: a ${order.type} entry could fill in part and hold that part with no stop`);
  }
  const stop = positive(order.stop);
  if (!stop) throw new UnprotectedOrderError('an order that can open a position must carry a stop-loss');
  const reference = positive(order.price)!;
  const long = order.side === 'buy';
  if (long ? !stop.lt(reference) : !stop.gt(reference)) {
    throw new UnprotectedOrderError(`the stop ${stop.toString()} is not ${long ? 'below' : 'above'} the price ${reference.toString()} of a ${long ? 'long' : 'short'}`);
  }
  if (stop.minus(reference).abs().div(reference).gt(MAX_STOP_DISTANCE)) {
    throw new UnprotectedOrderError(`the stop ${stop.toString()} is more than ${MAX_STOP_DISTANCE.mul(100).toString()}% from the price ${reference.toString()}`);
  }
}

/** Throws unless a stop is a price: a stop is moved, never removed. */
export function assertStopKept(stop: string): void {
  if (!positive(stop)) throw new UnprotectedOrderError('a stop is moved, never removed');
}

/**
 * Every client the service uses, wrapped: an order that breaks a rule is refused here, before the
 * exchange's own client is called at all.
 */
export function guarded(inner: Exchange): Exchange {
  return {
    get exchange() { return inner.exchange; },
    get venue() { return inner.venue; },
    get keyRejected() { return inner.keyRejected; },
    get requests() { return inner.requests; },
    get fillOrKillEntries() { return inner.fillOrKillEntries === true; },
    instruments: () => inner.instruments(),
    ticker: instId => inner.ticker(instId),
    keyInfo: () => inner.keyInfo(),
    balance: () => inner.balance(),
    modes: () => inner.modes(),
    setModes: () => inner.setModes(),
    setLeverage: (instId, leverage) => inner.setLeverage(instId, leverage),
    positions: instId => inner.positions(instId),
    openOrders: instId => inner.openOrders(instId),
    findOrder: (instId, clientOrderId) => inner.findOrder(instId, clientOrderId),
    stops: instId => inner.stops(instId),
    fills: since => inner.fills(since),
    placeOrder: async (order: NewOrder) => {
      assertProtected({ side: order.side, type: order.type, reduceOnly: order.reduceOnly, price: order.price, stop: order.stop }, { fillOrKill: inner.fillOrKillEntries === true });
      return inner.placeOrder(order);
    },
    placeStop: async args => {
      assertStopKept(args.trigger);
      return inner.placeStop(args);
    },
    moveEntryStop: async args => {
      assertStopKept(args.stop);
      return inner.moveEntryStop(args);
    },
    cancelOrder: (instId, orderId) => inner.cancelOrder(instId, orderId),
    cancelStop: (instId, stopId) => inner.cancelStop(instId, stopId),
  };
}
