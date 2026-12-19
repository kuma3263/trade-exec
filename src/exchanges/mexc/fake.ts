/**
 * A fake of MEXC's futures REST API (contract API v1) for one sub-account, behind `fetch`, on the
 * shared simulated exchange (`../sim.ts`): the tests and dry mode run the real client against it,
 * signature and envelopes included. It speaks MEXC's paths, field names and codes as its API
 * documentation gives them; what the documentation leaves open is modelled as written below, and the
 * client is proved against MEXC itself with the exchange suite (on live: MEXC has no futures demo).
 *
 * Modelled as MEXC documents it (or as the documentation reads):
 * - sizes in contracts (BTC_USDT 0.0001 BTC each), names like BTC_USDT;
 * - `{success, code, message, data}` with HTTP 200, code 0 for success;
 * - an order's attached stop-loss takes effect only once the whole order has filled
 *   (`attachedStop: 'whole-fill'`): a part filled has no stop; fill-or-kill (type 4) fills whole at
 *   once or is cancelled with nothing filled;
 * - one take-profit/stop-loss order per position: placing a second is refused (5005); one is moved in
 *   place with `change_plan_price`, and a stop-loss price of 0 there takes it off;
 * - an externalOid is refused (2042) only while its order is open;
 * - in one-way mode every order is side 1 (buy) or 3 (sell), a close told apart by `reduceOnly: true`;
 *   sides 2 and 4 (hedge mode's closes) are refused there as 2001 "Order direction error", as MEXC
 *   refused them on live (2026-12-17);
 * - the open-orders list carries no stop-loss; an order read by its id or externalOid does;
 * - the cancel body is a bare list of order ids; the stop cancel a list of `{symbol, stopPlanOrderId}`;
 * - an externalOid lookup that finds nothing is refused with 2040;
 * - an order that can open a position worth under 5 USDT at its price is refused (7008), as MEXC
 *   refused the suite's 1-contract BTC orders on live (2026-12-17); whether a reduce-only one is too is
 *   not known, so it is not refused here.
 *
 * Not modelled: a post-only order that would take (cancelled after it is accepted, as BloFin does).
 */

import { createHmac } from 'node:crypto';
import { type Dec, d, plain } from '../../decimal';
import { MIN_ORDER_USDT } from './client';
import { FailureQueue, type SimFailure, type SimOrder, SimExchange, SimRefused, type SimRefusal, type SimStop } from '../sim';

const HOST = 'https://api.mexc.com';

type Answer = { status: number; json: unknown };

const CODES: Record<SimRefusal, string> = {
  'unknown-instrument': '1001',
  'duplicate-client-id': '2042',
  'bad-size': '2011',
  'bad-price': '2015',
  'reduce-only': '2009',
  'would-flip': '2009',
  margin: '2005',
  'post-only-would-take': '2015',
  'no-position': '2009',
  'stop-past': '5002',
  'stop-wrong-side': '5002',
  'not-found': '2040',
  leverage: '600',
  'busy-account': '600',
};

const SIDES: Record<number, { side: 'buy' | 'sell'; reduceOnly: boolean }> = {
  1: { side: 'buy', reduceOnly: false },
  2: { side: 'buy', reduceOnly: true },
  3: { side: 'sell', reduceOnly: false },
  4: { side: 'sell', reduceOnly: true },
};

const STATES: Record<SimOrder['state'], number> = { open: 2, partially_filled: 2, filled: 3, canceled: 4 };
const TYPES: Record<SimOrder['type'], number> = { limit: 1, post_only: 2, fok: 4, market: 5 };

export interface FakeMexcOptions {
  now?: () => number;
  key?: string;
  secret?: string;
}

