/**
 * A fake of Bybit's V5 REST API (category linear) for one sub-account, behind `fetch`, on the shared
 * simulated exchange (`../sim.ts`): the tests run the real client against it, signing and envelopes
 * included. It speaks Bybit's paths, field names, `retCode` envelope, cursors and error codes, and
 * checks every private call's signature.
 *
 * What it models of Bybit, from its documentation (prove it on Bybit's demo with the conformance
 * check before real money):
 * - orders sized in the coin (one contract is one coin, in steps of `qtyStep`);
 * - an entry's `stopLoss` with `tpslMode: Partial` becomes, as it fills, a `PartialStopLoss`
 *   conditional order for the quantity filled (`attachedStop: 'sized'`), its `parentOrderLinkId` the
 *   entry's id;
 * - a post-only order that would take is accepted, then cancelled;
 * - an orderLinkId is never taken twice (110072);
 * - an entry's stop can't be amended once it is partly filled (110059), and "0" removes it;
 * - closing the position cancels its stops (`Deactivated`);
 * - history leaves out cancelled orders unless asked for them by status (from 3 Dec 2026).
 * The fake takes only the conditional orders the client sends: reduce-only, close-on-trigger stops.
 */

import { createHmac } from 'node:crypto';
import { type Dec, ZERO, d, plain } from '../../decimal';
import { FailureQueue, type SimFailure, SimExchange, SimRefused, type SimOrder, type SimRefusal, type SimStop } from '../sim';

type Answer = { retCode: number; retMsg: string; result: unknown; retExtInfo: Record<string, never>; time: number };

/** The sim's refusals in Bybit's codes and words. */
const REFUSALS: Record<SimRefusal, [number, string]> = {
  'unknown-instrument': [10001, 'params error: symbol invalid'],
  'duplicate-client-id': [110072, 'OrderLinkedID is duplicate'],
  'bad-size': [10001, 'Qty invalid: not a whole number of qtyStep, or under minOrderQty'],
  'bad-price': [10001, 'Price invalid: not on the tickSize'],
  'reduce-only': [110017, 'Reduce-only rule not satisfied'],
  'would-flip': [110017, 'this fake does not flip a position'],
  margin: [110007, 'Available balance is insufficient'],
  'post-only-would-take': [110007, 'post-only order would take liquidity'],
  'no-position': [110017, 'orderQty will be truncated to zero'],
  'stop-past': [110093, 'expect Falling, but trigger_price >= current'],
  'stop-wrong-side': [110017, 'a stop must close the position'],
  'not-found': [110001, 'Order does not exist'],
  leverage: [10001, 'leverage invalid'],
  'busy-account': [110028, 'You have existing open orders, so the position mode cannot be switched'],
};

const DAY = 86_400_000;
/** Without `orderStatus`, Bybit's history leaves these out (from 3 Dec 2026). */
const HIDDEN_IN_HISTORY = new Set(['Cancelled', 'Rejected', 'Deactivated']);

let fakesMade = 0;

export interface FakeBybitKeys {
  key: string;
  secret: string;
}

export class FakeBybit {
  readonly sim: SimExchange;
  /** What `query-api` says about the key. */
  readOnly = 0;
  ips: string[] = ['203.0.113.7'];
  userID = 30_000_000 + ++fakesMade;
  isMaster = false;
  parentUid = '20000001';
  /** ISO time, or null: Bybit gives it only for a key bound to no IP. */
  expiredAt: string | null = null;
  permissions: Record<string, string[]> = { ContractTrade: ['Order', 'Position'], Spot: [], Wallet: [], Options: [], Derivatives: [], Exchange: [], NFT: [] };
  /** Every call, as "METHOD path". */
  calls: string[] = [];
  /** Every POST body, in order. */
  posts: { path: string; body: Record<string, unknown> }[] = [];
  /** The most rows a page holds whatever the limit asked: a test sets it low to make the client follow cursors. */
  pageCap = Number.POSITIVE_INFINITY;
  /** Symbols Bybit lists in `linear` that are not USDT perpetuals: the client leaves them out. */
  others = [
    { symbol: 'BTCPERP', baseCoin: 'BTC', quoteCoin: 'USDC', settleCoin: 'USDC', contractType: 'LinearPerpetual' },
    { symbol: 'BTCUSDT-26DEC26', baseCoin: 'BTC', quoteCoin: 'USDT', settleCoin: 'USDT', contractType: 'LinearFutures' },
  ];
  private readonly failures = new FailureQueue();

