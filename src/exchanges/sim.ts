/**
 * The simulated exchange every fake but BloFin's sits on: one sub-account's one-way isolated
 * positions, limit and post-only orders with an attached stop-loss, stop-losses on positions,
 * reduce-only, fills, fees and the balance, in exact decimals. Each exchange's fake
 * (`src/exchanges/<name>/fake.ts`) is a thin layer that speaks that exchange's REST API (paths,
 * field names, envelopes, error codes) and calls this.
 *
 * Prices move only when told (`setPrice`), which fills resting limits and runs stops. A fake is
 * what we understand of the exchange from its documentation: the client is proved against the
 * exchange itself with the conformance check on its demo (AGENTS.md, "Adding an exchange").
 *
 * The exchanges differ in a few ways, set per fake (`SimRules`):
 * - what an entry's attached stop becomes when it fills: one stop on the whole position
 *   (`position`), a stop sized to what filled, growing with each fill (`sized`), or a stop of the
 *   order's size only once all of it has filled, none for a part (`whole-fill`, MEXC);
 * - a post-only order that would take: cancelled after it is accepted, or refused;
 * - a client id used before: refused forever, or only while its order is open.
 */

import { type Dec, ZERO, d } from '../decimal';

export interface SimSpec {
  contractValue: Dec;
  lotSize: Dec;
  minSize: Dec;
  tickSize: Dec;
  maxLeverage: number;
}

export type SimSide = 'buy' | 'sell';
export type SimOrderState = 'open' | 'partially_filled' | 'filled' | 'canceled';

export interface SimOrder {
  id: string;
  clientId: string | null;
  instId: string;
  side: SimSide;
  /** `fok`: fill-or-kill, filled whole at once or cancelled with nothing filled. */
  type: 'limit' | 'post_only' | 'fok' | 'market';
  price: Dec | null;
  size: Dec;
  filled: Dec;
  /** The average fill price, when anything filled. */
  average: Dec | null;
  reduceOnly: boolean;
  /** The stop-loss attached to the entry, or null. */
  sl: Dec | null;
  /** The id given to the stop the entry leaves when it fills, when the exchange takes one (OKX's attachAlgoClOrdId). */
  slClientId: string | null;
  state: SimOrderState;
  createdAt: number;
  updatedAt: number;
}

export interface SimStop {
  id: string;
  clientId: string | null;
  instId: string;
  /** The side that closes: sell for a long. */
  side: SimSide;
  trigger: Dec;
  /** Contracts it closes; null for the whole position. */
  size: Dec | null;
  /** The entry it came from, when it was attached to one. */
  parentId: string | null;
  state: 'open' | 'triggered' | 'canceled';
  createdAt: number;
  updatedAt: number;
}

export interface SimHeld {
  /** Signed: + long, − short. */
  contracts: Dec;
  entry: Dec;
  leverage: number;
  margin: Dec;
}

export interface SimFill {
  tradeId: string;
  orderId: string;
  clientId: string | null;
  instId: string;
  side: SimSide;
  price: Dec;
  size: Dec;
  fee: Dec;
  maker: boolean;
  at: number;
}

export type SimRefusal =
  | 'unknown-instrument'
  | 'duplicate-client-id'
  | 'bad-size'
  | 'bad-price'
  | 'reduce-only'
  | 'would-flip'
  | 'margin'
  | 'post-only-would-take'
  | 'no-position'
  | 'stop-past'
  | 'stop-wrong-side'
  | 'not-found'
  | 'leverage'
  | 'busy-account';

/** The simulated exchange said no; each fake turns `why` into its exchange's own code and words. */
export class SimRefused extends Error {
  constructor(readonly why: SimRefusal, message: string) {
    super(message);
    this.name = 'SimRefused';
  }
}

export interface SimRules {
  attachedStop: 'position' | 'sized' | 'whole-fill';
  postOnlyCross: 'cancel' | 'refuse';
  clientIds: 'forever' | 'open';
  /** First ids; each fake's ids look like its exchange's. */
  idStart?: number;
}

