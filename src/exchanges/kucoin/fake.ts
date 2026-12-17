/**
 * A fake of KuCoin's UTA REST API (version 2, futures) for one sub-account, behind `fetch`, on the
 * shared simulated exchange (`../sim.ts`): the tests run the real client against it, signing and
 * envelopes included. It checks the KC-API headers and the version-3 signature against its test key,
 * and answers with KuCoin's paths, field names, `{ code: "200000", data }` envelope and error codes.
 *
 * What it models from KuCoin's docs, to be proved on KuCoin itself with the conformance check:
 * - an entry's attached stop-loss (`slTriggerPrice`) becomes, once the entry fills, a conditional
 *   reduce-only market order of KuCoin's own, sized to what filled and without our clientOid (the
 *   UTA order WebSocket's "FUTURES - Stop Loss Order" example), growing with each partial fill;
 * - a post-only order that would take is accepted, then cancelled (cancel reason POST_ONLY);
 * - a clientOid used once is refused for good (116151);
 * - the margin mode is per contract, and an order's `marginMode` must match it (116218);
 * - an amend moves the entry's stop and keeps the order's id and clientOid;
 * - fills come without the clientOid (`""`, as in the docs' example), and a cancelled order that never
 *   filled is found by `order/detail` for 2 hours only.
 */

import { createHmac } from 'node:crypto';
import { d, plain } from '../../decimal';
import { FailureQueue, type SimFailure, SimExchange, type SimOrder, type SimRefusal, SimRefused, type SimSide, type SimStop } from '../sim';

const ok = (data: unknown) => ({ code: '200000', data });
const refuse = (code: string, msg: string) => ({ code, msg });

/** The fake's own names, written apart from the client's so a mistake in either shows. */
const toSymbol = (instId: string): string => {
  const coin = instId.replace(/-USDT$/, '');
  return `${coin === 'BTC' ? 'XBT' : coin}USDTM`;
};
const toInstId = (symbol: unknown): string | null => {
  const match = typeof symbol === 'string' ? /^([A-Z0-9]+)USDTM$/.exec(symbol) : null;
  return match ? `${match[1] === 'XBT' ? 'BTC' : match[1]}-USDT` : null;
};

const REFUSALS: Record<SimRefusal, [string, string]> = {
  'unknown-instrument': ['116403', 'Trading pair not found.'],
  'duplicate-client-id': ['116151', 'Client order ID already exists.'],
  'bad-size': ['110184', 'The quantity is below the minimum requirement.'],
  'bad-price': ['110156', 'Invalid price tick size.'],
  'reduce-only': ['116182', 'No positions available to close/reduce.'],
  'would-flip': ['116401', 'Invalid position. (this fake does not flip a position)'],
  margin: ['116150', 'Insufficient available margin.'],
  'post-only-would-take': ['110157', 'Post-only order would take liquidity.'],
  'no-position': ['116182', 'No positions available to close/reduce.'],
  'stop-past': ['110114', 'Invalid trigger price.'],
  'stop-wrong-side': ['110114', 'Invalid trigger price.'],
  'not-found': ['110179', 'Order not found.'],
  leverage: ['111009', 'Leverage cannot be greater than the maximum.'],
  'busy-account': ['116401', 'Invalid position. (the margin mode cannot change while positions or orders are open)'],
};

const HOUR = 3_600_000;
const AMENDABLE = new Set(['symbol', 'orderId', 'clientOid', 'slTriggerPrice', 'slTriggerPriceType']);

let fakesMade = 0;