export class FakeMexc {
  readonly sim: SimExchange;
  /** Every call, as "METHOD path". */
  calls: string[] = [];
  /** Every request's headers (names in lower case), in order. */
  headers: Record<string, string>[] = [];
  /** Every POST body as sent (text) and read, in order. */
  posts: { path: string; text: string; body: any }[] = [];
  /** 1 hedge, 2 one-way. */
  positionMode = 1;
  private positionIds = new Map<string, string>();
  private failures = new FailureQueue();
  private readonly key: string;
  private readonly secret: string;

  constructor(options: FakeMexcOptions = {}) {
    this.sim = new SimExchange({ attachedStop: 'whole-fill', postOnlyCross: 'cancel', clientIds: 'open', idStart: 4_200_000_000_000 }, options.now ?? Date.now);
    this.sim.oneWay = false;
    this.key = options.key ?? 'test-key';
    this.secret = options.secret ?? 'test-secret';
    // MEXC sizes orders in contracts.
    this.sim.specs.clear();
    this.sim.list('BTC-USDT', { contractValue: '0.0001', lotSize: '1', minSize: '1', tickSize: '0.1', maxLeverage: 125 });
    this.sim.list('ETH-USDT', { contractValue: '0.01', lotSize: '1', minSize: '1', tickSize: '0.01', maxLeverage: 100 });
    this.sim.list('SOL-USDT', { contractValue: '0.1', lotSize: '1', minSize: '1', tickSize: '0.001', maxLeverage: 50 });
  }

  /** Loaded on demand for an instrument with no price yet. */
  set quote(load: ((instId: string) => Promise<string>) | null) {
    this.sim.quote = load;
  }

  get held() {
    return this.sim.held;
  }

  get specs() {
    return this.sim.specs;
  }

  /** Positions with no live stop: the hard rule says this list is always empty after a pass. */
  unprotected(): string[] {
    return this.sim.unprotected();
  }

  /** The next call to `path` fails this way. */
  failNext(path: string, failure: SimFailure): void {
    this.failures.push(path, failure);
  }

