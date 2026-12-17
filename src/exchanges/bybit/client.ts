/**
 * Bybit's V5 REST API, category `linear` (USDT perpetuals), for one sub-account, signed with that
 * sub-account's own key: the `Exchange` (`src/exchange/types.ts`) on Bybit.
 *
 * - The address is one of two constants, chosen by the mode: `live` (api.bybit.com, Bybit's global
 *   site) or `demo` (api-demo.bybit.com, Bybit's demo trading: real prices, pretend money, keys made
 *   in the demo account). No setting, argument or variable gives it another host. Bybit's regional
 *   sites (EU, Turkey, Kazakhstan, Georgia, UAE, Indonesia, Japan, Hong Kong) have hosts of their own
 *   and are not reached: their accounts can't use this client.
 * - It may only make the calls on `ALLOWED`: no transfer, no withdrawal, no batch, no cancel-all,
 *   no position TP/SL (`trading-stop`). Every body for `/v5/order/create` and `/v5/order/amend` is
 *   checked as sent (`assertBodyBybit`): a limit with its price and an attached market stop-loss
 *   unless reduce-only; a conditional order only as a reduce-only, close-on-trigger stop at the
 *   market; an amend only to move an entry's stop, never to remove it.
 * - Sizes: Bybit sizes linear orders in the coin, so `contractValue` is 1 and `lotSize` its qtyStep.
 * - An entry carries `stopLoss` with `tpslMode: Partial` and `slOrderType: Market`: Bybit makes a
 *   stop-loss for the quantity that actually fills (a `PartialStopLoss` order), so a part filled is
 *   protected at once. A position's own stop (`placeStop`) is a conditional market order, reduce-only
 *   and close-on-trigger, for the position's size, with our orderLinkId.
 * - The key and secret live only in this object: never logged, never put in an error, never stored.
 * - Every answer is checked: Bybit answers HTTP 200 with a non-zero `retCode` for a refusal. Codes
 *   become the service's error kinds (`errors.ts`). Reads are retried on 429, 5xx and timeouts; a
 *   write is never resent here (a write that may or may not have reached Bybit throws `Uncertain`).
 * - Spacing: Bybit allows 600 requests per 5 s per IP, and answers more with HTTP 403 and a ban of
 *   the IP for 10 minutes: after a 403 the client sends nothing for 10 minutes. Orders are limited
 *   per account (10 a second per endpoint): one trading gate per sub-account.
 */

import { createHmac } from 'node:crypto';
import * as z from 'zod/v4';
import { ZERO, d, plain } from '../../decimal';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../../exchange/errors';
import { RateGate } from '../../exchange/gate';
import { assertProtected, assertStopKept, positive, UnprotectedOrderError } from '../../exchange/guard';
import type { Balance, Exchange, FillInfo, InstrumentInfo, KeyInfo, Modes, NewOrder, OrderInfo, PositionInfo, Side, StopInfo, Ticker, Venue } from '../../exchange/types';
import { sleep } from '../../util';

export const BYBIT_URLS = {
  live: 'https://api.bybit.com',
  demo: 'https://api-demo.bybit.com',
} as const;

/** Every call this client may make, as "METHOD path". */
export const ALLOWED = new Set([
  'GET /v5/market/instruments-info',
  'GET /v5/market/tickers',
  'GET /v5/user/query-api',
  'GET /v5/account/info',
  'GET /v5/account/wallet-balance',
  'POST /v5/account/set-margin-mode',
  'GET /v5/position/list',
  'POST /v5/position/switch-mode',
  'POST /v5/position/set-leverage',
  'POST /v5/order/create',
  'POST /v5/order/amend',
  'POST /v5/order/cancel',
  'GET /v5/order/realtime',
  'GET /v5/order/history',
  'GET /v5/execution/list',
]);

const PUBLIC = /^GET \/v5\/market\//;
const TRADING = /^POST \/v5\//;
const NAME = 'bybit';
const CATEGORY = 'linear';
const RECV_WINDOW = '5000';
/** How long Bybit bans an IP that answered 403 (too many requests): nothing is sent meanwhile. */
export const IP_COOL_OFF_MS = 10 * 60_000;