export interface NewSimOrder {
  instId: string;
  side: SimSide;
  type: 'limit' | 'post_only' | 'fok' | 'market';
  price: Dec | null;
  size: Dec;
  reduceOnly: boolean;
  clientId: string | null;
  sl: Dec | null;
  slClientId?: string | null;
}

/** A failure a fake hands back for the next call to one path, instead of its answer. */
export type SimFailure =
  | { kind: 'timeout' }
  | { kind: 'status'; status: number }
  | { kind: 'code'; code: string; msg: string }
  | { kind: 'lose-answer' };

/** Failures queued per path, for the tests. */
export class FailureQueue {
  private items: { path: string; failure: SimFailure }[] = [];
  push(path: string, failure: SimFailure): void {
    this.items.push({ path, failure });
  }
  take(path: string): SimFailure | null {
    const index = this.items.findIndex(item => item.path === path);
    return index >= 0 ? this.items.splice(index, 1)[0].failure : null;
  }
}

const live = (order: SimOrder) => order.state === 'open' || order.state === 'partially_filled';

export class SimExchange {
  taker = d('0.0006');
  maker = d('0.0002');
  wallet = d(1000);
  oneWay = true;
  isolated = true;
  prices = new Map<string, Dec>();
  specs = new Map<string, SimSpec>();
  leverage = new Map<string, number>();
  held = new Map<string, SimHeld>();
  orders: SimOrder[] = [];
  stopRows: SimStop[] = [];
  fillRows: SimFill[] = [];
  /** Loaded on demand for an instrument with no price yet. */
  quote: ((instId: string) => Promise<string>) | null = null;
  private seq: number;
  private usedIds = new Set<string>();

  constructor(
    readonly rules: SimRules,
    readonly now: () => number = Date.now
  ) {
    this.seq = rules.idStart ?? 1000;
    this.list('BTC-USDT', { contractValue: '0.001', lotSize: '1', minSize: '1', tickSize: '0.1', maxLeverage: 100 });
    this.list('ETH-USDT', { contractValue: '0.01', lotSize: '1', minSize: '1', tickSize: '0.01', maxLeverage: 100 });
    this.list('SOL-USDT', { contractValue: '1', lotSize: '1', minSize: '1', tickSize: '0.001', maxLeverage: 50 });
  }

  /** A new id, unique in this fake. */
  nextId(): string {
    return String(this.seq++);
  }

  list(instId: string, spec: { contractValue: string; lotSize: string; minSize: string; tickSize: string; maxLeverage: number }): void {
    this.specs.set(instId, { contractValue: d(spec.contractValue), lotSize: d(spec.lotSize), minSize: d(spec.minSize), tickSize: d(spec.tickSize), maxLeverage: spec.maxLeverage });
  }

  spec(instId: string): SimSpec {
    const spec = this.specs.get(instId);
    if (!spec) throw new SimRefused('unknown-instrument', `no instrument ${instId}`);
    return spec;
  }

  async priceOf(instId: string): Promise<Dec> {
    const known = this.prices.get(instId);
    if (known) return known;
    if (!this.quote) throw new Error(`no simulated price for ${instId}`);
    const loaded = d(await this.quote(instId));
    this.prices.set(instId, loaded);
    return loaded;
  }

  /** The book one tick either side of the last price. */
  book(instId: string): { last: Dec; bid: Dec; ask: Dec } | null {
    const last = this.prices.get(instId);
    const spec = this.specs.get(instId);
    if (!last || !spec) return null;
    return { last, bid: last.minus(spec.tickSize), ask: last.plus(spec.tickSize) };
  }

  /** Positions with no live stop: the hard rule says this list is always empty after a pass. */
  unprotected(): string[] {
    return [...this.held.keys()].filter(instId => !this.stopRows.some(row => row.instId === instId && row.state === 'open'));
  }

  liveOrders(instId?: string): SimOrder[] {
    return this.orders.filter(order => live(order) && (!instId || order.instId === instId));
  }

  doneOrders(instId?: string): SimOrder[] {
    return this.orders.filter(order => !live(order) && (!instId || order.instId === instId)).reverse();
  }

  liveStops(instId?: string): SimStop[] {
    return this.stopRows.filter(row => row.state === 'open' && (!instId || row.instId === instId));
  }

