/**
 * A fake of Bitget's REST API (Classic account, v2 "mix", USDT-FUTURES) for one sub-account, behind
 * `fetch`, on the shared simulated exchange (`../sim.ts`): the tests run the real client against it,
 * signature and envelopes included. It speaks Bitget's paths, field names and codes as its API
 * documentation gives them; what the documentation leaves open is modelled as written below, and the
 * client is proved against Bitget itself with the conformance check on its demo.
 *
 * Modelled as Bitget documents it (or as the documentation reads):
 * - sizes in the coin, names like BTCUSDT, margin mode per coin, one-way position mode;
 * - a refusal is HTTP 400 with Bitget's code; "00000" is success; an empty list is `null`;
 * - an entry's preset stop-loss becomes the position's own stop (`pos_loss`) once it fills; an add
 *   with its own preset moves that stop rather than adding a second (Bitget: "if the position exists,
 *   it is intended to modify the TP/SL");
 * - a client id is refused only while an order or plan with it is open;
 * - `modify-order` sets the order's client id to `newClientOid` (so sending its own keeps it);
 * - `cancel-plan-order` without `orderIdList` cancels every plan of that type on the coin;
 * - a reduce-only order that, with the reduce-only orders already resting, would close more than the
 *   position cancels the oldest of them, and is answered without its order id;
 * - the pending list, with no `status`, lists only orders not filled at all;
 * - fills carry no client id; the order's detail says `state` where the lists say `status`.
 *
 * Not modelled: whether a partly filled entry's stop protects the part that filled (here every fill
 * is protected at once); a post-only order that would take is cancelled after it is accepted.
 */

import { createHmac } from 'node:crypto';
import { type Dec, d, plain } from '../../decimal';
import { FailureQueue, type SimFailure, type SimOrder, SimExchange, SimRefused, type SimRefusal, type SimStop } from '../sim';

const PRODUCT = 'USDT-FUTURES';
const HOST = 'https://api.bitget.com';

type Answer = { status: number; json: unknown };

const CODES: Record<SimRefusal, string> = {
  'unknown-instrument': '40102',
  'duplicate-client-id': '45034',
  'bad-size': '43011',
  'bad-price': '43011',
  'reduce-only': '22002',
  'would-flip': '45021',
  margin: '43012',
  'post-only-would-take': '43011',
  'no-position': '40837',
  'stop-past': '40915',
  'stop-wrong-side': '43011',
  'not-found': '43001',
  leverage: '43011',
  'busy-account': '45117',
};

const decimals = (value: Dec): number => plain(value).split('.')[1]?.length ?? 0;

let fakesMade = 0;

export interface FakeBitgetOptions {
  now?: () => number;
  key?: string;
  secret?: string;
  passphrase?: string;
}

export class FakeBitget {
  readonly sim: SimExchange;
  /** Every call, as "METHOD path". */
  calls: string[] = [];
  /** Every request's headers (names in lower case), in order. */
  headers: Record<string, string>[] = [];
  /** Every POST body, in order. */
  posts: { path: string; body: any }[] = [];
  /** The key's account, its main account (another id: this is a sub-account), its IPs and what it may do. */
  userId = `7${String(++fakesMade).padStart(9, '0')}`;
  parentId: number | string = 6100000001;
  ips: string | null = '203.0.113.7';
  authorities: string[] = ['coor', 'coow', 'cpor', 'cpow', 'stor'];
  assetMode = 'single';
  /** Margin mode per coin (Bitget keeps one per symbol); isolated unless set. */
  marginModes = new Map<string, 'isolated' | 'crossed'>();
  private failures = new FailureQueue();
  private readonly key: string;
  private readonly secret: string;
  private readonly passphrase: string;

  constructor(options: FakeBitgetOptions = {}) {
    this.sim = new SimExchange({ attachedStop: 'position', postOnlyCross: 'cancel', clientIds: 'open', idStart: 1_160_000_000 }, options.now ?? Date.now);
    this.key = options.key ?? 'test-key';
    this.secret = options.secret ?? 'test-secret';
    this.passphrase = options.passphrase ?? 'test-pass';
    // Bitget sizes orders in the coin.
    this.sim.specs.clear();
    this.sim.list('BTC-USDT', { contractValue: '1', lotSize: '0.001', minSize: '0.001', tickSize: '0.1', maxLeverage: 125 });
    this.sim.list('ETH-USDT', { contractValue: '1', lotSize: '0.01', minSize: '0.01', tickSize: '0.01', maxLeverage: 100 });
    this.sim.list('SOL-USDT', { contractValue: '1', lotSize: '0.1', minSize: '0.1', tickSize: '0.001', maxLeverage: 50 });
  }