/** Bybit's codes for a key (or an account, or an IP) it won't serve: nothing more is sent with it until restart. */
const KEY_REFUSED = new Set(['10003', '10004', '10005', '10007', '10009', '10010', '33004']);
const DUPLICATE_CLIENT_ID = '110072';
/** Codes that pass by themselves: the trading service's load, the clock, the account's or the IP's rate limit, an order still processing. */
const BUSY = new Set(['429', '10002', '10006', '10018', '110079']);
/** Bybit's own server failed or timed out: a write may or may not have been taken. */
const SERVER_FAILED = new Set(['10000', '10016']);
/** Codes for a "not modified" setting: already as asked. */
const UNCHANGED = new Set(['110025', '110026', '110043']);
/** An order (or stop) that is filled, cancelled, triggered or unknown. */
const GONE_CODES = new Set(['110001', '110008', '110010', '170213']);
const GONE = /order does not exist|has been completed or cancel|has been cancel+ed/i;
const isGone = (error: unknown): boolean =>
  error instanceof ExchangeError && !(error instanceof Uncertain) && !(error instanceof KeyRejected) && !(error instanceof Busy) && (GONE_CODES.has(error.code) || GONE.test(error.detail));

export interface BybitKeys {
  key: string;
  secret: string;
}

/** Bybit's signature: the lower-case hex HMAC-SHA256 of timestamp + key + recvWindow + (the query string, or the JSON body). */
export function signBybit(secret: string, timestamp: string, apiKey: string, recvWindow: string, payload: string): string {
  return createHmac('sha256', secret).update(`${timestamp}${apiKey}${recvWindow}${payload}`).digest('hex');
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * The two rules on the exact body about to be sent:
 * - `/v5/order/create` without `triggerPrice`: a `Limit` (GTC or PostOnly) with its price and, unless
 *   reduce-only, an attached stop-loss on the losing side that runs at the market (`stopLoss`,
 *   `slOrderType: Market`, `tpslMode: Partial`, so it covers whatever fills);
 * - `/v5/order/create` with `triggerPrice`: only a stop-loss, the one order that runs at the market
 *   when it triggers: `Market`, reduce-only, close-on-trigger, triggered as the price moves against
 *   the position it closes, and carrying no TP/SL of its own;
 * - `/v5/order/amend`: only an entry's stop-loss moved to a price (Bybit's "0" removes it).
 */
export function assertBodyBybit(body: unknown, path = '/v5/order/create'): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UnprotectedOrderError('an order body that is not one object');
  const order = body as Record<string, unknown>;
  if (path === '/v5/order/amend') {
    if (!positive(text(order.stopLoss))) throw new UnprotectedOrderError('an amend carries the entry\'s new stop-loss: a stop is moved, never removed ("0" removes it on Bybit)');
    for (const field of ['takeProfit', 'qty', 'price', 'triggerPrice', 'tpslMode', 'slLimitPrice']) {
      if (order[field] !== undefined) throw new UnprotectedOrderError(`this client amends only an entry's stop-loss, not its ${field}`);
    }
    return;
  }
  if (order.side !== 'Buy' && order.side !== 'Sell') throw new UnprotectedOrderError(`an order with no side (${String(order.side)})`);
  if (order.triggerPrice !== undefined) {
    if (!positive(text(order.triggerPrice))) throw new UnprotectedOrderError('a conditional order needs its trigger price');
    if (order.reduceOnly !== true || order.closeOnTrigger !== true) throw new UnprotectedOrderError('a conditional order is only ever a stop-loss: reduce-only and close-on-trigger');
    if (order.orderType !== 'Market') throw new UnprotectedOrderError('a stop-loss runs at the market when it triggers (orderType Market)');
    // A sell closes a long: its stop-loss triggers as the price falls (2); a buy's as it rises (1).
    if (order.triggerDirection !== (order.side === 'Sell' ? 2 : 1)) throw new UnprotectedOrderError(`a ${order.side} stop-loss triggers as the price ${order.side === 'Sell' ? 'falls (triggerDirection 2)' : 'rises (triggerDirection 1)'}: anything else is a take-profit`);
    if (!positive(text(order.qty))) throw new UnprotectedOrderError('a stop-loss needs the size it closes');
    for (const field of ['price', 'stopLoss', 'takeProfit', 'tpslMode', 'slOrderType', 'tpOrderType']) {
      if (order[field] !== undefined) throw new UnprotectedOrderError(`a stop-loss carries no ${field}`);
    }
    return;
  }
  if (order.orderType !== 'Limit') throw new UnprotectedOrderError(`every order is a limit order: a ${String(order.orderType)} order is never sent`);
  if (order.timeInForce !== 'GTC' && order.timeInForce !== 'PostOnly') throw new UnprotectedOrderError(`a limit rests (GTC) or is post-only (PostOnly): ${String(order.timeInForce)} is never sent`);
  const type = order.timeInForce === 'PostOnly' ? 'post_only' : 'limit';
  const reduceOnly = order.reduceOnly === true;
  assertProtected({ side: order.side === 'Buy' ? 'buy' : 'sell', type, reduceOnly, price: text(order.price), stop: text(order.stopLoss) });
  if (reduceOnly) return;
  if (order.slOrderType !== 'Market') throw new UnprotectedOrderError('the order body\'s stop-loss is not a market stop (slOrderType Market)');
  if (order.tpslMode !== 'Partial') throw new UnprotectedOrderError('the order body\'s stop-loss must cover what fills (tpslMode Partial)');
  if (order.slLimitPrice !== undefined) throw new UnprotectedOrderError('the order body\'s stop-loss carries a limit price');
}

