/**
 * A fake of BloFin's REST API for one sub-account, behind `fetch`: the tests and the dry mode run
 * the real client against it, signing and envelopes included. One-way (net) isolated positions,
 * market, limit and post-only orders with an attached stop, TP/SL orders, reduce-only, fills,
 * fees and the balance. Prices move only when told (`setPrice`), which fills resting limits and
 * runs stops.
 *
 * What BloFin itself does with an attached stop once an entry fills is modelled as a whole-position
 * TP/SL order; check it on the demo account before real money (README, "Before real money").
 */

import { type Dec, ZERO, d, plain } from '../../decimal';

interface Spec {
  contractValue: Dec;
  lotSize: Dec;
  minSize: Dec;
  tickSize: Dec;
  maxLeverage: number;
}

interface Order {
  orderId: string;
  clientOrderId: string | null;
  instId: string;
  side: 'buy' | 'sell';
  orderType: string;
  price: Dec | null;
  size: Dec;
  filled: Dec;
  reduceOnly: boolean;
  sl: Dec | null;
  state: 'live' | 'partially_filled' | 'filled' | 'canceled';
  createTime: number;
}

interface Held {
  contracts: Dec; // signed: + long, − short
  entry: Dec;
  leverage: number;
  margin: Dec;
}

interface Tpsl {
  tpslId: string;
  clientOrderId: string | null;
  instId: string;
  side: 'buy' | 'sell';
  sl: Dec | null;
  state: 'live' | 'effective' | 'canceled';
}

/** A row of BloFin's fills-history: it carries no clientOrderId (seen on its demo, 2026-12-17). */
interface Fill {
  instId: string;
  tradeId: string;
  orderId: string;
  fillPrice: string;
  fillSize: string;
  side: string;
  fee: string;
  ts: string;
}

type Failure = { kind: 'timeout' } | { kind: 'status'; status: number } | { kind: 'code'; code: string; msg: string } | { kind: 'lose-answer' };

const ok = (data: unknown) => ({ code: '0', msg: 'success', data });
const refuse = (code: string, msg: string, data: unknown = null) => ({ code, msg, data });

let fakesMade = 0;

export class FakeBlofin {
  taker = d('0.0006');
  maker = d('0.0002');
  wallet = d(1000);
  positionModeValue = 'net_mode';
  marginModeValue = 'isolated';
  readOnly = 0;
  ips: string[] | null = ['203.0.113.7'];
  /** The sub-account's uid, and its main account's ("0": this is the main account). */
  uid = `9${String(++fakesMade).padStart(8, '0')}`;
  parentUid = '900000001';
  /** When the key stops working (ms, as text), or null. */
  expireTime: string | null = null;
  /** Every call, as "METHOD path". */
  calls: string[] = [];
  /** Every POST body, in order. */
  posts: { path: string; body: unknown }[] = [];
  /** The last price per instrument. */
  prices = new Map<string, Dec>();
  specs = new Map<string, Spec>();
  leverage = new Map<string, number>();
  held = new Map<string, Held>();
  orders: Order[] = [];
  tpsl: Tpsl[] = [];
  fillRows: Fill[] = [];
  /**
   * A ticker that lags the book, per instrument: while set, the tickers route quotes this price and
   * the books route the real one (BloFin's ticker lags its book now and then).
   */
  staleTicker = new Map<string, Dec>();
  /** The one key this sub-account knows: while set, a request signed with another is refused (152401). Null: any key. */
  apiKey: string | null = null;
  /**
   * How many reads of the order lists leave out the newest order (BloFin demo's list of open orders
   * lags its book by about a second): a test sets it, and each read of either list counts it down.
   */
  listLag = 0;
  /** Runs as an order arrives, before it is matched: a test moves the book while an order is on its way. */
  onOrder: ((body: Record<string, string>) => void) | null = null;
  /** The most contracts an entry fills each time the price reaches it (a test fills part of an order); null fills all of it. */
  fillAtMost: Dec | null = null;
  /** Loaded on demand for an instrument with no price yet (the dry mode reads BloFin's public price). */
  quote: ((instId: string) => Promise<string>) | null = null;
  private failures: { path: string; failure: Failure }[] = [];
  private seq = 1000;
  private clientIds = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {
    this.list('BTC-USDT', '0.001', '0.1', '0.1', '0.1', 100);
    this.list('ETH-USDT', '0.01', '1', '1', '0.01', 100);
    this.list('SOL-USDT', '1', '1', '1', '0.001', 50);
    this.list('DOGE-USDT', '1000', '1', '1', '0.00001', 50);
  }