  /** Loaded on demand for an instrument with no price yet. */
  set quote(load: ((instId: string) => Promise<string>) | null) {
    this.sim.quote = load;
  }

  get held() {
    return this.sim.held;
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
    this.onePositionStop(instId);
  }

  /** The plan type a stop shows as: the position's own (whole position) or a sized one. */
  planTypeOf(row: SimStop): 'pos_loss' | 'loss_plan' {
    return row.size === null ? 'pos_loss' : 'loss_plan';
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
    if (method === 'POST') this.posts.push({ path, body });
    if (url.origin !== HOST) return this.respond({ status: 404, json: { code: '40404', msg: 'Request URL NOT FOUND', data: null } });
    if (!path.startsWith('/api/v2/mix/market/')) {
      const refused = this.checkAuth(headers, method, `${path}${url.search}`, bodyText);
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

  private checkAuth(headers: Record<string, string>, method: string, pathWithQuery: string, body: string): Answer | null {
    const sign = headers['access-sign'];
    if (!headers['access-key'] || !sign || !headers['access-timestamp']) return this.refuse('40006', 'Invalid ACCESS_KEY');
    if (headers['access-key'] !== this.key) return this.refuse('40006', 'Invalid ACCESS_KEY');
    if (headers['access-passphrase'] !== this.passphrase) return this.refuse('40012', 'apikey/password is incorrect');
    const expected = createHmac('sha256', this.secret).update(`${headers['access-timestamp']}${method}${pathWithQuery}${body}`).digest('base64');
    if (sign !== expected) return this.refuse('40009', 'sign signature error');
    return null;
  }

  private respond(answer: Answer): Response {
    return new Response(JSON.stringify(answer.json), { status: answer.status, headers: { 'Content-Type': 'application/json' } });
  }

  private ok(data: unknown): Answer {
    return { status: 200, json: { code: '00000', msg: 'success', requestTime: this.sim.now(), data } };
  }

  private refuse(code: string, msg: string): Answer {
    return { status: code === '429' ? 429 : 400, json: { code, msg, requestTime: this.sim.now(), data: null } };
  }

  private instOf(symbol: string | undefined): string {
    const upper = (symbol ?? '').toUpperCase();
    return upper.endsWith('USDT') ? `${upper.slice(0, -4)}-USDT` : upper;
  }

  private symbolOf(instId: string): string {
    return instId.replace('-', '');
  }

  private marginMode(instId: string): 'isolated' | 'crossed' {
    return this.marginModes.get(instId) ?? 'isolated';
  }

  /** Bitget keeps one position stop: an add's preset moves it, so only the newest stays. */
  private onePositionStop(instId: string): void {
    const own = this.sim.liveStops(instId).filter(row => row.size === null);
    for (const row of own.slice(0, -1)) this.sim.cancelStop(row.id);
  }

  private async route(method: string, path: string, query: Record<string, string>, body: any): Promise<Answer> {
    const route = `${method} ${path}`;
    if (route !== 'GET /api/v2/spot/account/info' && (query.productType ?? body?.productType) !== PRODUCT) return this.refuse('40019', 'Parameter productType cannot be empty');
    switch (route) {
      case 'GET /api/v2/mix/market/contracts':
        return this.ok([...this.sim.specs].map(([instId, spec]) => {
          const place = decimals(spec.tickSize);
          return {
            symbol: this.symbolOf(instId), baseCoin: instId.split('-')[0], quoteCoin: 'USDT', makerFeeRate: '0.0002', takerFeeRate: '0.0006',
            supportMarginCoins: ['USDT'], minTradeNum: plain(spec.minSize), priceEndStep: plain(spec.tickSize.mul(d(10).pow(place))), volumePlace: String(decimals(spec.lotSize)),
            pricePlace: String(place), sizeMultiplier: plain(spec.lotSize), symbolType: 'perpetual', minTradeUSDT: '5', symbolStatus: 'normal', offTime: '-1',
            limitOpenTime: '-1', minLever: '1', maxLever: String(spec.maxLeverage),
          };
        }));
      case 'GET /api/v2/mix/market/ticker': {
        const instId = this.instOf(query.symbol);
        if (!this.sim.specs.has(instId)) return this.refuse('40034', 'Parameter symbol does not exist');
        const last = await this.sim.priceOf(instId);
        const book = this.sim.book(instId)!;
        return this.ok([{ symbol: this.symbolOf(instId), lastPr: plain(last), bidPr: plain(book.bid), askPr: plain(book.ask), ts: String(this.sim.now()) }]);
      }
      case 'GET /api/v2/spot/account/info':
        return this.ok({ userId: this.userId, inviterId: '', ips: this.ips, authorities: this.authorities, parentId: this.parentId, traderType: 'not_trader', channelCode: '', channel: '', regisTime: '1700000000000' });
      case 'GET /api/v2/mix/account/accounts': {
        const equity = plain(this.sim.equity());
        const available = plain(this.sim.available());
        return this.ok([{ marginCoin: 'USDT', locked: '0', available, crossedMaxAvailable: available, isolatedMaxAvailable: available, maxTransferOut: available, accountEquity: equity, usdtEquity: equity, btcEquity: '0', assetMode: this.assetMode }]);
      }
      case 'GET /api/v2/mix/account/account': {
        const instId = this.instOf(query.symbol);
        this.sim.spec(instId);
        const leverage = String(this.sim.leverage.get(instId) ?? 1);
        return this.ok({
          marginCoin: 'USDT', available: plain(this.sim.available()), accountEquity: plain(this.sim.equity()), isolatedLongLever: leverage, isolatedShortLever: leverage,
          crossedMarginLeverage: leverage, marginMode: this.marginMode(instId), posMode: this.sim.oneWay ? 'one_way_mode' : 'hedge_mode', assetMode: this.assetMode,
        });
      }
      case 'POST /api/v2/mix/account/set-position-mode':
        if (this.sim.held.size || this.sim.liveOrders().length) return this.refuse('40920', 'Position or order exists, the position mode cannot be switched');
        this.sim.oneWay = body.posMode === 'one_way_mode';
        return this.ok({ posMode: body.posMode });
      case 'POST /api/v2/mix/account/set-asset-mode':
        if (this.sim.held.size || this.sim.liveOrders().length) return this.refuse('40920', 'Position or order exists');
        this.assetMode = body.assetMode;
        return this.ok('success');
      case 'POST /api/v2/mix/account/set-margin-mode': {
        const instId = this.instOf(body.symbol);
        this.sim.spec(instId);
        if (this.sim.held.has(instId) || this.sim.liveOrders(instId).length) return this.refuse('45117', 'Currently holding positions or orders, the margin mode cannot be adjusted');
        this.marginModes.set(instId, body.marginMode);
        return this.ok({ symbol: body.symbol, marginCoin: 'USDT', marginMode: body.marginMode });
      }
      case 'POST /api/v2/mix/account/set-leverage': {
        const instId = this.instOf(body.symbol);
        this.sim.setLeverage(instId, Number(body.leverage));
        return this.ok({ symbol: body.symbol, marginCoin: 'USDT', longLeverage: body.leverage, shortLeverage: body.leverage, marginMode: this.marginMode(instId) });
      }
      case 'GET /api/v2/mix/position/all-position':
        return this.ok([...this.sim.held].map(([instId, held]) => {
          const own = this.sim.liveStops(instId).find(row => row.size === null);
          return {
            symbol: this.symbolOf(instId), marginCoin: 'USDT', holdSide: held.contracts.gt(0) ? 'long' : 'short', openDelegateSize: '0', marginSize: plain(held.margin),
            available: plain(held.contracts.abs()), locked: '0', total: plain(held.contracts.abs()), leverage: String(held.leverage), openPriceAvg: plain(held.entry),
            marginMode: 'isolated', posMode: 'one_way_mode', unrealizedPL: plain(this.sim.unrealised(instId, held)), stopLoss: own ? plain(own.trigger) : '', stopLossId: own?.id ?? '',
          };
        }));
      case 'POST /api/v2/mix/order/place-order':
        return this.placeOrder(body);
      case 'POST /api/v2/mix/order/modify-order':
        return this.modifyOrder(body);
      case 'POST /api/v2/mix/order/cancel-order': {
        const order = this.sim.liveOrders(this.instOf(body.symbol)).find(row => (body.orderId ? row.id === body.orderId : row.clientId === body.clientOid));
        if (!order) return this.refuse('43001', 'The order does not exist');
        this.sim.cancelOrder(order.id);
        return this.ok({ orderId: order.id, clientOid: order.clientId ?? '' });
      }
      case 'POST /api/v2/mix/order/place-tpsl-order':
        return this.placeTpsl(body);
      case 'POST /api/v2/mix/order/cancel-plan-order':
        return this.cancelPlans(body);
      case 'GET /api/v2/mix/order/orders-pending': {
        const status = query.status ? (query.status === 'live' ? 'open' : query.status) : 'open';
        const rows = this.sim.liveOrders(query.symbol ? this.instOf(query.symbol) : undefined)
          .filter(row => row.state === status && (!query.orderId || row.id === query.orderId) && (!query.clientOid || row.clientId === query.clientOid));
        return this.ok({ entrustedList: rows.length ? rows.map(row => this.orderOut(row, 'status')) : null, endId: rows.at(-1)?.id ?? null });
      }
      case 'GET /api/v2/mix/order/orders-history': {
        const rows = this.sim.doneOrders(query.symbol ? this.instOf(query.symbol) : undefined)
          .filter(row => (!query.orderId || row.id === query.orderId) && (!query.clientOid || row.clientId === query.clientOid) && (!query.startTime || row.createdAt >= Number(query.startTime)))
          .slice(0, Number(query.limit ?? 100));
        return this.ok({ entrustedList: rows.length ? rows.map(row => this.orderOut(row, 'status')) : null, endId: rows.at(-1)?.id ?? null });
      }
      case 'GET /api/v2/mix/order/detail': {
        const instId = this.instOf(query.symbol);
        const order = query.orderId ? this.sim.findOrder(query.orderId) : query.clientOid ? this.sim.findByClientId(query.clientOid) : undefined;
        if (!order || order.instId !== instId) return this.refuse('40109', 'The data of the order cannot be found, please confirm the order number');
        return this.ok(this.orderOut(order, 'state'));
      }
      case 'GET /api/v2/mix/order/orders-plan-pending': {
        if (query.planType !== 'profit_loss') return this.ok({ entrustedList: null, endId: null });
        const rows = this.sim.liveStops(query.symbol ? this.instOf(query.symbol) : undefined);
        return this.ok({ entrustedList: rows.length ? rows.map(row => this.planOut(row)) : null, endId: rows.at(-1)?.id ?? null });
      }
      case 'GET /api/v2/mix/order/fills': {
        const rows = this.sim.fillRows
          .filter(row => (!query.startTime || row.at >= Number(query.startTime)) && (!query.symbol || row.instId === this.instOf(query.symbol)) && (!query.orderId || row.orderId === query.orderId))
          .slice().reverse().slice(0, Number(query.limit ?? 100));
        return this.ok({
          fillList: rows.length ? rows.map(row => ({
            tradeId: row.tradeId, symbol: this.symbolOf(row.instId), orderId: row.orderId, price: plain(row.price), baseVolume: plain(row.size),
            feeDetail: [{ deduction: 'no', feeCoin: 'USDT', totalDeductionFee: '0', totalFee: plain(row.fee.neg()) }], side: row.side,
            quoteVolume: plain(row.price.mul(row.size)), profit: '0', enterPointSource: 'API', tradeSide: `${row.side}_single`, posMode: 'one_way_mode',
            tradeScope: row.maker ? 'maker' : 'taker', cTime: String(row.at),
          })) : null,
          endId: rows.at(-1)?.tradeId ?? null,
        });
      }
      default:
        return this.refuse('40404', `the fake has no ${route}`);
    }
  }

  private orderOut(row: SimOrder, stateField: 'status' | 'state') {
    const state = row.state === 'open' ? 'live' : row.state;
    return {
      symbol: this.symbolOf(row.instId), size: plain(row.size), orderId: row.id, clientOid: row.clientId ?? '', baseVolume: plain(row.filled), fee: '0',
      price: row.price ? plain(row.price) : '', priceAvg: row.average ? plain(row.average) : '', [stateField]: state, side: row.side,
      force: row.type === 'post_only' ? 'post_only' : 'gtc', totalProfits: '0', posSide: 'net', marginCoin: 'USDT', leverage: String(this.sim.leverage.get(row.instId) ?? 1),
      marginMode: 'isolated', reduceOnly: row.reduceOnly ? 'YES' : 'NO', enterPointSource: row.clientId ? 'API' : 'SYS', tradeSide: `${row.side}_single`, posMode: 'one_way_mode',
      orderType: row.type === 'market' ? 'market' : 'limit', orderSource: row.clientId ? 'normal' : 'pos_loss_market', cTime: String(row.createdAt), uTime: String(row.updatedAt),
      presetStopLossPrice: row.sl ? plain(row.sl) : '', presetStopSurplusPrice: '',
    };
  }

  private planOut(row: SimStop) {
    return {
      planType: this.planTypeOf(row), symbol: this.symbolOf(row.instId), size: row.size ? plain(row.size) : '', orderId: row.id, clientOid: row.clientId ?? '',
      price: '', executePrice: '0', callbackRatio: '', triggerPrice: plain(row.trigger), triggerType: 'fill_price', planStatus: 'live',
      // The position's side (holdSide): buy for a long, whose stop sells.
      side: row.side === 'sell' ? 'buy' : 'sell', posSide: 'net', marginCoin: 'USDT', marginMode: 'isolated', enterPointSource: 'API', posMode: 'one_way_mode',
      orderType: 'market', cTime: String(row.createdAt), uTime: String(row.updatedAt), stopSurplusTriggerPrice: '', stopLossTriggerPrice: '',
    };
  }

  private async placeOrder(body: any): Promise<Answer> {
    for (const field of ['symbol', 'marginMode', 'marginCoin', 'size', 'side', 'orderType']) {
      if (!body[field]) return this.refuse('40019', `Parameter ${field} cannot be empty`);
    }
    const instId = this.instOf(body.symbol);
    this.sim.spec(instId);
    if (body.orderType === 'limit' && !body.price) return this.refuse('40019', 'Parameter price cannot be empty');
    const force = body.force ?? 'gtc';
    if (body.orderType === 'limit' && force !== 'gtc' && force !== 'post_only') return this.refuse('43011', `the fake does not model force ${force}`);
    if (body.marginMode !== this.marginMode(instId)) return this.refuse('40774', 'The margin mode of the order does not match the coin\'s');
    if (body.presetStopLossExecutePrice && body.presetStopLossExecutePrice !== '0') return this.refuse('43011', 'the fake runs stop-losses at the market only');
    const reduceOnly = body.reduceOnly === 'YES';
    const size = d(body.size);
    // Reduce-only orders never add up to more than the position: the oldest go, and the answer has no id.
    let pushedOut = false;
    const held = this.sim.held.get(instId);
    if (reduceOnly && held) {
      const resting = this.sim.liveOrders(instId).filter(row => row.reduceOnly);
      let total = resting.reduce((sum, row) => sum.plus(row.size.minus(row.filled)), size);
      for (const row of resting) {
        if (total.lte(held.contracts.abs())) break;
        total = total.minus(row.size.minus(row.filled));
        this.sim.cancelOrder(row.id);
        pushedOut = true;
      }
    }
    const order = await this.sim.placeOrder({
      instId, side: body.side, type: body.orderType === 'market' ? 'market' : force === 'post_only' ? 'post_only' : 'limit', price: body.price ? d(body.price) : null,
      size, reduceOnly, clientId: body.clientOid ?? null, sl: body.presetStopLossPrice ? d(body.presetStopLossPrice) : null,
    });
    this.onePositionStop(instId);
    return this.ok(pushedOut ? { clientOid: order.clientId ?? '' } : { orderId: order.id, clientOid: order.clientId ?? '' });
  }

  private modifyOrder(body: any): Answer {
    if (!body.newClientOid) return this.refuse('40019', 'Parameter newClientOid cannot be empty');
    const order = this.sim.liveOrders(this.instOf(body.symbol)).find(row => (body.orderId ? row.id === body.orderId : row.clientId === body.clientOid));
    if (!order) return this.refuse('43001', 'The order does not exist');
    if (order.state !== 'open') return this.refuse('40879', 'Only an order with the status new can be modified');
    if (body.newPrice || body.newSize) return this.refuse('43011', 'the fake does not modify a price or a size');
    if (body.newClientOid !== order.clientId) {
      const taken = this.sim.liveOrders().some(row => row.clientId === body.newClientOid) || this.sim.liveStops().some(row => row.clientId === body.newClientOid);
      if (taken) return this.refuse('45034', 'clientOid duplicate');
      order.clientId = body.newClientOid;
    }
    if (body.newPresetStopLossPrice === '0') order.sl = null;
    else if (body.newPresetStopLossPrice) this.sim.amendStop(order.id, d(body.newPresetStopLossPrice));
    return this.ok({ orderId: order.id, clientOid: order.clientId ?? '' });
  }

  private placeTpsl(body: any): Answer {
    const instId = this.instOf(body.symbol);
    this.sim.spec(instId);
    if (body.planType !== 'loss_plan' && body.planType !== 'pos_loss') return this.refuse('43011', `the fake models stop-loss plans only, not ${body.planType}`);
    if (body.executePrice && body.executePrice !== '0') return this.refuse('43011', 'the fake runs stop-losses at the market only');
    if (!body.triggerPrice || !body.holdSide) return this.refuse('40019', 'Parameter triggerPrice or holdSide cannot be empty');
    const held = this.sim.held.get(instId);
    if (!held) return this.refuse('40837', 'There is no position in this position, so stop-profit and stop-loss orders cannot be made');
    if (body.holdSide !== (held.contracts.gt(0) ? 'buy' : 'sell')) return this.refuse('43011', 'holdSide does not match the position');
    if (body.planType === 'pos_loss' && this.sim.liveStops(instId).some(row => row.size === null)) return this.refuse('43031', 'Stop loss order already existed');
    if (body.planType === 'loss_plan' && !(Number(body.size) > 0)) return this.refuse('40019', 'Parameter size cannot be empty');
    const row = this.sim.placeStop({
      instId, side: held.contracts.gt(0) ? 'sell' : 'buy', trigger: d(body.triggerPrice), clientId: body.clientOid ?? null, size: body.planType === 'pos_loss' ? null : d(body.size),
    });
    return this.ok({ orderId: row.id, clientOid: row.clientId ?? '' });
  }

  private cancelPlans(body: any): Answer {
    const instId = body.symbol ? this.instOf(body.symbol) : undefined;
    const ofType = (row: SimStop) => !body.planType || this.planTypeOf(row) === body.planType;
    const successList: { orderId: string; clientOid: string }[] = [];
    const failureList: { orderId: string; clientOid: string; errorMsg: string }[] = [];
    if (!Array.isArray(body.orderIdList)) {
      // Bitget: with no list, every plan of the type on the coin goes.
      for (const row of this.sim.liveStops(instId).filter(ofType)) {
        this.sim.cancelStop(row.id);
        successList.push({ orderId: row.id, clientOid: row.clientId ?? '' });
      }
      return this.ok({ successList, failureList });
    }
    if (!instId) return this.refuse('40019', 'Parameter symbol cannot be empty');
    for (const item of body.orderIdList as { orderId?: string; clientOid?: string }[]) {
      const row = this.sim.liveStops(instId).find(stop => ofType(stop) && (item.orderId ? stop.id === item.orderId : stop.clientId === item.clientOid));
      if (!row) {
        failureList.push({ orderId: item.orderId ?? '', clientOid: item.clientOid ?? '', errorMsg: 'notExistend' });
        continue;
      }
      this.sim.cancelStop(row.id);
      successList.push({ orderId: row.id, clientOid: row.clientId ?? '' });
    }
    return this.ok({ successList, failureList });
  }
}