/** Bybit allows 600 requests per 5 s per IP: 40 at once, then one per 15 ms, is at most 373 in any 5 s. */
export const IP_GATE = new RateGate(15, 40);

/** Bybit allows 10 order requests a second per endpoint per account: 2 at once, then one per 125 ms, is at most 10 in any second, across all of them. */
export const tradeGate = (): RateGate => new RateGate(125, 2);

/** The process's IP: Bybit's ban after a 403 holds for every sub-account on it. */
export interface IpState {
  coolUntil: number;
}
export const IP_STATE: IpState = { coolUntil: 0 };

const envelope = z.object({ retCode: z.union([z.string(), z.number()]).transform(String), retMsg: z.string().nullish(), result: z.unknown().optional() });
const page = z.object({ list: z.array(z.unknown()).nullish().transform(list => list ?? []), nextPageCursor: z.string().nullish() });
const str = z.union([z.string(), z.number()]).transform(String);
const optStr = z.union([z.string(), z.number()]).nullish().transform(value => (value === null || value === undefined || value === '' ? null : String(value)));
const bool = z.union([z.boolean(), z.string()]).nullish().transform(value => value === true || value === 'true');
const int = z.union([z.number(), z.string()]).nullish().transform(value => (value === null || value === undefined || value === '' ? null : Number(value)));

const orderRow = z.object({
  orderId: str,
  orderLinkId: optStr,
  symbol: z.string(),
  side: optStr,
  orderType: optStr,
  timeInForce: optStr,
  price: optStr,
  qty: optStr,
  cumExecQty: optStr,
  reduceOnly: bool,
  closeOnTrigger: bool,
  orderStatus: optStr,
  stopOrderType: optStr,
  stopLoss: optStr,
  triggerPrice: optStr,
  triggerDirection: int,
});
type OrderRow = z.infer<typeof orderRow>;

const positionRow = z.object({ symbol: z.string(), side: optStr, size: optStr, avgPrice: optStr, leverage: optStr, positionIdx: int });
type PositionRow = z.infer<typeof positionRow>;

const fillRow = z.object({
  symbol: z.string(), orderId: str, orderLinkId: optStr, side: optStr, execId: str, execPrice: str, execQty: str, execFee: optStr, execType: optStr, execTime: str,
});

/** Executions that are fills of an order: never funding, delivery or settlement. */
const FILL_TYPES = new Set(['Trade', 'AdlTrade', 'BustTrade']);
/** On the book now; a conditional order waiting for its trigger is `Untriggered`. */
const LIVE_STATUS = new Set(['New', 'PartiallyFilled']);
const ORDER_STATES: Record<string, OrderInfo['state']> = {
  New: 'open', Untriggered: 'open', PartiallyFilled: 'partially_filled', Filled: 'filled',
  Cancelled: 'canceled', PartiallyFilledCanceled: 'canceled', Deactivated: 'canceled', Rejected: 'canceled',
};

/** Bybit's symbol per instId and back, from its instrument list; `BTCUSDT` is `BTC-USDT` when the list hasn't been read. */
const SYMBOLS = new Map<string, string>();
const INST_IDS = new Map<string, string>();
export const bybitSymbol = (instId: string): string => SYMBOLS.get(instId) ?? instId.replace('-', '');
export const bybitInstId = (symbol: string): string => INST_IDS.get(symbol) ?? (symbol.endsWith('USDT') ? `${symbol.slice(0, -4)}-USDT` : symbol);

const sideOf = (value: string | null): Side => (value === 'Sell' ? 'sell' : 'buy');
const bybitSide = (side: Side): 'Buy' | 'Sell' => (side === 'sell' ? 'Sell' : 'Buy');

/**
 * A conditional order's stop-loss trigger, or null when it is no stop-loss: an attached stop
 * (`StopLoss`, `PartialStopLoss`), or a reduce-only conditional that triggers as the price moves
 * against the position it closes. A take-profit, a trailing stop or a conditional that opens is null.
 */