  list(instId: string, contractValue: string, lotSize: string, minSize: string, tickSize: string, maxLeverage: number): void {
    this.specs.set(instId, { contractValue: d(contractValue), lotSize: d(lotSize), minSize: d(minSize), tickSize: d(tickSize), maxLeverage });
  }

  /** The next call to `path` fails this way. */
  failNext(path: string, failure: Failure): void {
    this.failures.push({ path, failure });
  }

  /** Positions with no live stop: the hard rule says this list is always empty after a pass. */
  unprotected(): string[] {
    return [...this.held.keys()].filter(instId => !this.tpsl.some(row => row.instId === instId && row.state === 'live' && row.sl));
  }

  /** Moves the price: resting limits it crosses fill, stops it reaches run. */
  setPrice(instId: string, price: string | Dec): void {
    const p = d(price);
    this.prices.set(instId, p);
    for (const order of this.orders.filter(row => row.instId === instId && (row.state === 'live' || row.state === 'partially_filled') && row.orderType !== 'market')) {
      if (order.side === 'buy' ? p.lte(order.price!) : p.gte(order.price!)) this.fill(order, order.price!, true);
    }
    const held = this.held.get(instId);
    if (!held) return;
    const long = held.contracts.gt(0);
    for (const stop of this.tpsl.filter(row => row.instId === instId && row.state === 'live' && row.sl)) {
      if (long ? p.lte(stop.sl!) : p.gte(stop.sl!)) {
        stop.state = 'effective';
        this.closeAll(instId, p, null);
        return;
      }
    }
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    this.calls.push(`${method} ${path}`);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (method === 'POST') this.posts.push({ path, body });
    const query = Object.fromEntries(url.searchParams.entries());
    if (!path.startsWith('/api/v1/market/') && (!(init?.headers as Record<string, string>)?.['ACCESS-SIGN'])) return this.json(refuse('152409', 'signature missing'));
    if (!path.startsWith('/api/v1/market/') && this.apiKey !== null && (init?.headers as Record<string, string>)['ACCESS-KEY'] !== this.apiKey) return this.json(refuse('152401', 'Access key does not exist'));
    const failureIndex = this.failures.findIndex(item => item.path === path);
    const failure = failureIndex >= 0 ? this.failures.splice(failureIndex, 1)[0].failure : null;
    if (failure?.kind === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    if (failure?.kind === 'status') return new Response('{}', { status: failure.status });
    if (failure?.kind === 'code') return this.json(refuse(failure.code, failure.msg));
    const answer = await this.route(method, path, query, body);
    if (failure?.kind === 'lose-answer') throw Object.assign(new Error('connection reset'), { name: 'TypeError' });
    return this.json(answer);
  };

  private json(value: unknown): Response {
    return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  private async priceOf(instId: string): Promise<Dec> {
    const known = this.prices.get(instId);
    if (known) return known;
    if (!this.quote) throw new Error(`no fake price for ${instId}`);
    const loaded = d(await this.quote(instId));
    this.prices.set(instId, loaded);
    return loaded;
  }

  private async route(method: string, path: string, query: Record<string, string>, body: any): Promise<unknown> {
    const route = `${method} ${path}`;
    switch (route) {
      case 'GET /api/v1/market/instruments':
        return ok([...this.specs].map(([instId, spec]) => ({
          instId, contractValue: plain(spec.contractValue), lotSize: plain(spec.lotSize), minSize: plain(spec.minSize), tickSize: plain(spec.tickSize), maxLeverage: String(spec.maxLeverage), state: 'live',
        })));
      case 'GET /api/v1/market/tickers': {
        const spec = this.specs.get(query.instId);
        if (!spec) return ok([]);
        const last = this.staleTicker.get(query.instId) ?? (await this.priceOf(query.instId));
        return ok([{ instId: query.instId, last: plain(last), bidPrice: plain(last.minus(spec.tickSize)), askPrice: plain(last.plus(spec.tickSize)) }]);
      }
      case 'GET /api/v1/market/books': {
        const spec = this.specs.get(query.instId);
        if (!spec) return ok([]);
        const last = await this.priceOf(query.instId);
        return ok([{ bids: [[plain(last.minus(spec.tickSize)), '10', '0', '1']], asks: [[plain(last.plus(spec.tickSize)), '10', '0', '1']], ts: String(this.now()) }]);
      }
      case 'GET /api/v1/user/query-apikey':
        return ok({ uid: this.uid, parentUid: this.parentUid, apiName: 'fake', apiKey: 'fake', readOnly: this.readOnly, ips: this.ips, type: 1, expireTime: this.expireTime });
      case 'GET /api/v1/account/balance': {
        const equity = this.equity();
        return ok({ totalEquity: plain(equity), details: [{ currency: 'USDT', equity: plain(equity), available: plain(this.available()), balance: plain(this.wallet) }] });
      }
      case 'GET /api/v1/account/position-mode':
        return ok({ positionMode: this.positionModeValue });
      case 'GET /api/v1/account/margin-mode':
        return ok({ marginMode: this.marginModeValue });
      case 'POST /api/v1/account/set-position-mode':
        if (this.held.size) return refuse('1', 'positions are open');
        this.positionModeValue = body.positionMode;
        return ok({ positionMode: body.positionMode });
      case 'POST /api/v1/account/set-margin-mode':
        if (this.held.size) return refuse('1', 'positions are open');
        this.marginModeValue = body.marginMode;
        return ok({ marginMode: body.marginMode });
      case 'POST /api/v1/account/set-leverage': {
        const spec = this.specs.get(body.instId);
        const leverage = Number(body.leverage);
        if (!spec || !(leverage >= 1 && leverage <= spec.maxLeverage)) return refuse('1', 'leverage out of range');
        this.leverage.set(body.instId, leverage);
        return ok({ instId: body.instId, leverage: body.leverage, marginMode: body.marginMode, positionSide: body.positionSide });
      }
      case 'GET /api/v1/account/positions':
        return ok([...this.held].filter(([instId]) => !query.instId || instId === query.instId).map(([instId, held]) => ({
          positionId: `pos-${instId}`, instId, marginMode: 'isolated', positionSide: 'net', leverage: String(held.leverage), positions: plain(held.contracts),
          averagePrice: plain(held.entry), markPrice: plain(this.prices.get(instId) ?? held.entry), liquidationPrice: null, unrealizedPnl: plain(this.unrealised(instId, held)),
        })));
      case 'POST /api/v1/trade/order':
        return this.placeOrder(body);
      case 'POST /api/v1/trade/order-tpsl':
        return this.placeTpsl(body);
      case 'POST /api/v1/trade/amend-order': {
        const order = this.orders.find(row => row.orderId === body.orderId && (row.state === 'live' || row.state === 'partially_filled'));
        if (!order) return refuse('1', 'order not found', [{ code: '102016', msg: 'order does not exist' }]);
        if (body.newSlTriggerPrice !== undefined) order.sl = body.newSlTriggerPrice === '0' ? null : d(body.newSlTriggerPrice);
        return ok({ orderId: order.orderId, clientOrderId: order.clientOrderId, code: '0', msg: '' });
      }
      case 'POST /api/v1/trade/cancel-order': {
        const order = this.orders.find(row => row.orderId === body.orderId && (row.state === 'live' || row.state === 'partially_filled'));
        if (!order) return refuse('1', 'cancel failed', [{ orderId: body.orderId, code: '102017', msg: 'Cancel failed as the order has been filled, triggered, canceled or does not exist.' }]);
        order.state = 'canceled';
        return ok([{ orderId: order.orderId, clientOrderId: order.clientOrderId, code: '0', msg: '' }]);
      }
      case 'POST /api/v1/trade/cancel-tpsl': {
        const rows = (body as { tpslId: string }[]).map(item => {
          const row = this.tpsl.find(tpsl => tpsl.tpslId === item.tpslId && tpsl.state === 'live');
          if (!row) return { tpslId: item.tpslId, clientOrderId: null, code: '500', msg: 'Cancel failed as the order has been filled, triggered, canceled or does not exist.' };
          row.state = 'canceled';
          return { tpslId: row.tpslId, clientOrderId: row.clientOrderId, code: '0', msg: null };
        });
        return ok(rows);
      }
      case 'POST /api/v1/trade/close-position': {
        if (!this.held.has(body.instId)) return refuse('1', 'no position', [{ code: '102021', msg: 'no position to close' }]);
        this.closeAll(body.instId, await this.priceOf(body.instId), body.clientOrderId ?? null);
        return ok({ instId: body.instId, positionSide: 'net', clientOrderId: body.clientOrderId ?? null });
      }
      case 'GET /api/v1/trade/orders-pending':
        return ok(this.listed().filter(row => (row.state === 'live' || row.state === 'partially_filled') && (!query.instId || row.instId === query.instId)).map(row => this.orderOut(row)));
      case 'GET /api/v1/trade/orders-history':
        return ok(this.listed().filter(row => (row.state === 'filled' || row.state === 'canceled') && (!query.instId || row.instId === query.instId)).reverse().map(row => this.orderOut(row)));
      case 'GET /api/v1/trade/orders-tpsl-pending':
        return ok(this.tpsl.filter(row => row.state === 'live' && (!query.instId || row.instId === query.instId)).map(row => ({
          tpslId: row.tpslId, clientOrderId: row.clientOrderId, instId: row.instId, side: row.side, slTriggerPrice: row.sl ? plain(row.sl) : null, tpTriggerPrice: null, size: '-1', state: row.state,
        })));
      case 'GET /api/v1/trade/fills-history':
        return ok(this.fillRows.filter(row => !query.begin || Number(row.ts) >= Number(query.begin)).slice().reverse().slice(0, Number(query.limit ?? 100)));
      default:
        return refuse('404', `the fake has no ${route}`);
    }
  }

  private orderOut(row: Order) {
    return {
      orderId: row.orderId, clientOrderId: row.clientOrderId, instId: row.instId, side: row.side, orderType: row.orderType, price: row.price ? plain(row.price) : null,
      size: plain(row.size), filledSize: plain(row.filled), averagePrice: null, reduceOnly: String(row.reduceOnly), state: row.state,
      slTriggerPrice: row.sl ? plain(row.sl) : null, tpTriggerPrice: null, createTime: String(row.createTime),
    };
  }

  /** The orders the lists show now: all of them, or all but the newest while `listLag` lasts. */
  private listed(): typeof this.orders {
    if (this.listLag <= 0) return this.orders;
    this.listLag--;
    return this.orders.slice(0, -1);
  }

  private async placeOrder(body: any): Promise<unknown> {
    this.onOrder?.(body);
    for (const field of ['instId', 'marginMode', 'positionSide', 'side', 'orderType', 'size']) {
      if (!body[field]) return refuse('1', `${field} is required`, [{ code: '102001', msg: `${field} is required` }]);
    }
    const spec = this.specs.get(body.instId);
    if (!spec) return refuse('152014', 'Instrument ID does not exist');
    if (body.orderType !== 'market' && !body.price) return refuse('1', 'price is required', [{ code: '102002', msg: 'price is required' }]);
    // What BloFin's demo answered on 2026-12-17 (102002 is also its code for other bad parameters).
    if (body.clientOrderId && this.clientIds.has(body.clientOrderId)) return refuse('1', 'Duplicate customized order ID', [{ code: '102002', msg: 'Duplicate customized order ID' }]);
    const size = d(body.size);
    if (size.lt(spec.minSize) || !size.div(spec.lotSize).isInteger()) return refuse('1', 'bad size', [{ code: '102003', msg: 'order size is not a whole number of lots or under the minimum' }]);
    const reduceOnly = body.reduceOnly === 'true';
    const held = this.held.get(body.instId);
    if (reduceOnly) {
      const closing = held && (held.contracts.gt(0) ? body.side === 'sell' : body.side === 'buy');
      if (!closing) return refuse('1', 'reduce only', [{ code: '102031', msg: 'a reduce-only order would open a position' }]);
    } else if (held && (held.contracts.gt(0) ? body.side === 'sell' : body.side === 'buy')) {
      return refuse('1', 'would flip', [{ code: '102032', msg: 'this fake does not flip a position' }]);
    }
    const price = await this.priceOf(body.instId);
    if (!reduceOnly) {
      const leverage = this.leverage.get(body.instId) ?? 1;
      const margin = size.mul(spec.contractValue).mul(body.orderType === 'market' ? price : d(body.price)).div(leverage);
      if (margin.gt(this.available())) return refuse('1', 'margin', [{ code: '102035', msg: 'insufficient margin' }]);
    }
    if (body.clientOrderId) this.clientIds.add(body.clientOrderId);
    const order: Order = {
      orderId: String(this.seq++), clientOrderId: body.clientOrderId ?? null, instId: body.instId, side: body.side, orderType: body.orderType,
      price: body.orderType === 'market' ? null : d(body.price), size, filled: ZERO, reduceOnly, sl: body.slTriggerPrice ? d(body.slTriggerPrice) : null, state: 'live', createTime: this.now(),
    };
    this.orders.push(order);
    if (order.orderType === 'market') this.fill(order, price, false);
    else {
      const crosses = order.side === 'buy' ? price.lte(order.price!) : price.gte(order.price!);
      if (crosses && order.orderType === 'post_only') order.state = 'canceled';
      else if (crosses) this.fill(order, price, false);
    }
    return ok([{ orderId: order.orderId, clientOrderId: order.clientOrderId, code: '0', msg: 'Order placed' }]);
  }

  private placeTpsl(body: any): unknown {
    const held = this.held.get(body.instId);
    if (!held) return refuse('1', 'no position', [{ code: '102041', msg: 'no position for this TP/SL' }]);
    if (body.clientOrderId && this.clientIds.has(body.clientOrderId)) return refuse('1', 'Duplicated clientId', [{ code: '152030', msg: 'Duplicated clientId.' }]);
    const long = held.contracts.gt(0);
    if (body.side !== (long ? 'sell' : 'buy')) return refuse('1', 'side', [{ code: '102042', msg: 'a TP/SL must close the position' }]);
    const sl = body.slTriggerPrice ? d(body.slTriggerPrice) : null;
    const price = this.prices.get(body.instId)!;
    if (sl && (long ? sl.gte(price) : sl.lte(price))) return refuse('1', 'trigger', [{ code: '102043', msg: 'the stop-loss trigger is already past the last price' }]);
    if (body.clientOrderId) this.clientIds.add(body.clientOrderId);
    const row: Tpsl = { tpslId: String(this.seq++), clientOrderId: body.clientOrderId ?? null, instId: body.instId, side: body.side, sl, state: 'live' };
    this.tpsl.push(row);
    return ok({ tpslId: row.tpslId, clientOrderId: row.clientOrderId, code: '0', msg: null });
  }

  private fill(order: Order, price: Dec, maker: boolean): void {
    const spec = this.specs.get(order.instId)!;
    let size = order.size.minus(order.filled);
    if (!order.reduceOnly && this.fillAtMost && size.gt(this.fillAtMost)) size = this.fillAtMost;
    const held = this.held.get(order.instId);
    if (order.reduceOnly) {
      if (!held) {
        order.state = 'canceled';
        return;
      }
      if (size.gt(held.contracts.abs())) size = held.contracts.abs();
    }
    const fee = size.mul(spec.contractValue).mul(price).mul(maker ? this.maker : this.taker);
    this.wallet = this.wallet.minus(fee);
    order.filled = order.filled.plus(size);
    order.state = order.filled.gte(order.size) || order.reduceOnly ? 'filled' : 'partially_filled';
    this.fillRows.push({
      // As BloFin's fills-history: no clientOrderId (2026-12-17); a fill is tied to its order by orderId.
      instId: order.instId, tradeId: String(this.seq++), orderId: order.orderId, fillPrice: plain(price), fillSize: plain(size),
      side: order.side, fee: plain(fee), ts: String(this.now()),
    });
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
    // The stop attached to an entry becomes the position's stop once it fills.
    if (!order.reduceOnly && order.sl && !this.tpsl.some(row => row.instId === order.instId && row.state === 'live' && row.sl && row.sl.eq(order.sl!))) {
      this.tpsl.push({ tpslId: String(this.seq++), clientOrderId: null, instId: order.instId, side: order.side === 'buy' ? 'sell' : 'buy', sl: order.sl, state: 'live' });
    }
  }

  private reduce(instId: string, held: Held, size: Dec, price: Dec): void {
    const spec = this.specs.get(instId)!;
    const long = held.contracts.gt(0);
    const pnl = (long ? price.minus(held.entry) : held.entry.minus(price)).mul(size).mul(spec.contractValue);
    this.wallet = this.wallet.plus(pnl);
    const left = held.contracts.abs().minus(size);
    if (left.lte(0)) {
      this.held.delete(instId);
      for (const row of this.tpsl) if (row.instId === instId && row.state === 'live') row.state = 'canceled';
      return;
    }
    held.margin = held.margin.mul(left).div(held.contracts.abs());
    held.contracts = long ? left : left.neg();
  }

  private closeAll(instId: string, price: Dec, clientOrderId: string | null): void {
    const held = this.held.get(instId);
    if (!held) return;
    const order: Order = {
      orderId: String(this.seq++), clientOrderId, instId, side: held.contracts.gt(0) ? 'sell' : 'buy', orderType: 'market', price: null,
      size: held.contracts.abs(), filled: ZERO, reduceOnly: true, sl: null, state: 'live', createTime: this.now(),
    };
    if (clientOrderId) this.clientIds.add(clientOrderId);
    this.orders.push(order);
    this.fill(order, price, false);
  }

  private unrealised(instId: string, held: Held): Dec {
    const spec = this.specs.get(instId)!;
    const price = this.prices.get(instId) ?? held.entry;
    return (held.contracts.gt(0) ? price.minus(held.entry) : held.entry.minus(price)).mul(held.contracts.abs()).mul(spec.contractValue);
  }

  private equity(): Dec {
    let value = this.wallet;
    for (const [instId, held] of this.held) value = value.plus(this.unrealised(instId, held));
    return value;
  }

  private available(): Dec {
    let locked = ZERO;
    for (const held of this.held.values()) locked = locked.plus(held.margin);
    for (const order of this.orders) {
      if ((order.state === 'live' || order.state === 'partially_filled') && !order.reduceOnly && order.price) {
        const spec = this.specs.get(order.instId)!;
        locked = locked.plus(order.size.minus(order.filled).mul(spec.contractValue).mul(order.price).div(this.leverage.get(order.instId) ?? 1));
      }
    }
    return this.wallet.minus(locked);
  }
}