  findOrder(id: string): SimOrder | undefined {
    return this.orders.find(order => order.id === id);
  }

  findByClientId(clientId: string): SimOrder | undefined {
    return [...this.orders].reverse().find(order => order.clientId === clientId);
  }

  private claimId(clientId: string | null): void {
    if (!clientId) return;
    const taken = this.rules.clientIds === 'forever'
      ? this.usedIds.has(clientId)
      : this.orders.some(order => order.clientId === clientId && live(order)) || this.stopRows.some(row => row.clientId === clientId && row.state === 'open');
    if (taken) throw new SimRefused('duplicate-client-id', `client id ${clientId} was used before`);
    this.usedIds.add(clientId);
  }

  setLeverage(instId: string, leverage: number): void {
    const spec = this.spec(instId);
    if (!(leverage >= 1 && leverage <= spec.maxLeverage)) throw new SimRefused('leverage', `leverage ${leverage} is out of range`);
    this.leverage.set(instId, leverage);
  }

  /** Position and margin modes change only while nothing is held or resting. */
  setModes(next: { oneWay?: boolean; isolated?: boolean }): void {
    if (this.held.size || this.liveOrders().length) throw new SimRefused('busy-account', 'positions or orders are open');
    if (next.oneWay !== undefined) this.oneWay = next.oneWay;
    if (next.isolated !== undefined) this.isolated = next.isolated;
  }

  async placeOrder(input: NewSimOrder): Promise<SimOrder> {
    const spec = this.spec(input.instId);
    if (input.type !== 'market' && (!input.price || input.price.lte(0))) throw new SimRefused('bad-price', 'a limit order needs a price');
    if (input.price && !input.price.div(spec.tickSize).isInteger()) throw new SimRefused('bad-price', 'the price is not on the tick');
    if (input.size.lt(spec.minSize) || !input.size.div(spec.lotSize).isInteger()) throw new SimRefused('bad-size', 'the size is not a whole number of lots, or under the minimum');
    const held = this.held.get(input.instId);
    const closing = held !== undefined && (held.contracts.gt(0) ? input.side === 'sell' : input.side === 'buy');
    if (input.reduceOnly && !closing) throw new SimRefused('reduce-only', 'a reduce-only order would open a position');
    if (!input.reduceOnly && held && closing) throw new SimRefused('would-flip', 'this simulation does not flip a position');
    const price = await this.priceOf(input.instId);
    if (!input.reduceOnly) {
      const margin = input.size.mul(spec.contractValue).mul(input.type === 'market' ? price : input.price!).div(this.leverage.get(input.instId) ?? 1);
      if (margin.gt(this.available())) throw new SimRefused('margin', 'insufficient margin');
    }
    const crosses = input.type !== 'market' && (input.side === 'buy' ? price.lte(input.price!) : price.gte(input.price!));
    if (crosses && input.type === 'post_only' && this.rules.postOnlyCross === 'refuse') throw new SimRefused('post-only-would-take', 'a post-only order would take liquidity');
    this.claimId(input.clientId);
    const order: SimOrder = {
      id: this.nextId(), clientId: input.clientId, instId: input.instId, side: input.side, type: input.type, price: input.type === 'market' ? null : input.price,
      size: input.size, filled: ZERO, average: null, reduceOnly: input.reduceOnly, sl: input.sl, slClientId: input.slClientId ?? null,
      state: 'open', createdAt: this.now(), updatedAt: this.now(),
    };
    this.orders.push(order);
    if (input.type === 'market') this.fill(order, price, false);
    else if (crosses && input.type === 'post_only') this.end(order, 'canceled');
    else if (crosses) this.fill(order, price, false);
    // Fill-or-kill never rests: what didn't fill at once is cancelled, nothing filled.
    else if (input.type === 'fok') this.end(order, 'canceled');
    return order;
  }

  /** Moves a resting entry's attached stop. */
  amendStop(orderId: string, sl: Dec): SimOrder {
    const order = this.orders.find(row => row.id === orderId && live(row));
    if (!order) throw new SimRefused('not-found', 'the order is filled, cancelled or unknown');
    order.sl = sl;
    order.updatedAt = this.now();
    // A partly filled entry's own stop moves with it.
    for (const stop of this.stopRows) if (stop.parentId === order.id && stop.state === 'open') stop.trigger = sl;
    return order;
  }