export function stopTrigger(row: Pick<OrderRow, 'stopOrderType' | 'side' | 'triggerPrice' | 'triggerDirection' | 'reduceOnly' | 'closeOnTrigger'>): string | null {
  const trigger = positive(row.triggerPrice) ? row.triggerPrice : null;
  if (!trigger) return null;
  if (row.stopOrderType === 'StopLoss' || row.stopOrderType === 'PartialStopLoss') return trigger;
  if (row.stopOrderType === 'Stop' && (row.reduceOnly || row.closeOnTrigger)) return row.triggerDirection === (row.side === 'Sell' ? 2 : 1) ? trigger : null;
  return null;
}

function orderInfo(row: OrderRow): OrderInfo {
  const type: OrderInfo['type'] = row.orderType === 'Limit' ? (row.timeInForce === 'PostOnly' ? 'post_only' : 'limit') : row.orderType === 'Market' ? 'market' : 'other';
  return {
    orderId: row.orderId, clientOrderId: row.orderLinkId, instId: bybitInstId(row.symbol), side: sideOf(row.side), type,
    price: positive(row.price) ? row.price : null, size: row.qty ?? '0', filled: row.cumExecQty ?? '0', reduceOnly: row.reduceOnly,
    stop: positive(row.stopLoss) ? row.stopLoss : null, state: ORDER_STATES[row.orderStatus ?? ''] ?? 'other',
  };
}

export interface BybitClientOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The process's IP gate; tests give their own. */
  gate?: RateGate;
  /** The account's trading gate, shared by its clients (`tradeGate()`); tests give their own. */
  tradeGate?: RateGate;
  /** The IP's ban after a 403; tests give their own. */
  ip?: IpState;
  timeoutMs?: number;
  /** The reconciler's client: its requests wait for the snapshots'. */
  low?: boolean;
}

export class BybitClient implements Exchange {
  readonly exchange = NAME;
  requests = 0;
  private readonly trades: RateGate;
  private rejected: KeyRejected | null = null;
  readonly baseUrl: string;

  constructor(
    readonly venue: Venue,
    private readonly keys: BybitKeys | null,
    private readonly options: BybitClientOptions = {}
  ) {
    this.baseUrl = BYBIT_URLS[venue];
    this.trades = options.tradeGate ?? tradeGate();
  }