  constructor(
    readonly now: () => number = Date.now,
    private readonly keys: FakeBybitKeys = { key: 'test-key', secret: 'test-secret' }
  ) {
    this.sim = new SimExchange({ attachedStop: 'sized', postOnlyCross: 'cancel', clientIds: 'forever', idStart: 5_000_000 }, now);
    // Bybit sizes linear orders in the coin: a contract is one coin, in steps of qtyStep.
    this.sim.list('BTC-USDT', { contractValue: '1', lotSize: '0.001', minSize: '0.001', tickSize: '0.1', maxLeverage: 100 });
    this.sim.list('ETH-USDT', { contractValue: '1', lotSize: '0.01', minSize: '0.01', tickSize: '0.01', maxLeverage: 100 });
    this.sim.list('SOL-USDT', { contractValue: '1', lotSize: '0.1', minSize: '0.1', tickSize: '0.01', maxLeverage: 50 });
  }

  /** Moves the price: resting limits it crosses fill, stops it reaches run at the market. */
  setPrice(instId: string, price: string | Dec): void {
    this.sim.setPrice(instId, price);
  }

  /** The next call to `path` fails this way. */
  failNext(path: string, failure: SimFailure): void {
    this.failures.push(path, failure);
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    this.calls.push(`${method} ${path}`);
    const bodyText = init?.body ? String(init.body) : '';
    const body = (bodyText ? JSON.parse(bodyText) : {}) as Record<string, unknown>;
    if (method === 'POST') this.posts.push({ path, body });
    const query = Object.fromEntries(url.searchParams.entries());
    if (!path.startsWith('/v5/market/')) {
      const refusal = this.checkSigned(new Headers(init?.headers), method === 'POST' ? bodyText : url.search.slice(1));
      if (refusal) return this.json(refusal);
    }
    const failure = this.failures.take(path);
    if (failure?.kind === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    if (failure?.kind === 'status') return new Response('{}', { status: failure.status });
    if (failure?.kind === 'code') return this.json(this.refuse(Number(failure.code), failure.msg));
    let answer: Answer;
    try {
      answer = await this.route(method, path, query, body);
    } catch (error) {
      if (!(error instanceof SimRefused)) throw error;
      const [code, msg] = REFUSALS[error.why];
      answer = this.refuse(code, msg);
    }
    if (failure?.kind === 'lose-answer') throw Object.assign(new Error('connection reset'), { name: 'TypeError' });
    return this.json(answer);
  };

  /** Bybit's check of a private call: the key, the time window and the signature. */
  private checkSigned(headers: Headers, payload: string): Answer | null {
    const key = headers.get('X-BAPI-API-KEY');
    const timestamp = headers.get('X-BAPI-TIMESTAMP');
    const window = headers.get('X-BAPI-RECV-WINDOW') ?? '5000';
    const sign = headers.get('X-BAPI-SIGN');
    if (!key || !timestamp || !sign) return this.refuse(10004, 'error sign! the request is not signed');
    if (key !== this.keys.key) return this.refuse(10003, 'API key is invalid.');
    const ts = Number(timestamp);
    if (!(ts >= this.now() - Number(window) && ts < this.now() + 1000)) return this.refuse(10002, 'invalid request, please check your server timestamp or recv_window param');
    const expected = createHmac('sha256', this.keys.secret).update(`${timestamp}${key}${window}${payload}`).digest('hex');
    if (sign !== expected) return this.refuse(10004, 'error sign! origin_string[...]');
    return null;
  }

  private ok(result: unknown): Answer {
    return { retCode: 0, retMsg: 'OK', result, retExtInfo: {}, time: this.now() };
  }

  private refuse(retCode: number, retMsg: string, result: unknown = {}): Answer {
    return { retCode, retMsg, result, retExtInfo: {}, time: this.now() };
  }

  private json(value: unknown): Response {
    return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  private symbolOf(instId: string): string {
    return instId.replace('-', '');
  }

  private instIdOf(symbol: unknown): string {
    const text = String(symbol ?? '');
    return text.endsWith('USDT') ? `${text.slice(0, -4)}-USDT` : text;
  }

  /** One page of rows, Bybit's way: `limit` (capped), `cursor` the offset as text. */
  private paginate<T>(rows: T[], query: Record<string, string>, fallback: number, max: number): { list: T[]; nextPageCursor: string } {
    const limit = Math.min(Number(query.limit ?? fallback) || fallback, max, this.pageCap);
    const offset = Number(query.cursor ?? 0) || 0;
    const end = offset + limit;
    return { list: rows.slice(offset, end), nextPageCursor: end < rows.length ? String(end) : '' };
  }

  private async route(method: string, path: string, query: Record<string, string>, body: Record<string, unknown>): Promise<Answer> {
    const route = `${method} ${path}`;
    const category = method === 'GET' ? query.category : body.category;
    if (route !== 'GET /v5/user/query-api' && !route.startsWith('GET /v5/account/') && route !== 'POST /v5/account/set-margin-mode' && category !== 'linear') {
      return this.refuse(10001, 'params error: category invalid');
    }
    switch (route) {
      case 'GET /v5/market/instruments-info':
        return this.ok({ category: 'linear', ...this.paginate(this.instruments(), query, 500, 1000) });
      case 'GET /v5/market/tickers': {
        const instId = this.instIdOf(query.symbol);
        if (!this.sim.specs.has(instId)) return this.refuse(10001, 'Not supported symbols');
        const last = await this.sim.priceOf(instId);
        const book = this.sim.book(instId)!;
        return this.ok({ category: 'linear', list: [{ symbol: query.symbol, lastPrice: plain(last), bid1Price: plain(book.bid), ask1Price: plain(book.ask), markPrice: plain(last) }] });
      }
      case 'GET /v5/user/query-api':
        return this.ok({
          id: '1', note: 'fake', apiKey: this.keys.key, readOnly: this.readOnly, secret: '', permissions: this.permissions, ips: this.ips, type: 1,
          deadlineDay: this.expiredAt ? 30 : -1, expiredAt: this.expiredAt ?? '', createdAt: '2026-12-01T00:00:00Z', uta: 1, userID: this.userID,
          inviterID: 0, vipLevel: 'No VIP', mktMakerLevel: '0', affiliateID: 0, isMaster: this.isMaster, parentUid: this.isMaster ? '0' : this.parentUid,
        });
      case 'GET /v5/account/info':
        return this.ok({ unifiedMarginStatus: 5, marginMode: this.sim.isolated ? 'ISOLATED_MARGIN' : 'REGULAR_MARGIN', isMasterTrader: false, spotHedgingStatus: 'OFF', updatedTime: String(this.now()) });
      case 'GET /v5/account/wallet-balance':
        return query.accountType === 'UNIFIED' ? this.ok({ list: [this.wallet()] }) : this.refuse(10001, 'accountType only support UNIFIED');
      case 'POST /v5/account/set-margin-mode': {
        const isolated = body.setMarginMode === 'ISOLATED_MARGIN';
        if (isolated === this.sim.isolated) return this.ok({ reasons: [] });
        if (this.sim.held.size || this.sim.liveOrders().length) {
          return this.refuse(3400045, 'Set margin mode failed', { reasons: [{ reasonCode: '3400045', reasonMsg: 'positions or orders are open' }] });
        }
        this.sim.setModes({ isolated });
        return this.ok({ reasons: [] });
      }
      case 'GET /v5/position/list':
        return this.positionList(query);
      case 'POST /v5/position/switch-mode': {
        const oneWay = body.mode === 0;
        if (oneWay === this.sim.oneWay) return this.refuse(110025, 'Position mode is not modified');
        this.sim.setModes({ oneWay });
        return this.ok({});
      }
      case 'POST /v5/position/set-leverage': {
        if (body.buyLeverage !== body.sellLeverage) return this.refuse(10001, 'buyLeverage must be equal to sellLeverage in one-way mode');
        const instId = this.instIdOf(body.symbol);
        const leverage = Number(body.buyLeverage);
        if (this.sim.leverage.get(instId) === leverage) return this.refuse(110043, 'Set leverage not modified');
        this.sim.setLeverage(instId, leverage);
        return this.ok({});
      }
      case 'POST /v5/order/create':
        return this.create(body);
      case 'POST /v5/order/amend':
        return this.amend(body);
      case 'POST /v5/order/cancel':
        return this.cancel(body);
      case 'GET /v5/order/realtime':
        return this.realtime(query);
      case 'GET /v5/order/history':
        return this.history(query);
      case 'GET /v5/execution/list':
        return this.executions(query);
      default:
        return this.refuse(10017, `Route not found: the fake has no ${route}`);
    }
  }

  private instruments() {
    const listed = [...this.sim.specs].map(([instId, spec]) => ({
      symbol: this.symbolOf(instId), contractType: 'LinearPerpetual', status: 'Trading', baseCoin: instId.replace(/-USDT$/, ''), quoteCoin: 'USDT', settleCoin: 'USDT',
      priceScale: String(spec.tickSize.decimalPlaces()),
      leverageFilter: { minLeverage: '1', maxLeverage: spec.maxLeverage.toFixed(2), leverageStep: '0.01' },
      priceFilter: { minPrice: plain(spec.tickSize), maxPrice: '1999999.8', tickSize: plain(spec.tickSize) },
      lotSizeFilter: { maxOrderQty: '1190', maxMktOrderQty: '500', minOrderQty: plain(spec.minSize), qtyStep: plain(spec.lotSize), minNotionalValue: '5' },
    }));
    const others = this.others.map(other => ({
      ...other, status: 'Trading', priceScale: '2', leverageFilter: { minLeverage: '1', maxLeverage: '100.00', leverageStep: '0.01' },
      priceFilter: { minPrice: '0.5', maxPrice: '1999999', tickSize: '0.5' }, lotSizeFilter: { maxOrderQty: '100', minOrderQty: '0.001', qtyStep: '0.001', minNotionalValue: '5' },
    }));
    return [...listed, ...others];
  }

  private wallet() {
    let positionIM = ZERO;
    for (const held of this.sim.held.values()) positionIM = positionIM.plus(held.margin);
    const orderIM = this.sim.wallet.minus(this.sim.available()).minus(positionIM);
    const equity = this.sim.equity();
    return {
      accountType: 'UNIFIED', accountIMRate: '', accountMMRate: '', totalEquity: plain(equity), totalWalletBalance: plain(this.sim.wallet),
      coin: [{
        coin: 'USDT', equity: plain(equity), usdValue: plain(equity), walletBalance: plain(this.sim.wallet), locked: '0', bonus: '0',
        totalOrderIM: plain(orderIM), totalPositionIM: plain(positionIM), totalPositionMM: '0', unrealisedPnl: plain(equity.minus(this.sim.wallet)), cumRealisedPnl: '0',
      }],
    };
  }

  private positionOut(instId: string, positionIdx: number) {
    const held = this.sim.held.get(instId);
    const side = held ? (held.contracts.gt(0) ? 'Buy' : 'Sell') : '';
    const mine = held && (positionIdx === 0 || (positionIdx === 1) === held.contracts.gt(0));
    return {
      positionIdx, symbol: this.symbolOf(instId), side: mine ? side : '', size: mine ? plain(held!.contracts.abs()) : '0',
      avgPrice: mine ? plain(held!.entry) : '0', leverage: String(mine ? held!.leverage : (this.sim.leverage.get(instId) ?? 10)),
      markPrice: plain(this.sim.prices.get(instId) ?? ZERO), positionIM: mine ? plain(held!.margin) : '0',
      unrealisedPnl: mine ? plain(this.sim.unrealised(instId, held!)) : '0', positionStatus: 'Normal', stopLoss: '', takeProfit: '',
    };
  }

  /** By symbol: its rows whether held or not (one in one-way mode, two in hedge mode); by settleCoin: only what is held. */
  private positionList(query: Record<string, string>): Answer {
    const sides = this.sim.oneWay ? [0] : [1, 2];
    let rows;
    if (query.symbol) {
      const instId = this.instIdOf(query.symbol);
      if (!this.sim.specs.has(instId)) return this.refuse(10001, 'params error: symbol invalid');
      rows = sides.map(idx => this.positionOut(instId, idx));
    } else if (query.settleCoin === 'USDT') {
      rows = [...this.sim.held.keys()].flatMap(instId => sides.map(idx => this.positionOut(instId, idx))).filter(row => row.size !== '0');
    } else {
      return this.refuse(10001, 'symbol or settleCoin is required');
    }
    return this.ok({ category: 'linear', ...this.paginate(rows, query, 20, 200) });
  }

  private async create(body: Record<string, unknown>): Promise<Answer> {
    const instId = this.instIdOf(body.symbol);
    this.sim.spec(instId);
    const side = body.side === 'Buy' ? 'buy' : body.side === 'Sell' ? 'sell' : null;
    if (!side) return this.refuse(10001, 'params error: side invalid');
    if (this.sim.oneWay && body.positionIdx !== 0) return this.refuse(10001, 'position idx not match position mode');
    if (!body.qty || !d(String(body.qty)).gt(0)) return this.refuse(10001, 'Qty invalid');
    const clientId = typeof body.orderLinkId === 'string' && body.orderLinkId ? body.orderLinkId : null;
    if (clientId && clientId.length > 36) return this.refuse(10001, 'orderLinkId is too long');
    if (body.triggerPrice !== undefined) {
      if (body.reduceOnly !== true || body.closeOnTrigger !== true || body.orderType !== 'Market') return this.refuse(10001, 'the fake takes only reduce-only, close-on-trigger market stops');
      const trigger = d(String(body.triggerPrice));
      const last = await this.sim.priceOf(instId);
      if (body.triggerDirection === 1 && trigger.lte(last)) return this.refuse(110092, `expect Rising, but trigger_price[${plain(trigger)}] <= current[${plain(last)}]`);
      if (body.triggerDirection === 2 && trigger.gte(last)) return this.refuse(110093, `expect Falling, but trigger_price[${plain(trigger)}] >= current[${plain(last)}]`);
      const stop = this.sim.placeStop({ instId, side, trigger, clientId, size: d(String(body.qty)) });
      return this.ok({ orderId: stop.id, orderLinkId: stop.clientId ?? '' });
    }
    if (body.orderType !== 'Limit' && body.orderType !== 'Market') return this.refuse(10001, 'params error: orderType invalid');
    if (body.reduceOnly === true && (body.stopLoss !== undefined || body.takeProfit !== undefined)) return this.refuse(10001, 'TP/SL cannot be set on a reduce-only order');
    if (body.stopLoss !== undefined && body.tpslMode !== 'Partial') return this.refuse(10001, 'the fake models tpslMode Partial only');
    const order = await this.sim.placeOrder({
      instId, side, type: body.orderType === 'Market' ? 'market' : body.timeInForce === 'PostOnly' ? 'post_only' : 'limit',
      price: body.price ? d(String(body.price)) : null, size: d(String(body.qty)), reduceOnly: body.reduceOnly === true, clientId,
      sl: body.stopLoss ? d(String(body.stopLoss)) : null,
    });
    return this.ok({ orderId: order.id, orderLinkId: order.clientId ?? '' });
  }

  private live(order: SimOrder): boolean {
    return order.state === 'open' || order.state === 'partially_filled';
  }

  private amend(body: Record<string, unknown>): Answer {
    const order = this.sim.orders.find(row => this.live(row) && (row.id === body.orderId || (body.orderLinkId !== undefined && row.clientId === body.orderLinkId)));
    if (!order) return this.refuse(110001, 'Order does not exist');
    if (body.stopLoss === undefined) return this.refuse(10001, 'the fake amends only stopLoss');
    if (order.filled.gt(0)) return this.refuse(110059, 'Not allowed to modify the TP/SL of a partially filled open order');
    // Bybit's "0" removes the stop: modelled, so a test can show the client never sends it.
    if (body.stopLoss === '0') order.sl = null;
    else this.sim.amendStop(order.id, d(String(body.stopLoss)));
    return this.ok({ orderId: order.id, orderLinkId: order.clientId ?? '' });
  }

  private cancel(body: Record<string, unknown>): Answer {
    const order = this.sim.liveOrders().find(row => row.id === body.orderId);
    if (order) {
      this.sim.cancelOrder(order.id);
      return this.ok({ orderId: order.id, orderLinkId: order.clientId ?? '' });
    }
    const stop = this.sim.liveStops().find(row => row.id === body.orderId);
    if (stop) {
      this.sim.cancelStop(stop.id);
      return this.ok({ orderId: stop.id, orderLinkId: stop.clientId ?? '' });
    }
    const known = this.sim.orders.some(row => row.id === body.orderId) || this.sim.stopRows.some(row => row.id === body.orderId);
    return known ? this.refuse(110008, 'The order has been completed or cancelled.') : this.refuse(110001, 'Order does not exist');
  }

  private orderOut(order: SimOrder) {
    const status = order.state === 'open' ? 'New' : order.state === 'partially_filled' ? 'PartiallyFilled' : order.state === 'filled' ? 'Filled' : order.filled.gt(0) ? 'PartiallyFilledCanceled' : 'Cancelled';
    return {
      orderId: order.id, orderLinkId: order.clientId ?? '', parentOrderLinkId: '', symbol: this.symbolOf(order.instId), side: order.side === 'buy' ? 'Buy' : 'Sell',
      orderType: order.type === 'market' ? 'Market' : 'Limit', timeInForce: order.type === 'post_only' ? 'PostOnly' : order.type === 'market' ? 'IOC' : 'GTC',
      price: order.price ? plain(order.price) : '0', qty: plain(order.size), cumExecQty: plain(order.filled), leavesQty: plain(this.live(order) ? order.size.minus(order.filled) : ZERO),
      avgPrice: order.average ? plain(order.average) : '', orderStatus: status, stopOrderType: '', triggerPrice: '0', triggerDirection: 0, triggerBy: '',
      reduceOnly: order.reduceOnly, closeOnTrigger: false, positionIdx: 0, stopLoss: order.sl ? plain(order.sl) : '', takeProfit: '',
      tpslMode: order.sl ? 'Partial' : '', slTriggerBy: order.sl ? 'LastPrice' : '', slOrderType: order.sl ? 'Market' : '',
      createdTime: String(order.createdAt), updatedTime: String(order.updatedAt),
    };
  }

  private stopOut(stop: SimStop) {
    const parent = stop.parentId ? this.sim.findOrder(stop.parentId) : undefined;
    return {
      orderId: stop.id, orderLinkId: stop.clientId ?? '', parentOrderLinkId: parent?.clientId ?? '', symbol: this.symbolOf(stop.instId), side: stop.side === 'buy' ? 'Buy' : 'Sell',
      orderType: 'Market', timeInForce: 'IOC', price: '0', qty: stop.size ? plain(stop.size) : '0', cumExecQty: '0', leavesQty: stop.size ? plain(stop.size) : '0', avgPrice: '',
      orderStatus: stop.state === 'open' ? 'Untriggered' : stop.state === 'triggered' ? 'Triggered' : 'Deactivated',
      stopOrderType: stop.parentId ? 'PartialStopLoss' : 'Stop', triggerPrice: plain(stop.trigger), triggerDirection: stop.side === 'sell' ? 2 : 1, triggerBy: 'LastPrice',
      reduceOnly: true, closeOnTrigger: true, positionIdx: 0, stopLoss: '', takeProfit: '', tpslMode: stop.parentId ? 'Partial' : '',
      createdTime: String(stop.createdAt), updatedTime: String(stop.updatedAt),
    };
  }

  /** Orders and conditional orders, newest first, as `orderFilter` asks (both when it isn't given). */
  private rows(query: Record<string, string>) {
    const instId = query.symbol ? this.instIdOf(query.symbol) : null;
    const orders = query.orderFilter === 'StopOrder' ? [] : this.sim.orders.map(order => ({ at: order.createdAt, row: this.orderOut(order) }));
    const stops = query.orderFilter === 'Order' ? [] : this.sim.stopRows.map(stop => ({ at: stop.createdAt, row: this.stopOut(stop) }));
    return [...orders, ...stops]
      .filter(({ row }) => (!instId || row.symbol === query.symbol) && (!query.orderId || row.orderId === query.orderId) && (!query.orderLinkId || row.orderLinkId === query.orderLinkId))
      .sort((a, b) => b.at - a.at || Number(b.row.orderId) - Number(a.row.orderId))
      .map(({ row }) => row);
  }

  private realtime(query: Record<string, string>): Answer {
    if (!query.symbol && !query.settleCoin && !query.baseCoin) return this.refuse(10001, 'symbol, baseCoin or settleCoin is required');
    const open = new Set(['New', 'PartiallyFilled', 'Untriggered']);
    const byId = Boolean(query.orderId || query.orderLinkId);
    const rows = this.rows(query).filter(row => byId || (query.openOnly === '1' ? !open.has(row.orderStatus) : open.has(row.orderStatus)));
    return this.ok({ category: 'linear', ...this.paginate(rows, query, 20, 50) });
  }

  private history(query: Record<string, string>): Answer {
    const asked = query.orderStatus ? new Set(query.orderStatus.split(',')) : null;
    const rows = this.rows(query).filter(row => !['New', 'PartiallyFilled', 'Untriggered'].includes(row.orderStatus) && (asked ? asked.has(row.orderStatus) : !HIDDEN_IN_HISTORY.has(row.orderStatus)));
    return this.ok({ category: 'linear', ...this.paginate(rows, query, 20, 50) });
  }

  /** Fills, newest first, in Bybit's 7-day window: from startTime, up to endTime, or the last 7 days. */
  private executions(query: Record<string, string>): Answer {
    const start = query.startTime ? Number(query.startTime) : null;
    const end = query.endTime ? Number(query.endTime) : null;
    const from = start ?? (end !== null ? end - 7 * DAY : this.now() - 7 * DAY);
    const to = end ?? (start !== null ? start + 7 * DAY : this.now());
    const rows = this.sim.fillRows
      .filter(fill => fill.at >= from && fill.at <= to && (!query.symbol || this.symbolOf(fill.instId) === query.symbol) && (!query.orderLinkId || fill.clientId === query.orderLinkId))
      .slice()
      .reverse()
      .map(fill => {
        const order = this.sim.findOrder(fill.orderId);
        return {
          symbol: this.symbolOf(fill.instId), orderId: fill.orderId, orderLinkId: fill.clientId ?? '', side: fill.side === 'buy' ? 'Buy' : 'Sell',
          orderPrice: order?.price ? plain(order.price) : '0', orderQty: order ? plain(order.size) : '0', leavesQty: '0', orderType: order?.type === 'market' ? 'Market' : 'Limit',
          stopOrderType: '', execFee: plain(fill.fee), execId: fill.tradeId, execPrice: plain(fill.price), execQty: plain(fill.size), execType: 'Trade',
          execValue: plain(fill.price.mul(fill.size)), execTime: String(fill.at), feeCurrency: 'USDT', isMaker: fill.maker, feeRate: fill.maker ? '0.0002' : '0.00055', closedSize: '0',
        };
      });
    return this.ok({ category: 'linear', ...this.paginate(rows, query, 50, 100) });
  }
}