  cancelOrder(orderId: string): SimOrder {
    const order = this.orders.find(row => row.id === orderId && live(row));
    if (!order) throw new SimRefused('not-found', 'the order is filled, cancelled or unknown');
    this.end(order, 'canceled');
    return order;
  }

  /** A stop-loss on the position: `size` null for the whole of it. */
  placeStop(input: { instId: string; side: SimSide; trigger: Dec; clientId: string | null; size: Dec | null }): SimStop {
    this.spec(input.instId);
    const held = this.held.get(input.instId);
    if (!held) throw new SimRefused('no-position', 'no position to protect');
    const long = held.contracts.gt(0);
    if (input.side !== (long ? 'sell' : 'buy')) throw new SimRefused('stop-wrong-side', 'a stop-loss must close the position');
    const price = this.prices.get(input.instId)!;
    if (long ? input.trigger.gte(price) : input.trigger.lte(price)) throw new SimRefused('stop-past', 'the trigger is already past the last price');
    this.claimId(input.clientId);
    const row: SimStop = {
      id: this.nextId(), clientId: input.clientId, instId: input.instId, side: input.side, trigger: input.trigger, size: input.size, parentId: null,
      state: 'open', createdAt: this.now(), updatedAt: this.now(),
    };
    this.stopRows.push(row);
    return row;
  }

  cancelStop(stopId: string): SimStop {
    const row = this.stopRows.find(stop => stop.id === stopId && stop.state === 'open');
    if (!row) throw new SimRefused('not-found', 'the stop is triggered, cancelled or unknown');
    row.state = 'canceled';
    row.updatedAt = this.now();
    return row;
  }

  /** Moves the price: resting limits it crosses fill, stops it reaches run at the market. */
  setPrice(instId: string, price: string | Dec): void {
    const p = d(price);
    this.prices.set(instId, p);
    for (const order of this.liveOrders(instId).filter(row => row.type !== 'market')) {
      if (order.side === 'buy' ? p.lte(order.price!) : p.gte(order.price!)) this.fill(order, order.price!, true);
    }
    const held = this.held.get(instId);
    if (!held) return;
    const long = held.contracts.gt(0);
    for (const stop of this.liveStops(instId)) {
      if (!this.held.has(instId)) break;
      if (long ? p.lte(stop.trigger) : p.gte(stop.trigger)) {
        stop.state = 'triggered';
        stop.updatedAt = this.now();
        const size = stop.size ?? this.held.get(instId)!.contracts.abs();
        const close: SimOrder = {
          id: this.nextId(), clientId: null, instId, side: stop.side, type: 'market', price: null, size, filled: ZERO, average: null,
          reduceOnly: true, sl: null, slClientId: null, state: 'open', createdAt: this.now(), updatedAt: this.now(),
        };
        this.orders.push(close);
        this.fill(close, p, false);
      }
    }
  }

  private end(order: SimOrder, state: SimOrderState): void {
    order.state = state;
    order.updatedAt = this.now();
  }

  private fill(order: SimOrder, price: Dec, maker: boolean): void {
    const spec = this.specs.get(order.instId)!;
    let size = order.size.minus(order.filled);
    const held = this.held.get(order.instId);
    if (order.reduceOnly) {
      if (!held) {
        this.end(order, 'canceled');
        return;
      }
      if (size.gt(held.contracts.abs())) size = held.contracts.abs();
    }
    const fee = size.mul(spec.contractValue).mul(price).mul(maker ? this.maker : this.taker);
    this.wallet = this.wallet.minus(fee);
    order.average = order.average ? order.average.mul(order.filled).plus(price.mul(size)).div(order.filled.plus(size)) : price;
    order.filled = order.filled.plus(size);
    this.end(order, order.filled.gte(order.size) || order.reduceOnly ? 'filled' : 'partially_filled');
    this.fillRows.push({ tradeId: this.nextId(), orderId: order.id, clientId: order.clientId, instId: order.instId, side: order.side, price, size, fee, maker, at: this.now() });
    const signed = order.side === 'buy' ? size : size.neg();
    if (!held) {
      const leverage = this.leverage.get(order.instId) ?? 1;
      this.held.set(order.instId, { contracts: signed, entry: price, leverage, margin: size.mul(spec.contractValue).mul(price).div(leverage) });
    } else if (held.contracts.gt(0) === signed.gt(0)) {
      const total = held.contracts.plus(signed);
      held.entry = held.entry.mul(held.contracts.abs()).plus(price.mul(size)).div(total.abs());
      held.margin = held.margin.plus(size.mul(spec.contractValue).mul(price).div(held.leverage));
      held.contracts = total;
    } else {
      this.reduce(order.instId, held, size, price);
    }
    if (!order.reduceOnly && order.sl && (this.rules.attachedStop !== 'whole-fill' || order.filled.gte(order.size))) this.attachStop(order, size);
  }