  get keyRejected(): boolean {
    return this.rejected !== null;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Bybit's refusal as the service's error kind. */
  private refused(path: string, code: string, message: string, status: number | null): ExchangeError {
    if (KEY_REFUSED.has(code)) return (this.rejected = new KeyRejected(NAME, path, code, message || 'the key was refused', status));
    if (code === DUPLICATE_CLIENT_ID) return new DuplicateClientId(NAME, path, code, message, status);
    if (BUSY.has(code)) return new Busy(NAME, path, code, message, status);
    return new ExchangeError(NAME, path, code, message, status);
  }

  private async request(method: 'GET' | 'POST', path: string, params: Record<string, string | number | undefined> = {}, body?: Record<string, unknown>): Promise<unknown> {
    const call = `${method} ${path}`;
    if (!ALLOWED.has(call)) throw new Error(`this client may not call ${call}`);
    if (path === '/v5/order/create' || path === '/v5/order/amend') assertBodyBybit(body, path);
    const isPublic = PUBLIC.test(call);
    if (!isPublic && !this.keys) throw new Error(`${call} needs a key, and this client has none`);
    if (!isPublic && this.rejected) throw this.rejected;
    const wait = this.options.sleep ?? sleep;
    const gate = this.options.gate ?? IP_GATE;
    const ip = this.options.ip ?? IP_STATE;
    const low = this.options.low === true;
    const query = Object.entries(params)
      .filter(([, value]) => value !== undefined && value !== '')
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    const bodyText = method === 'POST' ? JSON.stringify(body ?? {}) : '';
    const trading = TRADING.test(call);
    for (let attempt = 1; ; attempt += 1) {
      if (this.now() < ip.coolUntil) {
        throw new Busy(NAME, path, '403', `Bybit refused this IP address (too many requests, or an address in a country it doesn't serve): nothing is sent until ${new Date(ip.coolUntil).toISOString()}`, 403);
      }
      if (trading) await this.trades.pass(low);
      await gate.pass(low);
      this.requests += 1;
      const headers: Record<string, string> = { 'User-Agent': 'trade-exec/0.1' };
      if (method === 'POST') headers['Content-Type'] = 'application/json';
      if (!isPublic && this.keys) {
        const timestamp = String(this.now());
        headers['X-BAPI-API-KEY'] = this.keys.key;
        headers['X-BAPI-TIMESTAMP'] = timestamp;
        headers['X-BAPI-RECV-WINDOW'] = RECV_WINDOW;
        headers['X-BAPI-SIGN'] = signBybit(this.keys.secret, timestamp, this.keys.key, RECV_WINDOW, method === 'POST' ? bodyText : query);
      }
      let response: Response;
      try {
        response = await (this.options.fetcher ?? fetch)(`${this.baseUrl}${path}${query ? `?${query}` : ''}`, {
          method, headers, body: method === 'POST' ? bodyText : undefined, signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
        });
      } catch (error) {
        const why = error instanceof Error ? error.name : 'network';
        if (method === 'POST') throw new Uncertain(NAME, path, 'network', `${why}: look it up before sending it again`);
        if (attempt >= 3) throw new Busy(NAME, path, 'network', `${why}, ${attempt} times`);
        await wait(500 * attempt);
        continue;
      }
      if (response.status === 403) {
        // Bybit's answer to too many requests from one IP (a 10-minute ban), and to an address in the US or mainland China: not the key.
        ip.coolUntil = this.now() + IP_COOL_OFF_MS;
        throw new Busy(NAME, path, '403', 'Bybit refused this IP address (too many requests, or an address in a country it doesn\'t serve): nothing is sent for 10 minutes', 403);
      }
      if (response.status === 401) {
        if (isPublic) throw new ExchangeError(NAME, path, '401', 'refused', 401);
        this.rejected = new KeyRejected(NAME, path, '401', 'the key was refused', 401);
        throw this.rejected;
      }
      if (response.status === 429 || response.status >= 500) {
        if (method === 'POST') {
          if (response.status === 429) throw new Busy(NAME, path, '429', 'too many requests: refused before it was taken', 429);
          throw new Uncertain(NAME, path, String(response.status), 'answered with an error: look it up before sending it again', response.status);
        }
        if (attempt >= 3) throw new Busy(NAME, path, String(response.status), `answered ${response.status} ${attempt} times`, response.status);
        await wait(Math.max(Number(response.headers.get('retry-after') ?? 0) * 1000, 1_000 * attempt));
        continue;
      }
      let parsed: z.infer<typeof envelope>;
      try {
        parsed = envelope.parse(await response.json());
      } catch {
        if (method === 'POST') throw new Uncertain(NAME, path, String(response.status), 'an answer of an unknown shape', response.status);
        throw new ExchangeError(NAME, path, String(response.status), 'an answer of an unknown shape', response.status);
      }
      if (parsed.retCode === '0') return parsed.result;
      if (SERVER_FAILED.has(parsed.retCode)) {
        if (method === 'POST') throw new Uncertain(NAME, path, parsed.retCode, `${parsed.retMsg ?? 'server error'}: look it up before sending it again`, response.status);
        if (attempt >= 3) throw new Busy(NAME, path, parsed.retCode, parsed.retMsg ?? 'server error', response.status);
        await wait(1_000 * attempt);
        continue;
      }
      throw this.refused(path, parsed.retCode, parsed.retMsg ?? '', response.status);
    }
  }

  /** A list read page by page (Bybit's `nextPageCursor`), at most `pages` pages. */
  private async pages<T>(path: string, params: Record<string, string | number | undefined>, row: z.ZodType<T>, limit: number, pages = 20): Promise<T[]> {
    const rows: T[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < pages; n += 1) {
      const result = page.parse(await this.request('GET', path, { ...params, limit, cursor }));
      rows.push(...z.array(row).parse(result.list));
      if (!result.nextPageCursor) break;
      cursor = result.nextPageCursor;
    }
    return rows;
  }

  /** A setting already as asked passes. */
  private async unlessUnchanged(send: () => Promise<unknown>): Promise<void> {
    try {
      await send();
    } catch (error) {
      if (!(error instanceof ExchangeError && UNCHANGED.has(error.code))) throw error;
    }
  }

  // ─── public ────────────────────────────────────────────────────────

  /** Every USDT perpetual, named `COIN-USDT`, one contract a coin (Bybit sizes orders in the coin). */
  async instruments(): Promise<InstrumentInfo[]> {
    const rows = await this.pages('/v5/market/instruments-info', { category: CATEGORY }, z.object({
      symbol: z.string(),
      contractType: optStr,
      status: optStr,
      baseCoin: z.string(),
      quoteCoin: optStr,
      settleCoin: optStr,
      priceFilter: z.object({ tickSize: str }),
      lotSizeFilter: z.object({ qtyStep: str, minOrderQty: str }),
      leverageFilter: z.object({ maxLeverage: str }).nullish(),
    }), 1000);
    return rows
      .filter(row => row.contractType === 'LinearPerpetual' && row.quoteCoin === 'USDT' && row.settleCoin === 'USDT')
      .map(row => {
        const instId = `${row.baseCoin}-USDT`;
        SYMBOLS.set(instId, row.symbol);
        INST_IDS.set(row.symbol, instId);
        return {
          instId, contractValue: '1', lotSize: row.lotSizeFilter.qtyStep, minSize: row.lotSizeFilter.minOrderQty, tickSize: row.priceFilter.tickSize,
          maxLeverage: Number(row.leverageFilter?.maxLeverage ?? 1), live: row.status === 'Trading',
        };
      });
  }

  async ticker(instId: string): Promise<Ticker> {
    const symbol = bybitSymbol(instId);
    const result = page.parse(await this.request('GET', '/v5/market/tickers', { category: CATEGORY, symbol }));
    const row = z.array(z.object({ symbol: z.string(), lastPrice: str, bid1Price: optStr, ask1Price: optStr })).parse(result.list).find(item => item.symbol === symbol);
    if (!row) throw new ExchangeError(NAME, '/v5/market/tickers', 'no-price', `no price for ${instId}`);
    return { last: row.lastPrice, bid: row.bid1Price, ask: row.ask1Price };
  }

  // ─── the sub-account ───────────────────────────────────────────────

  /**
   * What Bybit says about this key: `isMaster` (or `parentUid` "0") for the main account's own key,
   * `ips` ["*"] for a key bound to no IP, `expiredAt` only for a key bound to no IP.
   */
  async keyInfo(): Promise<KeyInfo> {
    const row = z.object({
      readOnly: int,
      userID: optStr,
      isMaster: z.boolean().nullish(),
      parentUid: optStr,
      ips: z.array(z.string()).nullish(),
      expiredAt: z.string().nullish(),
      permissions: z.record(z.string(), z.array(z.string()).nullish()).nullish(),
    }).parse(await this.request('GET', '/v5/user/query-api'));
    const expires = row.expiredAt ? Date.parse(row.expiredAt) : NaN;
    const trades = row.permissions ? [...(row.permissions.ContractTrade ?? []), ...(row.permissions.Derivatives ?? [])] : null;
    return {
      canTrade: row.readOnly !== 1 && (trades === null || trades.includes('Order') || trades.includes('DerivativesTrade')),
      accountId: row.userID,
      subAccount: typeof row.isMaster === 'boolean' ? !row.isMaster : row.parentUid === null ? null : row.parentUid !== '0',
      ipCount: row.ips === undefined || row.ips === null ? null : row.ips.includes('*') ? 0 : row.ips.filter(ip => ip.trim()).length,
      expiresAt: Number.isFinite(expires) && expires > 0 ? expires : null,
    };
  }

  /** The unified account's USDT: its equity, and what isolated margin leaves free (wallet − positions' and orders' margin − locked − bonus). */
  async balance(): Promise<Balance> {
    const result = page.parse(await this.request('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED', coin: 'USDT' }));
    const accounts = z.array(z.object({
      coin: z.array(z.object({
        coin: z.string(), equity: optStr, walletBalance: optStr, totalPositionIM: optStr, totalOrderIM: optStr, locked: optStr, bonus: optStr,
      })).nullish(),
    })).parse(result.list);
    const usdt = accounts.flatMap(account => account.coin ?? []).find(item => item.coin === 'USDT');
    // Bybit leaves out a coin with nothing in it.
    if (!usdt) return { equity: '0', available: '0' };
    const n = (value: string | null) => (value ? d(value) : ZERO);
    const available = n(usdt.walletBalance).minus(n(usdt.totalPositionIM)).minus(n(usdt.totalOrderIM)).minus(n(usdt.locked)).minus(n(usdt.bonus));
    return { equity: usdt.equity ?? usdt.walletBalance ?? '0', available: plain(available.gt(0) ? available : ZERO) };
  }