export class FakeKucoin extends SimExchange {
  /** Every call, as "METHOD path". */
  calls: string[] = [];
  /** Every POST, its body as parsed and as sent. */
  posts: { path: string; body: Record<string, unknown>; text: string }[] = [];
  /** Per call, whether it carried a KC-API-KEY header. */
  keyed: boolean[] = [];
  /** What `GET /api/ua/v2/user/api-key` says. */
  uid = 300_000_000 + ++fakesMade;
  parentUid: number | null = 200_000_001;
  isMaster = false;
  permission = 'General,Unified';
  ipWhitelist: string | null = '203.0.113.7';
  expiredAt: number | null = null;
  accountMode: 'UNIFIED' | 'CLASSIC' = 'UNIFIED';
  /** The margin mode per contract (KuCoin's symbol); a contract not here is isolated. */
  marginModes = new Map<string, 'ISOLATED' | 'CROSS'>();
  /** A conditional order's trigger direction when it is not its stop-loss direction (a take-profit placed by hand). */
  directions = new Map<string, 'UP' | 'DOWN'>();
  /** KuCoin's fills come without the clientOid ("" in the docs' example); true to send it. */
  fillsCarryClientOid = false;
  private readonly failures = new FailureQueue();

  constructor(
    readonly credentials = { key: 'test-key', secret: 'test-secret', passphrase: 'test-pass' },
    now: () => number = Date.now
  ) {
    super({ attachedStop: 'sized', postOnlyCross: 'cancel', clientIds: 'forever', idStart: 4_000_000_000_000 }, now);
    this.list('DOGE-USDT', { contractValue: '100', lotSize: '1', minSize: '1', tickSize: '0.00001', maxLeverage: 75 });
  }

  /** The next call to `path` fails this way. */
  failNext(path: string, failure: SimFailure): void {
    this.failures.push(path, failure);
  }