  /** Moves the price: resting limits it crosses fill, stops it reaches run at the market. */
  setPrice(instId: string, price: string | Dec): void {
    this.sim.setPrice(instId, price);
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    this.calls.push(`${method} ${path}`);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([name, value]) => [name.toLowerCase(), value]));
    this.headers.push(headers);
    const bodyText = init?.body ? String(init.body) : '';
    const body = bodyText ? JSON.parse(bodyText) : null;
    if (method === 'POST') this.posts.push({ path, text: bodyText, body });
    if (url.origin !== HOST) return this.respond({ status: 404, json: { success: false, code: 404, message: 'Not Found' } });
    if (path.startsWith('/api/v1/private/')) {
      const refused = this.checkAuth(headers, method === 'POST' ? bodyText : url.search.replace(/^\?/, ''));
      if (refused) return this.respond(refused);
    }
    const failure = this.failures.take(path);
    if (failure?.kind === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    if (failure?.kind === 'status') return new Response('{}', { status: failure.status });
    if (failure?.kind === 'code') return this.respond(this.refuse(failure.code, failure.msg));
    const query = Object.fromEntries(url.searchParams.entries());
    let answer: Answer;
    try {
      answer = await this.route(method, path, query, body);
    } catch (error) {
      if (!(error instanceof SimRefused)) throw error;
      answer = this.refuse(CODES[error.why], error.message);
    }
    if (failure?.kind === 'lose-answer') throw Object.assign(new Error('connection reset'), { name: 'TypeError' });
    return this.respond(answer);
  };

  private checkAuth(headers: Record<string, string>, params: string): Answer | null {
    if (!headers.apikey || !headers.signature || !headers['request-time']) return this.refuse('401', 'Not logged in');
    if (headers.apikey !== this.key) return this.refuse('401', 'Not logged in');
    // MEXC signs the parameters sorted by name.
    const sorted = params ? params.split('&').sort((a, b) => (a.split('=')[0] < b.split('=')[0] ? -1 : 1)).join('&') : '';
    if (params && sorted !== params) return this.refuse('602', 'Signature verification failed: parameters not sorted');
    const expected = createHmac('sha256', this.secret).update(`${headers.apikey}${headers['request-time']}${params}`).digest('hex');
    if (headers.signature !== expected) return this.refuse('602', 'Signature verification failed');
    return null;
  }

  private respond(answer: Answer): Response {
    return new Response(JSON.stringify(answer.json), { status: answer.status, headers: { 'Content-Type': 'application/json' } });
  }

  private ok(data: unknown): Answer {
    return { status: 200, json: { success: true, code: 0, data } };
  }

  private refuse(code: string, message: string): Answer {
    return { status: 200, json: { success: false, code: Number(code), message } };
  }

  private instOf(symbol: string | undefined): string {
    return (symbol ?? '').toUpperCase().replace('_', '-');
  }

  private symbolOf(instId: string): string {
    return instId.replace('-', '_');
  }

  private positionIdOf(instId: string): string | null {
    if (!this.sim.held.has(instId)) {
      this.positionIds.delete(instId);
      return null;
    }
    if (!this.positionIds.has(instId)) this.positionIds.set(instId, this.sim.nextId());
    return this.positionIds.get(instId)!;
  }

  private async route(method: string, path: string, query: Record<string, string>, body: any): Promise<Answer> {
    const route = `${method} ${path}`;
    const depth = /^\/api\/v1\/contract\/depth\/([A-Z0-9_]+)$/.exec(path);
    if (method === 'GET' && depth) {
      const instId = this.instOf(depth[1]);
      if (!this.sim.specs.has(instId)) return this.refuse('1001', 'Contract does not exist');
      await this.sim.priceOf(instId);
      const book = this.sim.book(instId)!;
      return this.ok({ asks: [[Number(plain(book.ask)), 1, 1000]], bids: [[Number(plain(book.bid)), 1, 1000]], timestamp: this.sim.now() });
    }
    const byExternal = /^\/api\/v1\/private\/order\/external\/([A-Z0-9_]+)\/([A-Za-z0-9_-]+)$/.exec(path);
    if (method === 'GET' && byExternal) {
      const order = this.sim.findByClientId(byExternal[2]);
      if (!order || order.instId !== this.instOf(byExternal[1])) return this.refuse('2040', 'Order does not exist');
      return this.ok(this.orderOut(order, true));
    }
    const byId = /^\/api\/v1\/private\/order\/get\/(\d+)$/.exec(path);
    if (method === 'GET' && byId) {
      const order = this.sim.findOrder(byId[1]);
      if (!order) return this.refuse('2040', 'Order does not exist');
      return this.ok(this.orderOut(order, true));
    }
    switch (route) {
      case 'GET /api/v1/contract/detail':
        return this.ok([...this.sim.specs].map(([instId, spec]) => ({
          symbol: this.symbolOf(instId), displayName: `${instId.split('-')[0]}_USDT PERPETUAL`, baseCoin: instId.split('-')[0], quoteCoin: 'USDT', settleCoin: 'USDT',
          contractSize: Number(plain(spec.contractValue)), minLeverage: 1, maxLeverage: spec.maxLeverage, priceScale: 1, volScale: 0, amountScale: 4,
          priceUnit: Number(plain(spec.tickSize)), volUnit: Number(plain(spec.lotSize)), minVol: Number(plain(spec.minSize)), maxVol: 1000000,
          takerFeeRate: 0.0006, makerFeeRate: 0.0002, state: 0, isNew: false, isHot: false, isHidden: false, futureType: 1, apiAllowed: true,
        })));
      case 'GET /api/v1/contract/ticker': {
        const instId = this.instOf(query.symbol);
        if (!this.sim.specs.has(instId)) return this.refuse('1001', 'Contract does not exist');
        const last = await this.sim.priceOf(instId);
        const book = this.sim.book(instId)!;
        return this.ok({ symbol: query.symbol, lastPrice: Number(plain(last)), bid1: Number(plain(book.bid)), ask1: Number(plain(book.ask)), timestamp: this.sim.now() });
      }
      case 'GET /api/v1/private/account/assets': {
        const equity = Number(plain(this.sim.equity()));
        const available = Number(plain(this.sim.available()));
        return this.ok([{ currency: 'USDT', positionMargin: 0, frozenBalance: 0, availableBalance: available, cashBalance: available, equity, unrealized: 0, availableOpen: available }]);
      }
      case 'GET /api/v1/private/position/position_mode':
        return this.ok(this.positionMode);
      case 'POST /api/v1/private/position/change_position_mode':
        if (this.sim.held.size || this.sim.liveOrders().length) return this.refuse('2008', 'There are positions or orders, the position mode cannot be changed');
        this.positionMode = Number(body.positionMode);
        this.sim.oneWay = this.positionMode === 2;
        return this.ok(null);
      case 'GET /api/v1/private/position/leverage': {
        const instId = this.instOf(query.symbol);
        this.sim.spec(instId);
        const leverage = this.sim.leverage.get(instId) ?? 20;
        return this.ok([1, 2].map(positionType => ({ positionType, level: 1, imr: 0.01, mmr: 0.004, leverage, openType: 1, symbol: query.symbol })));
      }
      case 'POST /api/v1/private/position/change_leverage': {
        const instId = this.instOf(body.symbol);
        if (body.openType !== 1) return this.refuse('600', 'openType must be 1 or 2');
        if (this.sim.held.has(instId)) return this.refuse('600', 'positionId is required while a position is held');
        this.sim.setLeverage(instId, Number(body.leverage));
        return this.ok(null);
      }
      case 'GET /api/v1/private/position/open_positions':
        return this.ok([...this.sim.held].filter(([instId]) => !query.symbol || instId === this.instOf(query.symbol)).map(([instId, held]) => ({
          positionId: Number(this.positionIdOf(instId)), symbol: this.symbolOf(instId), positionType: held.contracts.gt(0) ? 1 : 2, openType: 1, state: 1,
          holdVol: Number(plain(held.contracts.abs())), frozenVol: 0, closeVol: 0, holdAvgPrice: Number(plain(held.entry)), openAvgPrice: Number(plain(held.entry)),
          im: Number(plain(held.margin)), leverage: held.leverage, realised: 0, createTime: this.sim.now(), updateTime: this.sim.now(),
        })));
      case 'POST /api/v1/private/order/create':
        return this.createOrder(body);
      case 'POST /api/v1/private/order/cancel': {
        if (!Array.isArray(body)) return this.refuse('600', 'the body is a list of order ids');
        return this.ok(body.map((id: number | string) => {
          const order = this.sim.findOrder(String(id));
          if (!order) return { orderId: String(id), errorCode: 2040, errorMsg: 'Order does not exist' };
          if (order.state !== 'open' && order.state !== 'partially_filled') return { orderId: String(id), errorCode: 2041, errorMsg: 'Order cannot be cancelled' };
          this.sim.cancelOrder(order.id);
          return { orderId: String(id), errorCode: 0, errorMsg: 'success' };
        }));
      }
      case 'GET /api/v1/private/order/list/open_orders':
        return this.ok(this.sim.liveOrders().slice(0, Number(query.page_size ?? 20)).map(row => this.orderOut(row, false)));
      case 'GET /api/v1/private/order/list/order_deals/v3': {
        if (!query.symbol) return this.refuse('600', 'symbol cannot be empty');
        const instId = this.instOf(query.symbol);
        const rows = this.sim.fillRows
          .filter(row => row.instId === instId && (!query.start_time || row.at >= Number(query.start_time)))
          .slice().reverse().slice(0, Number(query.page_size ?? 20));
        return this.ok(rows.map(row => {
          const order = this.sim.findOrder(row.orderId);
          const close = order?.reduceOnly === true;
          return {
            id: Number(row.tradeId), symbol: this.symbolOf(row.instId), side: row.side === 'buy' ? (close ? 2 : 1) : (close ? 4 : 3), vol: Number(plain(row.size)),
            price: Number(plain(row.price)), feeCurrency: 'USDT', fee: Number(plain(row.fee)), timestamp: row.at, profit: 0, category: 1, orderId: Number(row.orderId), taker: !row.maker,
          };
        }));
      }
      case 'GET /api/v1/private/stoporder/list/orders': {
        const rows = this.sim.liveStops(query.symbol ? this.instOf(query.symbol) : undefined);
        return this.ok(rows.map(row => this.stopOut(row)));
      }
      case 'POST /api/v1/private/stoporder/place':
        return this.placeStop(body);
      case 'POST /api/v1/private/stoporder/change_plan_price':
        return this.movePlan(body);
      case 'POST /api/v1/private/stoporder/cancel': {
        if (!Array.isArray(body)) return this.refuse('600', 'the body is a list of stop orders');
        for (const item of body) {
          const row = this.sim.liveStops().find(stop => stop.id === String(item.stopPlanOrderId));
          if (!row) return this.refuse('2040', 'The stop order does not exist');
          this.sim.cancelStop(row.id);
        }
        return this.ok(null);
      }
      default:
        return this.refuse('404', `the fake has no ${route}`);
    }
  }

  private orderOut(row: SimOrder, withStop: boolean) {
    // In one-way mode an order keeps the side it was sent with (1 or 3) and says reduceOnly; hedge mode's closes are 2 and 4.
    const side = this.positionMode === 2 ? (row.side === 'buy' ? 1 : 3) : row.side === 'buy' ? (row.reduceOnly ? 2 : 1) : (row.reduceOnly ? 4 : 3);
    const out: Record<string, unknown> = {
      orderId: Number(row.id), symbol: this.symbolOf(row.instId), positionId: 0, price: row.price ? Number(plain(row.price)) : 0, vol: Number(plain(row.size)),
      leverage: this.sim.leverage.get(row.instId) ?? 20, side, category: 1, orderType: TYPES[row.type], dealAvgPrice: row.average ? Number(plain(row.average)) : 0,
      dealVol: Number(plain(row.filled)), orderMargin: 0, takerFee: 0, makerFee: 0, profit: 0, feeCurrency: 'USDT', openType: 1, state: STATES[row.state],
      externalOid: row.clientId ?? '', errorCode: 0, usedMargin: 0, createTime: row.createdAt, updateTime: row.updatedAt, reduceOnly: row.reduceOnly, positionMode: this.positionMode,
    };
    if (withStop) out.stopLossPrice = row.sl ? Number(plain(row.sl)) : 0;
    return out;
  }

  private stopOut(row: SimStop) {
    return {
      id: Number(row.id), orderId: row.parentId ? Number(row.parentId) : 0, symbol: this.symbolOf(row.instId), positionId: Number(this.positionIdOf(row.instId) ?? 0),
      stopLossPrice: Number(plain(row.trigger)), takeProfitPrice: 0, state: 1, triggerSide: 2, positionType: row.side === 'sell' ? 1 : 2,
      vol: row.size ? Number(plain(row.size)) : Number(plain(this.sim.held.get(row.instId)?.contracts.abs() ?? d(0))), realityVol: 0, placeOrderId: 0, errorCode: 0,
      version: 1, isFinished: 0, priceProtect: 0, profitTrend: 1, lossTrend: 1, createTime: row.createdAt, updateTime: row.updatedAt,
    };
  }

  private async createOrder(body: any): Promise<Answer> {
    for (const field of ['symbol', 'price', 'vol', 'side', 'type', 'openType']) {
      if (body[field] === undefined || body[field] === null) return this.refuse('600', `${field} cannot be empty`);
    }
    const instId = this.instOf(body.symbol);
    this.sim.spec(instId);
    if (![1, 2, 4].includes(body.type)) return this.refuse('600', `the fake does not model order type ${body.type}`);
    if (body.openType !== 1) return this.refuse('600', 'the fake models isolated margin only');
    if ((body.positionMode ?? 1) !== this.positionMode) return this.refuse('2052', 'The position mode of the order does not match the account\'s');
    if (!SIDES[body.side]) return this.refuse('600', 'side must be 1 to 4');
    if (body.reduceOnly !== undefined && this.positionMode !== 2) return this.refuse('600', 'reduceOnly is for one-way positions only');
    if (this.positionMode === 2 && (body.side === 2 || body.side === 4)) return this.refuse('2001', 'Order direction error');
    const how = this.positionMode === 2 ? { side: SIDES[body.side].side, reduceOnly: body.reduceOnly === true } : SIDES[body.side];
    if (typeof body.externalOid === 'string' && body.externalOid.length > 32) return this.refuse('2030', 'externalOid is too long');
    if (!how.reduceOnly) {
      const value = d(String(body.vol)).mul(this.sim.spec(instId).contractValue).mul(d(String(body.price)));
      if (value.lt(d(MIN_ORDER_USDT))) return this.refuse('7008', `Cannot be less than the minimum order amount ${MIN_ORDER_USDT} USDT`);
      if (!(Number(body.leverage) > 0)) return this.refuse('600', 'leverage cannot be empty');
      this.sim.setLeverage(instId, Number(body.leverage));
    }
    if (body.stopLossPrice !== undefined && body.lossTrend !== undefined && body.lossTrend !== 1) return this.refuse('600', 'the fake models lossTrend 1 (the last price) only');
    const type = body.type === 4 ? 'fok' : body.type === 2 ? 'post_only' : 'limit';
    const order = await this.sim.placeOrder({
      instId, side: how.side, type, price: d(String(body.price)), size: d(String(body.vol)), reduceOnly: how.reduceOnly,
      clientId: body.externalOid ?? null, sl: body.stopLossPrice ? d(String(body.stopLossPrice)) : null,
    });
    return this.ok({ orderId: order.id, ts: this.sim.now() });
  }

  private placeStop(body: any): Answer {
    const instId = [...this.sim.held.keys()].find(id => this.positionIdOf(id) === String(body.positionId));
    if (!instId) return this.refuse('2009', 'The position does not exist');
    if (Number(body.stopLossType ?? 0) !== 0) return this.refuse('600', 'the fake runs stop-losses at the market only');
    // One take-profit/stop-loss order per position.
    if (this.sim.liveStops(instId).length) return this.refuse('5005', 'Order failed as there is already a position TP/SL order');
    const held = this.sim.held.get(instId)!;
    const row = this.sim.placeStop({
      instId, side: held.contracts.gt(0) ? 'sell' : 'buy', trigger: d(String(body.stopLossPrice)), clientId: null, size: Number(body.volType) === 2 ? null : d(String(body.vol)),
    });
    return this.ok(Number(row.id));
  }

  private movePlan(body: any): Answer {
    const row = this.sim.liveStops().find(stop => stop.id === String(body.stopPlanOrderId));
    if (!row) return this.refuse('2040', 'The stop order does not exist');
    const trigger = d(String(body.stopLossPrice ?? 0));
    if (trigger.isZero()) {
      this.sim.cancelStop(row.id);
      return this.ok(null);
    }
    const price = this.sim.prices.get(row.instId)!;
    if (row.side === 'sell' ? trigger.gte(price) : trigger.lte(price)) return this.refuse('5002', 'The stop-loss price is past the last price');
    row.trigger = trigger;
    row.updatedAt = this.sim.now();
    return this.ok(null);
  }
}