  private positionRows(params: { symbol: string } | { settleCoin: string }): Promise<PositionRow[]> {
    return this.pages('/v5/position/list', { category: CATEGORY, ...params }, positionRow, 200);
  }

  /**
   * Margin mode is the whole account's (`ISOLATED_MARGIN`); position mode is per symbol, so it is
   * read on BTCUSDT and on every open position (one-way: `positionIdx` 0 only).
   */
  async modes(): Promise<Modes> {
    const { marginMode } = z.object({ marginMode: z.string().nullish() }).parse(await this.request('GET', '/v5/account/info'));
    const rows = [...(await this.positionRows({ symbol: 'BTCUSDT' })), ...(await this.positionRows({ settleCoin: 'USDT' }))];
    const hedged = rows.some(row => row.positionIdx !== null && row.positionIdx !== 0);
    return {
      oneWay: !hedged,
      isolated: marginMode === 'ISOLATED_MARGIN',
      detail: `margin mode ${marginMode ?? 'unknown'}, positions ${hedged ? 'in hedge mode (both sides)' : 'one-way'}`,
    };
  }

  async setModes(): Promise<void> {
    const now = await this.modes();
    if (!now.oneWay) await this.unlessUnchanged(() => this.request('POST', '/v5/position/switch-mode', {}, { category: CATEGORY, coin: 'USDT', mode: 0 }));
    if (!now.isolated) {
      const path = '/v5/account/set-margin-mode';
      const result = z.object({ reasons: z.array(z.object({ reasonCode: optStr, reasonMsg: optStr })).nullish() }).nullish()
        .parse(await this.request('POST', path, {}, { setMarginMode: 'ISOLATED_MARGIN' }));
      const reason = result?.reasons?.[0];
      if (reason) throw new ExchangeError(NAME, path, reason.reasonCode ?? 'refused', reason.reasonMsg ?? 'the margin mode was not changed');
    }
  }