  modeOf(symbol: string): 'ISOLATED' | 'CROSS' {
    return this.marginModes.get(symbol) ?? 'ISOLATED';
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    this.calls.push(`${method} ${path}`);
    const text = init?.body ? String(init.body) : '';
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (method === 'POST') this.posts.push({ path, body, text });
    const headers = (init?.headers ?? {}) as Record<string, string>;
    this.keyed.push(Boolean(headers['KC-API-KEY']));
    if (!path.startsWith('/api/ua/v2/market/')) {
      const refusal = this.checkAuth(method, `${path}${url.search}`, text, headers);
      if (refusal) return this.json(refusal, 401);
    }
    const failure = this.failures.take(path);
    if (failure?.kind === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    if (failure?.kind === 'status') return new Response('{}', { status: failure.status });
    if (failure?.kind === 'code') return this.json(refuse(failure.code, failure.msg), /^4000/.test(failure.code) ? 401 : /^429/.test(failure.code) ? 429 : 200);
    let answer: unknown;
    try {
      answer = await this.route(method, path, Object.fromEntries(url.searchParams.entries()), body);
    } catch (error) {
      if (!(error instanceof SimRefused)) throw error;
      answer = refuse(...REFUSALS[error.why]);
    }
    if (failure?.kind === 'lose-answer') throw Object.assign(new Error('connection reset'), { name: 'TypeError' });
    return this.json(answer);
  };

  private json(value: unknown, status = 200): Response {
    return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  }

  /** KuCoin's version-3 signature, checked as KuCoin documents it. */
  private checkAuth(method: string, pathWithQuery: string, text: string, h: Record<string, string>): { code: string; msg: string } | null {
    if (!h['KC-API-KEY'] || !h['KC-API-SIGN'] || !h['KC-API-TIMESTAMP'] || !h['KC-API-PASSPHRASE']) return refuse('400001', 'Please check the header of your request for KC-API-KEY, KC-API-SIGN, KC-API-TIMESTAMP, KC-API-PASSPHRASE');
    if (h['KC-API-KEY-VERSION'] !== '3') return refuse('400009', 'Invalid KC-API-KEY-VERSION');
    if (h['KC-API-KEY'] !== this.credentials.key) return refuse('400003', 'KC-API-KEY not exists');
    if (!/^\d{13}$/.test(h['KC-API-TIMESTAMP'])) return refuse('400002', 'KC-API-TIMESTAMP Invalid');
    const hmac = (data: string) => createHmac('sha256', this.credentials.secret).update(data).digest('base64');
    if (h['KC-API-PASSPHRASE'] !== hmac(this.credentials.passphrase)) return refuse('400004', 'Invalid KC-API-PASSPHRASE');
    if (h['KC-API-SIGN'] !== hmac(`${h['KC-API-TIMESTAMP']}${method}${pathWithQuery}${text}`)) return refuse('400005', 'Invalid KC-API-SIGN');
    return null;
  }

  private ts(): number {
    return this.now() * 1_000_000;
  }

  private async route(method: string, path: string, q: Record<string, string>, body: Record<string, any>): Promise<unknown> {
    const route = `${method} ${path}`;
    switch (route) {
      case 'GET /api/ua/v2/market/instrument': {
        if (q.tradeType !== 'FUTURES') return refuse('400100', 'tradeType is required');
        const list: Record<string, unknown>[] = [...this.specs].filter(([instId]) => !q.symbol || toSymbol(instId) === q.symbol).map(([instId, spec]) => ({
          symbol: toSymbol(instId), name: toSymbol(instId), baseCurrency: toSymbol(instId).replace(/USDTM$/, ''), quoteCurrency: 'USDT', settlementCurrency: 'USDT',
          isInverse: false, unitSize: plain(spec.contractValue), lotSize: plain(spec.lotSize), tickSize: plain(spec.tickSize), maxLeverage: String(spec.maxLeverage),
          tradingStatus: 'Open', marketStage: 'NORMAL', expiryTime: null,
        }));
        // KuCoin lists its coin-margined and USDC contracts too: the client leaves them out.
        if (!q.symbol) list.push({ symbol: 'XBTUSDM', name: 'XBTUSDM', baseCurrency: 'XBT', quoteCurrency: 'USD', settlementCurrency: 'XBT', isInverse: true, unitSize: '1', lotSize: '1', tickSize: '0.1', maxLeverage: '100', tradingStatus: 'Open', marketStage: 'NORMAL', expiryTime: null });
        return ok({ tradeType: 'FUTURES', list });
      }
      case 'GET /api/ua/v2/market/ticker': {
        const instId = toInstId(q.symbol);
        if (!instId || !this.specs.has(instId)) return ok({ tradeType: 'FUTURES', ts: this.ts(), list: [] });
        await this.priceOf(instId);
        const book = this.book(instId)!;
        return ok({ tradeType: 'FUTURES', ts: this.ts(), list: [{ symbol: q.symbol, lastPrice: plain(book.last), bestBidPrice: plain(book.bid), bestBidSize: '10', bestAskPrice: plain(book.ask), bestAskSize: '10', markPrice: plain(book.last) }] });
      }
      case 'GET /api/ua/v2/user/api-key':
        return ok({
          uid: this.uid, parentUid: this.isMaster ? '' : this.parentUid, isMaster: this.isMaster, subName: this.isMaster ? undefined : 'trader', remark: 'fake', apiKey: '********', apiVersion: 3,
          permission: this.permission, ...(this.ipWhitelist === null ? {} : { ipWhitelist: this.ipWhitelist }), createdAt: 1_765_000_000_000, expiredAt: this.expiredAt,
          region: 'ID', kycStatus: 1, siteType: 'global', thirdPartyApp: '',
        });
      case 'GET /api/ua/v2/account/mode':
        return ok({ selfAccountMode: this.accountMode, unifiedSubAccount: [], classicSubAccount: [] });
      case 'GET /api/ua/v2/unified/account/overview':
        return ok({ accountType: 'UNIFIED', riskRatio: '0', equity: plain(this.equity()), liability: '0', availableMargin: plain(this.available()), adjustedEquity: plain(this.equity()), im: '0', mm: '0' });
      case 'GET /api/ua/v2/unified/account/balance':
        return ok({
          accountType: 'UNIFIED', ts: this.now(),
          accounts: [{ currencies: [{ currency: 'USDT', equity: plain(this.equity()), hold: '0', balance: plain(this.wallet), available: plain(this.available()), liability: '0', potentialBorrow: '0', collateralStatus: '1' }] }],
        });
      case 'GET /api/ua/v2/unified/position/margin-mode':
        return ok({ ts: this.now(), items: [...this.specs.keys()].map(toSymbol).filter(symbol => !q.symbol || symbol === q.symbol).map(symbol => ({ symbol, marginMode: this.modeOf(symbol) })) });
      case 'POST /api/ua/v2/unified/position/margin-mode': {
        const items = String(body.symbol ?? '').split(',').map(symbol => {
          const instId = toInstId(symbol);
          if (!instId || !this.specs.has(instId)) return { symbol, marginMode: this.modeOf(symbol), code: '116403', msg: 'Trading pair not found.' };
          if (body.marginMode !== 'ISOLATED' && body.marginMode !== 'CROSS') return { symbol, marginMode: this.modeOf(symbol), code: '140110', msg: 'Invalid margin mode.' };
          if (this.held.has(instId) || this.liveOrders(instId).length) return { symbol, marginMode: this.modeOf(symbol), code: REFUSALS['busy-account'][0], msg: REFUSALS['busy-account'][1] };
          this.marginModes.set(symbol, body.marginMode);
          return { symbol, marginMode: body.marginMode, code: '200000', msg: 'success' };
        });
        return ok({ ts: this.now(), items });
      }
      case 'POST /api/ua/v2/unified/account/modify-leverage': {
        const instId = toInstId(body.symbol);
        if (!instId) throw new SimRefused('unknown-instrument', 'no such contract');
        this.setLeverage(instId, Number(body.leverage));
        return ok({ code: '200000', leverage: Number(body.leverage).toFixed(2) });
      }
      case 'GET /api/ua/v2/unified/position/open-list':
        return ok([...this.held].filter(([instId]) => !q.symbol || toSymbol(instId) === q.symbol).map(([instId, held]) => ({
          symbol: toSymbol(instId), id: `pos-${instId}`, marginMode: this.modeOf(toSymbol(instId)), size: plain(held.contracts), entryPrice: plain(held.entry),
          leverage: String(held.leverage), positionMargin: plain(held.margin), markPrice: plain(this.prices.get(instId) ?? held.entry),
          unrealizedPnL: plain(this.unrealised(instId, held)), creationTime: this.ts(), updateTime: this.ts(),
        })));
      case 'POST /api/ua/v2/unified/order/place':
        return this.place(body);
      case 'POST /api/ua/v2/unified/order/amend': {
        const extra = Object.keys(body).filter(key => !AMENDABLE.has(key));
        if (extra.length) return refuse('400100', `this fake amends only the stop, not ${extra.join(', ')}`);
        const instId = toInstId(body.symbol);
        const order = body.orderId ? this.findOrder(String(body.orderId)) : body.clientOid ? this.findByClientId(String(body.clientOid)) : undefined;
        if (!order || order.instId !== instId) return refuse('110179', 'Order not found.');
        if (body.slTriggerPrice === undefined || body.slTriggerPrice === null || body.slTriggerPrice === '') return refuse('110111', 'Stop-loss trigger price is required.');
        const amended = this.amendStop(order.id, d(String(body.slTriggerPrice)));
        return ok({ tradeType: 'FUTURES', orderId: amended.id, clientOid: amended.clientId ?? '', ts: this.ts() });
      }
      case 'POST /api/ua/v2/unified/order/cancel': {
        if (body.tradeType !== 'FUTURES' || !body.symbol) return refuse('400100', 'tradeType and symbol are required');
        const instId = toInstId(body.symbol) ?? '';
        const id = body.orderId ? String(body.orderId) : body.clientOid ? this.findByClientId(String(body.clientOid))?.id : undefined;
        const order = id ? this.liveOrders(instId).find(row => row.id === id) : undefined;
        if (order) {
          this.cancelOrder(order.id);
          return ok({ tradeType: 'FUTURES', orderId: order.id, clientOid: order.clientId ?? '', ts: this.ts() });
        }
        const stop = id ? this.liveStops(instId).find(row => row.id === id) : undefined;
        if (stop) {
          this.cancelStop(stop.id);
          return ok({ tradeType: 'FUTURES', orderId: stop.id, clientOid: stop.clientId ?? '', ts: this.ts() });
        }
        return refuse('110179', 'Order not found.');
      }
      case 'GET /api/ua/v2/unified/order/open-list': {
        if (q.tradeType !== 'FUTURES') return refuse('400100', 'tradeType is required');
        const instId = q.symbol ? (toInstId(q.symbol) ?? '-') : undefined;
        const items = (q.orderFilter ?? 'NORMAL') === 'ADVANCED'
          ? this.liveStops(instId).map(row => this.stopOut(row))
          : this.liveOrders(instId).filter(row => row.type !== 'market').map(row => this.orderOut(row));
        const pageSize = Number(q.pageSize ?? 50);
        return ok({ pageNumber: 1, pageSize, totalNum: items.length, totalPage: 1, tradeType: 'FUTURES', nextCursor: '', items: items.slice(0, pageSize) });
      }
      case 'GET /api/ua/v2/unified/order/detail': {
        if (q.tradeType !== 'FUTURES' || !q.symbol) return refuse('400100', 'tradeType and symbol are required');
        const order = q.orderId ? this.findOrder(q.orderId) : q.clientOid ? this.findByClientId(q.clientOid) : undefined;
        const kept = order && order.instId === toInstId(q.symbol) && !this.forgotten(order);
        if (!kept) return q.orderId ? refuse('110179', 'Order not found.') : refuse('116102', 'Client order ID not found.');
        return ok(this.orderOut(order));
      }
      case 'GET /api/ua/v2/unified/order/execution': {
        if (q.tradeType !== 'FUTURES') return refuse('400100', 'tradeType is required');
        const since = q.startAt ? Number(q.startAt) : this.now() - 7 * 24 * HOUR;
        const rows = this.fillRows.filter(row => row.at >= since && (!q.symbol || toSymbol(row.instId) === q.symbol)).slice().reverse().slice(0, Number(q.pageSize ?? 50));
        return ok({
          lastId: rows.at(-1)?.tradeId ?? null, tradeType: 'FUTURES',
          items: rows.map(row => {
            const order = this.findOrder(row.orderId);
            return {
              tradeType: 'FUTURES', orderId: row.orderId, symbol: toSymbol(row.instId), orderType: order?.type === 'market' ? 'MARKET' : 'LIMIT', side: row.side.toUpperCase(),
              tradeId: row.tradeId, size: plain(row.size), price: plain(row.price), value: plain(row.price.mul(row.size).mul(this.spec(row.instId).contractValue)),
              executionTime: row.at * 1_000_000, fee: plain(row.fee), feeCurrency: 'USDT', tax: '', liquidityRole: row.maker ? 'MAKER' : 'TAKER', fillType: 'NORMAL',
              marginMode: this.modeOf(toSymbol(row.instId)), clientOid: this.fillsCarryClientOid ? (row.clientId ?? '') : '', fillPnl: '0',
            };
          }),
        });
      }
      default:
        return refuse('404', `the fake has no ${route}`);
    }
  }

  /** `order/detail` keeps a cancelled order that never filled for 2 hours, one with fills for 7 days. */
  private forgotten(order: SimOrder): boolean {
    const age = this.now() - order.updatedAt;
    if (order.state === 'canceled' && order.filled.isZero()) return age > 2 * HOUR;
    return (order.state === 'filled' || order.state === 'canceled') && age > 168 * HOUR;
  }

  private async place(body: Record<string, any>): Promise<unknown> {
    for (const field of ['tradeType', 'symbol', 'side', 'orderType', 'size']) {
      if (body[field] === undefined || body[field] === '') return refuse('400100', `${field} is required`);
    }
    if (body.tradeType !== 'FUTURES') return refuse('400100', 'this fake trades FUTURES only');
    if (!body.clientOid) return refuse('110104', 'The clientOid parameter cannot be empty.');
    if (body.sizeUnit !== 'UNIT') return refuse('110131', 'The sizeUnit does not exist.');
    if (body.closeOrder !== undefined) return refuse('400100', 'this fake never closes with closeOrder');
    const instId = toInstId(body.symbol);
    if (!instId) throw new SimRefused('unknown-instrument', 'no such contract');
    this.spec(instId);
    const side: SimSide | null = body.side === 'BUY' ? 'buy' : body.side === 'SELL' ? 'sell' : null;
    if (!side) return refuse('400100', 'side must be BUY or SELL');
    if ((body.marginMode ?? 'CROSS') !== this.modeOf(body.symbol)) return refuse('116218', 'The margin mode does not match the current setting.');
    if (body.triggerPrice !== undefined || body.triggerDirection !== undefined) {
      if (body.slTriggerPrice !== undefined || body.tpTriggerPrice !== undefined) return refuse('400100', 'a conditional order cannot carry TP or SL');
      if (body.orderType !== 'MARKET' || body.reduceOnly !== true) return refuse('400100', 'this fake takes a conditional order only as a reduce-only market stop');
      if (body.triggerDirection !== (side === 'sell' ? 'DOWN' : 'UP')) return refuse('400100', 'this fake takes only stop-loss triggers');
      const stop = this.placeStop({ instId, side, trigger: d(body.triggerPrice), clientId: body.clientOid, size: d(body.size) });
      return ok({ tradeType: 'FUTURES', orderId: stop.id, clientOid: stop.clientId, ts: this.ts() });
    }
    if (body.orderType !== 'LIMIT' && body.orderType !== 'MARKET') return refuse('400100', 'orderType must be LIMIT or MARKET');
    if (body.orderType === 'LIMIT' && !body.price) return refuse('400100', 'price is required');
    const order = await this.placeOrder({
      instId, side, type: body.orderType === 'MARKET' ? 'market' : body.postOnly === true ? 'post_only' : 'limit', price: body.price ? d(body.price) : null,
      size: d(body.size), reduceOnly: body.reduceOnly === true, clientId: body.clientOid, sl: body.slTriggerPrice ? d(body.slTriggerPrice) : null,
    });
    return ok({ tradeType: 'FUTURES', orderId: order.id, clientOid: order.clientId, ts: this.ts() });
  }

  private orderOut(row: SimOrder) {
    const status = row.state === 'open' ? 2 : row.state === 'partially_filled' ? 4 : row.state === 'filled' ? 3 : row.filled.isZero() ? 5 : 6;
    return {
      tradeType: 'FUTURES', orderId: row.id, clientOid: row.clientId ?? '', symbol: toSymbol(row.instId), side: row.side.toUpperCase(), positionSide: 'BOTH',
      orderType: row.type === 'market' ? 'MARKET' : 'LIMIT', postOnly: row.type === 'post_only', price: row.price ? plain(row.price) : '', size: plain(row.size), sizeUnit: 'UNIT',
      filledSize: plain(row.filled), avgPrice: row.average ? plain(row.average) : '0', reduceOnly: row.reduceOnly, marginMode: this.modeOf(toSymbol(row.instId)), timeInForce: 'GTC',
      status, triggerDirection: '', triggerPrice: '', triggerPriceType: '', tpTriggerPrice: '', tpTriggerPriceType: '',
      slTriggerPrice: row.sl ? plain(row.sl) : '', slTriggerPriceType: row.sl ? 'TP' : '', triggerOrderId: '', cancelSize: row.state === 'canceled' ? plain(row.size.minus(row.filled)) : '0',
      orderTime: row.createdAt * 1_000_000, updatedTime: row.updatedAt * 1_000_000,
    };
  }

  private stopOut(row: SimStop) {
    const held = this.held.get(row.instId);
    return {
      tradeType: 'FUTURES', orderId: row.id, clientOid: row.clientId ?? '', symbol: toSymbol(row.instId), side: row.side.toUpperCase(), positionSide: 'BOTH',
      orderType: 'MARKET', postOnly: false, price: '', size: plain(row.size ?? held?.contracts.abs() ?? d(0)), sizeUnit: 'UNIT', filledSize: '0', avgPrice: '0',
      reduceOnly: true, marginMode: this.modeOf(toSymbol(row.instId)), timeInForce: 'GTC', status: 0,
      triggerDirection: this.directions.get(row.id) ?? (row.side === 'sell' ? 'DOWN' : 'UP'), triggerPrice: plain(row.trigger), triggerPriceType: 'TP',
      tpTriggerPrice: '', slTriggerPrice: '', triggerOrderId: row.parentId ?? '', orderTime: row.createdAt * 1_000_000, updatedTime: row.updatedAt * 1_000_000,
    };
  }
}