  /** What an entry's attached stop becomes once it fills. */
  private attachStop(order: SimOrder, size: Dec): void {
    const side: SimSide = order.side === 'buy' ? 'sell' : 'buy';
    if (this.rules.attachedStop === 'position') {
      if (this.liveStops(order.instId).some(row => row.size === null && row.trigger.eq(order.sl!))) return;
      this.stopRows.push({
        id: this.nextId(), clientId: order.slClientId, instId: order.instId, side, trigger: order.sl!, size: null, parentId: order.id,
        state: 'open', createdAt: this.now(), updatedAt: this.now(),
      });
      return;
    }
    if (this.rules.attachedStop === 'whole-fill') {
      // Only once all of it filled: one stop of the order's size.
      this.stopRows.push({
        id: this.nextId(), clientId: order.slClientId, instId: order.instId, side, trigger: order.sl!, size: order.size, parentId: order.id,
        state: 'open', createdAt: this.now(), updatedAt: this.now(),
      });
      return;
    }
    const mine = this.stopRows.find(row => row.parentId === order.id && row.state === 'open');
    if (mine) {
      mine.size = mine.size!.plus(size);
      mine.updatedAt = this.now();
      return;
    }
    this.stopRows.push({
      id: this.nextId(), clientId: order.slClientId, instId: order.instId, side, trigger: order.sl!, size, parentId: order.id,
      state: 'open', createdAt: this.now(), updatedAt: this.now(),
    });
  }

  private reduce(instId: string, held: SimHeld, size: Dec, price: Dec): void {
    const spec = this.specs.get(instId)!;
    const long = held.contracts.gt(0);
    const pnl = (long ? price.minus(held.entry) : held.entry.minus(price)).mul(size).mul(spec.contractValue);
    this.wallet = this.wallet.plus(pnl);
    const left = held.contracts.abs().minus(size);
    if (left.lte(0)) {
      this.held.delete(instId);
      for (const row of this.stopRows) {
        if (row.instId === instId && row.state === 'open') {
          row.state = 'canceled';
          row.updatedAt = this.now();
        }
      }
      return;
    }
    held.margin = held.margin.mul(left).div(held.contracts.abs());
    held.contracts = long ? left : left.neg();
    // A sized stop never closes more than is left.
    for (const row of this.liveStops(instId)) if (row.size && row.size.gt(left)) row.size = left;
  }

  unrealised(instId: string, held: SimHeld): Dec {
    const spec = this.specs.get(instId)!;
    const price = this.prices.get(instId) ?? held.entry;
    return (held.contracts.gt(0) ? price.minus(held.entry) : held.entry.minus(price)).mul(held.contracts.abs()).mul(spec.contractValue);
  }

  equity(): Dec {
    let value = this.wallet;
    for (const [instId, held] of this.held) value = value.plus(this.unrealised(instId, held));
    return value;
  }

  available(): Dec {
    let locked = ZERO;
    for (const held of this.held.values()) locked = locked.plus(held.margin);
    for (const order of this.liveOrders()) {
      if (!order.reduceOnly && order.price) {
        const spec = this.specs.get(order.instId)!;
        locked = locked.plus(order.size.minus(order.filled).mul(spec.contractValue).mul(order.price).div(this.leverage.get(order.instId) ?? 1));
      }
    }
    return this.wallet.minus(locked);
  }
}