  /** One-way mode has one leverage for both sides. */
  async setLeverage(instId: string, leverage: number): Promise<void> {
    await this.unlessUnchanged(() => this.request('POST', '/v5/position/set-leverage', {}, {
      category: CATEGORY, symbol: bybitSymbol(instId), buyLeverage: String(leverage), sellLeverage: String(leverage),
    }));
  }

  async positions(instId?: string): Promise<PositionInfo[]> {
    const rows = await this.positionRows(instId ? { symbol: bybitSymbol(instId) } : { settleCoin: 'USDT' });
    return rows
      .filter(row => row.size !== null && d(row.size).gt(0))
      .map(row => ({
        instId: bybitInstId(row.symbol), contracts: row.side === 'Sell' ? plain(d(row.size!).neg()) : row.size!,
        entryPrice: positive(row.avgPrice) ? row.avgPrice : null, leverage: row.leverage ? Number(row.leverage) || null : null,
      }));
  }

  private realtime(params: Record<string, string | undefined>): Promise<OrderRow[]> {
    return this.pages('/v5/order/realtime', { category: CATEGORY, ...params }, orderRow, 50);
  }

  /** Orders on the book now: entries and reduce-only limits (any kind, so a triggered conditional limit placed by hand shows too). */
  async openOrders(instId?: string): Promise<OrderInfo[]> {
    const rows = await this.realtime(instId ? { symbol: bybitSymbol(instId) } : { settleCoin: 'USDT' });
    return rows.filter(row => LIVE_STATUS.has(row.orderStatus ?? '')).map(orderInfo);
  }

  /** An order by our id: open or recently closed (`realtime`), filled (`history`), or cancelled in the last 24 hours (`history` asked for them). */
  async findOrder(instId: string, clientOrderId: string): Promise<OrderInfo | null> {
    const symbol = bybitSymbol(instId);
    const reads: [string, Record<string, string>][] = [
      ['/v5/order/realtime', { symbol, orderLinkId: clientOrderId }],
      ['/v5/order/history', { symbol, orderLinkId: clientOrderId }],
      ['/v5/order/history', { symbol, orderLinkId: clientOrderId, orderStatus: 'Cancelled,Rejected,Deactivated' }],
    ];
    for (const [path, params] of reads) {
      const rows = z.array(orderRow).parse(page.parse(await this.request('GET', path, { category: CATEGORY, ...params, limit: 50 })).list);
      const hit = rows.find(row => row.orderLinkId === clientOrderId);
      if (hit) return orderInfo(hit);
    }
    return null;
  }

  /** Conditional orders waiting for their trigger: the stop-losses on positions, and anything else placed by hand (trigger null). */
  async stops(instId?: string): Promise<StopInfo[]> {
    const rows = await this.realtime({ ...(instId ? { symbol: bybitSymbol(instId) } : { settleCoin: 'USDT' }), orderFilter: 'StopOrder' });
    return rows.filter(row => row.orderStatus === 'Untriggered').map(row => ({
      stopId: row.orderId, clientOrderId: row.orderLinkId, instId: bybitInstId(row.symbol), side: sideOf(row.side), trigger: stopTrigger(row),
    }));
  }

  /** Fills from `since` on, newest first. Bybit answers 7 days from `startTime`, so it starts at most 7 days back. */
  async fills(since?: number): Promise<FillInfo[]> {
    const floor = this.now() - 7 * 86_400_000 + 60_000;
    const startTime = since === undefined ? undefined : Math.max(since, floor);
    const result = page.parse(await this.request('GET', '/v5/execution/list', { category: CATEGORY, settleCoin: 'USDT', startTime, limit: 100 }));
    return z.array(fillRow).parse(result.list)
      .filter(row => FILL_TYPES.has(row.execType ?? 'Trade') && (since === undefined || Number(row.execTime) >= since))
      .map(row => ({
        tradeId: row.execId, orderId: row.orderId, clientOrderId: row.orderLinkId, instId: bybitInstId(row.symbol), side: row.side === 'Sell' ? 'sell' : 'buy',
        price: row.execPrice, contracts: row.execQty, fee: row.execFee ?? '0', at: Number(row.execTime),
      }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 100);
  }

  // ─── orders ────────────────────────────────────────────────────────

  /** Places one limit. Anything not reduce-only carries its stop, for whatever part of it fills. */
  async placeOrder(order: NewOrder): Promise<{ orderId: string }> {
    assertProtected({ side: order.side, type: order.type, reduceOnly: order.reduceOnly, price: order.price, stop: order.stop });
    const path = '/v5/order/create';
    const body: Record<string, unknown> = {
      category: CATEGORY, symbol: bybitSymbol(order.instId), side: bybitSide(order.side), orderType: 'Limit', qty: order.size, price: order.price,
      timeInForce: order.type === 'post_only' ? 'PostOnly' : 'GTC', positionIdx: 0, reduceOnly: order.reduceOnly, orderLinkId: order.clientOrderId,
    };
    // Bybit takes no TP/SL on a reduce-only order.
    if (!order.reduceOnly) Object.assign(body, { stopLoss: order.stop, slTriggerBy: 'LastPrice', slOrderType: 'Market', tpslMode: 'Partial' });
    const { orderId } = z.object({ orderId: optStr }).parse(await this.request('POST', path, {}, body));
    if (!orderId) throw new Uncertain(NAME, path, 'no-id', 'no order id in the answer');
    return { orderId };
  }

  /** A stop-loss on the position: a conditional market order, reduce-only and close-on-trigger, for the size held now. */
  async placeStop(args: { instId: string; side: Side; trigger: string; clientOrderId: string }): Promise<{ stopId: string | null }> {
    assertStopKept(args.trigger);
    const path = '/v5/order/create';
    const held = (await this.positions(args.instId))[0];
    if (!held) throw new ExchangeError(NAME, path, 'no-position', `no position on ${args.instId} to protect`);
    const { orderId } = z.object({ orderId: optStr }).parse(await this.request('POST', path, {}, {
      category: CATEGORY, symbol: bybitSymbol(args.instId), side: bybitSide(args.side), orderType: 'Market', qty: plain(d(held.contracts).abs()),
      triggerPrice: args.trigger, triggerDirection: args.side === 'sell' ? 2 : 1, triggerBy: 'LastPrice', positionIdx: 0,
      reduceOnly: true, closeOnTrigger: true, orderLinkId: args.clientOrderId,
    }));
    return { stopId: orderId };
  }

  /** Moves the stop attached to a resting entry. A stop is never removed: Bybit's "0" is refused here. Bybit refuses it once the entry is partly filled. */
  async moveEntryStop(args: { instId: string; orderId: string; stop: string; requestId: string }): Promise<void> {
    assertStopKept(args.stop);
    await this.request('POST', '/v5/order/amend', {}, { category: CATEGORY, symbol: bybitSymbol(args.instId), orderId: args.orderId, stopLoss: args.stop, slTriggerBy: 'LastPrice' });
  }

  private async cancel(instId: string, orderId: string): Promise<'cancelled' | 'gone'> {
    try {
      await this.request('POST', '/v5/order/cancel', {}, { category: CATEGORY, symbol: bybitSymbol(instId), orderId });
      return 'cancelled';
    } catch (error) {
      if (isGone(error)) return 'gone';
      throw error;
    }
  }

  cancelOrder(instId: string, orderId: string): Promise<'cancelled' | 'gone'> {
    return this.cancel(instId, orderId);
  }

  /** A stop is a conditional order: cancelled the same way. */
  cancelStop(instId: string, stopId: string): Promise<'cancelled' | 'gone'> {
    return this.cancel(instId, stopId);
  }
}
