/**
 * KuCoin's Unified Trading Account (UTA) REST API, version 2, for one sub-account, signed with that
 * sub-account's own key: the `Exchange` (`src/exchange/types.ts`) on KuCoin's USDT-margined
 * perpetuals (`tradeType` FUTURES). Docs: https://www.kucoin.com/docs-new/v2/rest/introduction.md
 *
 * - The address is one constant, `https://api.kucoin.com`. KuCoin has no demo or testnet for the
 *   UTA API, so there is no `demo` venue: connecting to one throws. The dry mode and the tests hand
 *   a fake exchange in as `fetcher`; the host is still the constant.
 * - It may only make the calls on `ALLOWED`: no batch order, no cancel-all, no transfer, withdrawal
 *   or sub-account management, no account-mode change, and the place-order endpoint's `closeOrder`
 *   (a close at the market) is refused by the body check. The only way to open a position is
 *   `placeOrder`, which the two rules guard (`assertProtected` on the order, `assertBodyKucoin` on
 *   the exact body).
 * - The one market order it sends is a stop-loss: a conditional, reduce-only order on the position
 *   (`placeStop`), run at the market only when the last price crosses its trigger. An entry's
 *   stop-loss is attached to the entry itself (`slTriggerPrice`, a market stop: KuCoin takes no
 *   other kind for futures).
 * - The key, secret and passphrase live only in this object: never logged, never put in an error,
 *   never stored.
 * - Every answer is checked: KuCoin answers `{ code: "200000", data }`, and any other code is a
 *   refusal. Codes become the service's error kinds (`errors.ts`).
 * - Reads are retried on 429, 5xx, KuCoin's busy codes and timeouts. A write is never resent here:
 *   one that may or may not have reached KuCoin throws `Uncertain`, and the caller looks the order
 *   up by its clientOid before trying again.
 * - Spacing (https://www.kucoin.com/docs-new/rate-limit-rule-uta.md): KuCoin counts each endpoint's
 *   weight per pool. Public: 2000 per 30 s per IP (one gate for every sub-account in the process).
 *   Management (the private reads and settings): 2000 per 30 s per UID, so one gate per sub-account.
 *   UTA Trading (place, amend, cancel): a new sub-account's default is 10 a second, so one gate per
 *   sub-account. The UTA API is open to VIP1 users and above only.
 */

import { createHmac } from 'node:crypto';
import * as z from 'zod/v4';
import { d, plain } from '../../decimal';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../../exchange/errors';
import { RateGate } from '../../exchange/gate';
import { assertLimit, assertProtected, assertStopKept, positive, UnprotectedOrderError } from '../../exchange/guard';
import type { Balance, Exchange, FillInfo, InstrumentInfo, KeyInfo, Modes, NewOrder, OrderInfo, PositionInfo, Side, StopInfo, Ticker, Venue } from '../../exchange/types';
import { sleep } from '../../util';

/** KuCoin has one address for the UTA API, and no demo. */
export const KUCOIN_URLS = {
  live: 'https://api.kucoin.com',
} as const;

const NAME = 'kucoin';
export const NO_DEMO = 'KuCoin has no demo or testnet for its Unified Trading Account API: use "mode": "dry", or "live" (the conformance check on live costs real fees and needs the owner\'s yes)';

const INSTRUMENT = '/api/ua/v2/market/instrument';
const TICKER = '/api/ua/v2/market/ticker';
const API_KEY = '/api/ua/v2/user/api-key';
const ACCOUNT_MODE = '/api/ua/v2/account/mode';
const OVERVIEW = '/api/ua/v2/unified/account/overview';
const ASSETS = '/api/ua/v2/unified/account/balance';
const MARGIN_MODE = '/api/ua/v2/unified/position/margin-mode';
const LEVERAGE = '/api/ua/v2/unified/account/modify-leverage';
const POSITIONS = '/api/ua/v2/unified/position/open-list';
const OPEN_ORDERS = '/api/ua/v2/unified/order/open-list';
const ORDER_DETAIL = '/api/ua/v2/unified/order/detail';
const EXECUTIONS = '/api/ua/v2/unified/order/execution';
export const PLACE = '/api/ua/v2/unified/order/place';
export const AMEND = '/api/ua/v2/unified/order/amend';
const CANCEL = '/api/ua/v2/unified/order/cancel';

/** Every call this client may make, as "METHOD path", with its weight in KuCoin's rate-limit pool. */
export const WEIGHTS: Record<string, number> = {
  [`GET ${INSTRUMENT}`]: 4,
  [`GET ${TICKER}`]: 15,
  [`GET ${API_KEY}`]: 30,
  [`GET ${ACCOUNT_MODE}`]: 30,
  [`GET ${OVERVIEW}`]: 5,
  [`GET ${ASSETS}`]: 5,
  [`GET ${MARGIN_MODE}`]: 10,
  [`POST ${MARGIN_MODE}`]: 10,
  [`POST ${LEVERAGE}`]: 20,
  [`GET ${POSITIONS}`]: 3,
  [`GET ${OPEN_ORDERS}`]: 4,
  [`GET ${ORDER_DETAIL}`]: 4,
  [`GET ${EXECUTIONS}`]: 4,
  [`POST ${PLACE}`]: 1,
  [`POST ${AMEND}`]: 1,
  [`POST ${CANCEL}`]: 1,
};
export const ALLOWED = new Set(Object.keys(WEIGHTS));

const PUBLIC = /^GET \/api\/ua\/v2\/market\//;
const TRADING = /^POST \/api\/ua\/v2\/unified\/order\//;

const OK = '200000';
/** KuCoin's codes for a key it won't take (wrong key, passphrase or signature, IP not allowed, no permission, a v1 key): nothing more is sent with it until restart. */
const KEY_REFUSED = new Set(['400003', '400004', '400005', '400006', '400007', '400008']);
const DUPLICATE_CLIENT_ID = '116151';
/** Codes that pass by themselves: the clock, too many requests, KuCoin busy. Nothing was done. */
const BUSY = new Set(['400002', '429000', '429001', '400305', '111235', '110188']);
/** KuCoin's server errors and timeouts inside an answer: a write may or may not have been done. */
const SERVER = new Set(['500000', '502000', '503000', '504000', '111201']);
/** An order already filled, cancelled or unknown (cancelling one already being cancelled included). */
const GONE_CODES = new Set(['110179', '116052', '116101', '116102', '116050']);
const GONE = /not found|not exist|already (been )?(filled|cancel+ed|triggered|done|completed)|has been (filled|cancel+ed|triggered)/i;
const isGone = (error: unknown): boolean =>
  error instanceof ExchangeError && !(error instanceof Uncertain) && !(error instanceof KeyRejected) && !(error instanceof Busy) && !(error instanceof DuplicateClientId)
  && (GONE_CODES.has(error.code) || GONE.test(error.detail));

export interface KucoinKeys {
  key: string;
  secret: string;
  passphrase: string;
}

/** KuCoin's signature (key version 3): Base64 of the HMAC-SHA256 of timestamp + METHOD + path with its query + body. */
export function signKucoin(secret: string, timestamp: string, method: 'GET' | 'POST', pathWithQuery: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}${method}${pathWithQuery}${body}`).digest('base64');
}

/** A version-3 key's passphrase as sent: Base64 of the HMAC-SHA256 of the passphrase with the secret. */
export function signPassphrase(secret: string, passphrase: string): string {
  return createHmac('sha256', secret).update(passphrase).digest('base64');
}

/** `BTC-USDT` as KuCoin names the contract: `XBTUSDTM` (KuCoin's BTC is XBT; its USDT perpetuals end in USDTM). */
export function kucoinSymbol(instId: string): string {
  const match = /^([A-Z0-9]+)-USDT$/.exec(instId);
  if (!match) throw new Error(`kucoin: ${instId} is not a COIN-USDT perpetual`);
  return `${match[1] === 'BTC' ? 'XBT' : match[1]}USDTM`;
}

/** KuCoin's contract as trade-exec names it, or null for anything but a USDT perpetual. */
export function instIdOf(symbol: string): string | null {
  const match = /^([A-Z0-9]+)USDTM$/.exec(symbol);
  if (!match) return null;
  return `${match[1] === 'XBT' ? 'BTC' : match[1]}-USDT`;
}

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const AMEND_FIELDS = new Set(['symbol', 'orderId', 'clientOid', 'slTriggerPrice', 'slTriggerPriceType']);

/**
 * The two rules on the exact body about to be sent:
 * - `POST order/place`, a plain order: a LIMIT with its price (post-only or not), and unless it is
 *   reduce-only, a positive `slTriggerPrice` run at the market (no `slOrderPrice`). Never `closeOrder`.
 * - `POST order/place`, a conditional order (`triggerPrice`): only ever a stop-loss on the position,
 *   a reduce-only MARKET order that closes (a sell triggered on the way DOWN, a buy on the way UP),
 *   with our clientOid.
 * - `POST order/amend`: moves the stop and nothing else: a positive `slTriggerPrice`, no price, size
 *   or anything else changed.
 * Anything else is refused.
 */
export function assertBodyKucoin(path: string, body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UnprotectedOrderError('an order body that is not one object');
  const order = body as Record<string, unknown>;
  if (path === AMEND) {
    const extra = Object.keys(order).filter(key => !AMEND_FIELDS.has(key));
    if (extra.length) throw new UnprotectedOrderError(`an amend only moves the stop: it never sends ${extra.join(', ')}`);
    if (!positive(textOf(order.slTriggerPrice))) throw new UnprotectedOrderError('a stop is moved, never removed');
    return;
  }
  if (path !== PLACE) throw new UnprotectedOrderError(`no order is sent to ${path}`);
  if ('closeOrder' in order) throw new UnprotectedOrderError('closeOrder is never sent: it closes the position at the market');
  if (order.tradeType !== 'FUTURES') throw new UnprotectedOrderError(`an order of trade type ${String(order.tradeType)}: only FUTURES are traded`);
  if ('triggerPrice' in order || 'triggerDirection' in order || 'triggerPriceType' in order) {
    // A stop-loss on the position: the one order that runs at the market, and only once triggered.
    if (order.orderType !== 'MARKET') throw new UnprotectedOrderError('a conditional order is only ever a stop-loss, run at the market');
    if (order.reduceOnly !== true) throw new UnprotectedOrderError('a conditional order that is not reduce-only could open a position');
    if (!positive(textOf(order.triggerPrice))) throw new UnprotectedOrderError('a stop-loss needs its trigger price');
    const closing = order.side === 'SELL' ? 'DOWN' : order.side === 'BUY' ? 'UP' : null;
    if (!closing || order.triggerDirection !== closing) throw new UnprotectedOrderError(`a conditional ${String(order.side)} triggered ${String(order.triggerDirection)} is not a stop-loss`);
    if (!textOf(order.clientOid)) throw new UnprotectedOrderError('a stop-loss carries our clientOid');
    for (const field of ['price', 'slTriggerPrice', 'tpTriggerPrice', 'postOnly']) {
      if (field in order) throw new UnprotectedOrderError(`a stop-loss never sends ${field}`);
    }
    return;
  }
  const type = order.orderType === 'LIMIT' ? (order.postOnly === true ? 'post_only' : 'limit') : String(order.orderType).toLowerCase();
  assertLimit({ type, price: textOf(order.price) });
  if (order.reduceOnly === true) return;
  if (!positive(textOf(order.slTriggerPrice))) throw new UnprotectedOrderError('the order body has no stop-loss');
  if ('slOrderPrice' in order) throw new UnprotectedOrderError('the order body\'s stop-loss is not a market stop (slOrderPrice is set)');
}

/** The body as sent. The amend's `slTriggerPrice` is a number in KuCoin's docs: written bare, with its exact digits. */
export function bodyText(path: string, body: unknown): string {
  const text = JSON.stringify(body ?? {});
  return path === AMEND ? text.replace(/"slTriggerPrice":"(\d+(?:\.\d+)?)"/, '"slTriggerPrice":$1') : text;
}

/** Public: 2000 weight per 30 s per IP. 60 at once, then 58 a second, is at most 1,825 in any 30 s. */
export const IP_GATE = new RateGate(17, 60);
/** Management: 2000 weight per 30 s per UID, so per sub-account, shared by its two clients. */
export const manageGate = (): RateGate => new RateGate(17, 60);
/** UTA Trading: a new sub-account's default is 10 a second. 2 at once, then one per 150 ms, is at most 9. */
export const tradeGate = (): RateGate => new RateGate(150, 2);

/** Each of our orders' clientOid by KuCoin's order id: KuCoin's fills may come without it. Shared by a sub-account's two clients. */
export class OidCache {
  private readonly ids = new Map<string, string | null>();
  constructor(private readonly max = 5_000) {}
  has(orderId: string): boolean {
    return this.ids.has(orderId);
  }
  get(orderId: string): string | null {
    return this.ids.get(orderId) ?? null;
  }
  set(orderId: string, clientOid: string | null): void {
    this.ids.delete(orderId);
    this.ids.set(orderId, clientOid);
    if (this.ids.size > this.max) this.ids.delete(this.ids.keys().next().value!);
  }
}

const envelope = z.object({ code: z.union([z.string(), z.number()]).transform(String), msg: z.string().nullish(), data: z.unknown().optional() });
const str = z.union([z.string(), z.number()]).transform(String);
/** KuCoin writes an empty field as "": null here. */
const optStr = z.union([z.string(), z.number()]).nullish().transform(value => (value === undefined || value === null || value === '' ? null : String(value)));
const flag = z.union([z.boolean(), z.string()]).nullish().transform(value => value === true || value === 'true');

const orderRow = z.object({
  orderId: str,
  clientOid: optStr,
  symbol: z.string(),
  side: optStr,
  orderType: optStr,
  price: optStr,
  size: optStr,
  filledSize: optStr,
  reduceOnly: flag,
  postOnly: flag,
  status: optStr,
  slTriggerPrice: optStr,
  triggerDirection: optStr,
  triggerPrice: optStr,
});
type OrderRow = z.infer<typeof orderRow>;
const orderList = z.object({ items: z.array(orderRow).nullish() }).nullish();

const fillRow = z.object({
  symbol: z.string(),
  orderId: str,
  tradeId: str,
  side: optStr,
  price: str,
  size: str,
  fee: optStr,
  executionTime: str,
  clientOid: optStr,
});

const positionRow = z.object({ symbol: z.string(), size: str, entryPrice: optStr, leverage: optStr });
const marginRows = z.object({ items: z.array(z.object({ symbol: z.string(), marginMode: optStr, code: optStr, msg: optStr })).nullish() }).nullish();

const sideOf = (value: string | null): Side => (value?.toUpperCase() === 'SELL' ? 'sell' : 'buy');
/** KuCoin's order status: 0 not triggered, 1 triggered, 2 live, 3 filled, 4 partly filled, 5 cancelled, 6 partly filled then cancelled. */
const ORDER_STATES: Record<string, OrderInfo['state']> = { '2': 'open', '3': 'filled', '4': 'partially_filled', '5': 'canceled', '6': 'canceled' };
const SUCCESS = new Set(['200000', '0']);

function orderInfo(row: OrderRow): OrderInfo {
  const kind = row.orderType?.toUpperCase();
  return {
    orderId: row.orderId, clientOrderId: row.clientOid, instId: instIdOf(row.symbol) ?? row.symbol, side: sideOf(row.side),
    type: kind === 'LIMIT' ? (row.postOnly ? 'post_only' : 'limit') : kind === 'MARKET' ? 'market' : 'other',
    price: row.price, size: row.size ?? '0', filled: row.filledSize ?? '0', reduceOnly: row.reduceOnly,
    stop: positive(row.slTriggerPrice) ? row.slTriggerPrice : null, state: ORDER_STATES[row.status ?? ''] ?? 'other',
  };
}

export interface KucoinClientOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The process's public gate; tests give their own. */
  ipGate?: RateGate;
  /** The sub-account's Management gate, shared by its clients (`manageGate()`). */
  manageGate?: RateGate;
  /** The sub-account's trading gate, shared by its clients (`tradeGate()`). */
  tradeGate?: RateGate;
  /** Our orders' clientOid by order id, shared by the sub-account's clients. */
  oids?: OidCache;
  timeoutMs?: number;
  /** The reconciler's client: its requests wait for the snapshots'. */
  low?: boolean;
}

export class KucoinClient implements Exchange {
  readonly exchange = NAME;
  requests = 0;
  readonly baseUrl: string;
  private readonly manage: RateGate;
  private readonly trades: RateGate;
  private readonly oids: OidCache;
  private rejected: KeyRejected | null = null;

  constructor(
    readonly venue: Venue,
    private readonly keys: KucoinKeys | null,
    private readonly options: KucoinClientOptions = {}
  ) {
    if (venue !== 'live') throw new Error(NO_DEMO);
    this.baseUrl = KUCOIN_URLS.live;
    this.manage = options.manageGate ?? manageGate();
    this.trades = options.tradeGate ?? tradeGate();
    this.oids = options.oids ?? new OidCache();
  }

  get keyRejected(): boolean {
    return this.rejected !== null;
  }

  /** KuCoin's refusal as the service's error kind. */
  private refused(path: string, code: string, message: string, status: number | null): ExchangeError {
    if (KEY_REFUSED.has(code) || (status === 401 && !BUSY.has(code))) return (this.rejected = new KeyRejected(NAME, path, code, message || 'the key was refused', status));
    if (code === DUPLICATE_CLIENT_ID) return new DuplicateClientId(NAME, path, code, message, status);
    if (BUSY.has(code)) return new Busy(NAME, path, code, message, status);
    return new ExchangeError(NAME, path, code, message, status);
  }

  private async request(method: 'GET' | 'POST', path: string, params: Record<string, string | number | undefined> = {}, body?: unknown): Promise<unknown> {
    const call = `${method} ${path}`;
    if (!ALLOWED.has(call)) throw new Error(`this client may not call ${call}`);
    if (method === 'POST' && (path === PLACE || path === AMEND)) assertBodyKucoin(path, body);
    const isPublic = PUBLIC.test(call);
    if (!isPublic && !this.keys) throw new Error(`${call} needs a key, and this client has none`);
    if (!isPublic && this.rejected) throw this.rejected;
    const now = this.options.now ?? Date.now;
    const wait = this.options.sleep ?? sleep;
    const gate = isPublic ? (this.options.ipGate ?? IP_GATE) : TRADING.test(call) ? this.trades : this.manage;
    const weight = WEIGHTS[call] ?? 1;
    const low = this.options.low === true;
    const query = Object.entries(params).filter(([, value]) => value !== undefined && value !== '');
    const pathWithQuery = query.length ? `${path}?${query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')}` : path;
    const sent = method === 'POST' ? bodyText(path, body) : '';
    for (let attempt = 1; ; attempt += 1) {
      for (let unit = 0; unit < weight; unit += 1) await gate.pass(low);
      this.requests += 1;
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'trade-exec/0.1' };
      if (!isPublic && this.keys) {
        const timestamp = String(now());
        headers['KC-API-KEY'] = this.keys.key;
        headers['KC-API-SIGN'] = signKucoin(this.keys.secret, timestamp, method, pathWithQuery, sent);
        headers['KC-API-TIMESTAMP'] = timestamp;
        headers['KC-API-PASSPHRASE'] = signPassphrase(this.keys.secret, this.keys.passphrase);
        headers['KC-API-KEY-VERSION'] = '3';
      }
      let response: Response;
      try {
        response = await (this.options.fetcher ?? fetch)(`${this.baseUrl}${pathWithQuery}`, {
          method, headers, body: method === 'POST' ? sent : undefined, signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
        });
      } catch (error) {
        const why = error instanceof Error ? error.name : 'network';
        if (method === 'POST') throw new Uncertain(NAME, path, 'network', `${why}: look it up before sending it again`);
        if (attempt >= 3) throw new Busy(NAME, path, 'network', `${why}, ${attempt} times`);
        await wait(500 * attempt);
        continue;
      }
      if (response.status === 429) {
        // Over a rate limit (or KuCoin overloaded): refused, nothing done.
        if (method === 'GET' && attempt < 3) {
          await wait(Math.max(Number(response.headers.get('gw-ratelimit-reset') ?? 0), 1_000 * attempt));
          continue;
        }
        throw new Busy(NAME, path, '429', `too many requests${method === 'GET' ? `, ${attempt} times` : ''}`, 429);
      }
      if (response.status >= 500) {
        if (method === 'POST') throw new Uncertain(NAME, path, String(response.status), 'answered with an error: look it up before sending it again', response.status);
        if (attempt >= 3) throw new Busy(NAME, path, String(response.status), `answered ${response.status} ${attempt} times`, response.status);
        await wait(1_000 * attempt);
        continue;
      }
      let parsed: z.infer<typeof envelope>;
      try {
        parsed = envelope.parse(await response.json());
      } catch {
        if (response.status === 401) {
          this.rejected = new KeyRejected(NAME, path, '401', 'the key was refused', 401);
          throw this.rejected;
        }
        if (method === 'POST') throw new Uncertain(NAME, path, String(response.status), 'an answer of an unknown shape', response.status);
        throw new ExchangeError(NAME, path, String(response.status), 'an answer of an unknown shape', response.status);
      }
      if (parsed.code === OK) return parsed.data;
      if (SERVER.has(parsed.code)) {
        if (method === 'POST') throw new Uncertain(NAME, path, parsed.code, `${parsed.msg ?? 'server error'}: look it up before sending it again`, response.status);
        if (attempt >= 3) throw new Busy(NAME, path, parsed.code, `${parsed.msg ?? 'server error'}, ${attempt} times`, response.status);
        await wait(1_000 * attempt);
        continue;
      }
      if (BUSY.has(parsed.code) && method === 'GET' && attempt < 3) {
        await wait(1_000 * attempt);
        continue;
      }
      throw this.refused(path, parsed.code, parsed.msg ?? '', response.status);
    }
  }

  // ─── public ────────────────────────────────────────────────────────

  /** KuCoin's USDT-margined linear perpetuals (`…USDTM`). `unitSize` is a contract's size in the coin; orders are whole lots of contracts. */
  async instruments(): Promise<InstrumentInfo[]> {
    const { list } = z.object({
      list: z.array(z.object({
        symbol: z.string(), unitSize: str, lotSize: str, tickSize: str, maxLeverage: optStr, tradingStatus: optStr, marketStage: optStr,
        settlementCurrency: optStr, isInverse: z.boolean().nullish(),
      })).nullish(),
    }).parse(await this.request('GET', INSTRUMENT, { tradeType: 'FUTURES' }));
    const out: InstrumentInfo[] = [];
    for (const row of list ?? []) {
      const instId = instIdOf(row.symbol);
      if (!instId || row.isInverse === true || (row.settlementCurrency && row.settlementCurrency !== 'USDT')) continue;
      out.push({
        instId, contractValue: row.unitSize, lotSize: row.lotSize, minSize: row.lotSize, tickSize: row.tickSize,
        maxLeverage: Number(row.maxLeverage) || 1,
        // A pre-market contract trades under other price rules than the perpetual the engine prices.
        live: row.tradingStatus === 'Open' && row.marketStage !== 'PRE_MARKET',
      });
    }
    return out;
  }

  async ticker(instId: string): Promise<Ticker> {
    const symbol = kucoinSymbol(instId);
    const { list } = z.object({ list: z.array(z.object({ symbol: z.string(), lastPrice: optStr, bestBidPrice: optStr, bestAskPrice: optStr })).nullish() })
      .parse(await this.request('GET', TICKER, { tradeType: 'FUTURES', symbol }));
    const row = list?.find(item => item.symbol === symbol);
    if (!row?.lastPrice) throw new ExchangeError(NAME, TICKER, 'no-price', `no price for ${instId}`);
    return { last: row.lastPrice, bid: row.bestBidPrice, ask: row.bestAskPrice };
  }

  // ─── the sub-account ───────────────────────────────────────────────

  /**
   * What KuCoin says about this key (`GET /api/ua/v2/user/api-key`). Trading in the UTA needs the
   * `Unified` permission; `parentUid` is empty and `isMaster` true for the main account's own key.
   */
  async keyInfo(): Promise<KeyInfo> {
    const row = z.object({
      uid: optStr,
      parentUid: optStr,
      isMaster: z.boolean().nullish(),
      permission: optStr,
      ipWhitelist: z.string().nullish(),
      expiredAt: optStr,
    }).parse(await this.request('GET', API_KEY));
    const permissions = (row.permission ?? '').split(',').map(item => item.trim());
    const expires = row.expiredAt ? Number(row.expiredAt) : 0;
    return {
      canTrade: permissions.includes('Unified'),
      accountId: row.uid,
      subAccount: typeof row.isMaster === 'boolean' ? !row.isMaster : row.parentUid !== null ? true : null,
      ipCount: row.ipWhitelist === undefined || row.ipWhitelist === null ? null : row.ipWhitelist.split(',').filter(ip => ip.trim()).length,
      expiresAt: expires > 0 ? expires : null,
    };
  }

  /** The USDT equity of the unified account, and its margin free for futures (KuCoin's `availableMargin`). */
  async balance(): Promise<Balance> {
    const overview = z.object({ equity: optStr, availableMargin: optStr }).parse(await this.request('GET', OVERVIEW));
    const assets = z.object({
      accounts: z.array(z.object({ currencies: z.array(z.object({ currency: z.string(), equity: optStr, available: optStr })).nullish() })).nullish(),
    }).nullish().parse(await this.request('GET', ASSETS));
    const usdt = (assets?.accounts ?? []).flatMap(account => account.currencies ?? []).find(item => item.currency === 'USDT');
    const equity = usdt?.equity ?? overview.equity;
    if (!equity) throw new ExchangeError(NAME, ASSETS, 'no-equity', 'no USDT equity in the answer');
    return { equity, available: overview.availableMargin ?? usdt?.available ?? '0' };
  }

  private async accountMode(): Promise<string | null> {
    return z.object({ selfAccountMode: optStr }).parse(await this.request('GET', ACCOUNT_MODE)).selfAccountMode;
  }

  /** Each USDT contract's margin mode (KuCoin sets it per contract), or one contract's. */
  private async marginModes(symbol?: string): Promise<{ symbol: string; marginMode: string | null }[]> {
    const data = marginRows.parse(await this.request('GET', MARGIN_MODE, { symbol }));
    return (data?.items ?? []).filter(item => instIdOf(item.symbol) !== null);
  }

  /** Sets contracts to isolated margin, 20 to a request (KuCoin takes them comma-separated). */
  private async setIsolated(symbols: string[]): Promise<void> {
    for (let start = 0; start < symbols.length; start += 20) {
      const chunk = symbols.slice(start, start + 20);
      const data = marginRows.parse(await this.request('POST', MARGIN_MODE, {}, { symbol: chunk.join(','), marginMode: 'ISOLATED' }));
      const failed = (data?.items ?? []).find(item => item.code !== null && !SUCCESS.has(item.code));
      if (failed) throw new ExchangeError(NAME, MARGIN_MODE, failed.code!, `${failed.symbol}: ${failed.msg ?? 'not set to isolated'}`);
    }
  }

  /**
   * A unified account's futures are one-way only (KuCoin's UTA has no hedge mode), so one-way means
   * the sub-account is a Unified Trading Account. Isolated means every USDT contract is set to
   * isolated margin, which KuCoin keeps per contract.
   */
  async modes(): Promise<Modes> {
    const mode = await this.accountMode();
    if (mode !== 'UNIFIED') return { oneWay: false, isolated: false, detail: `account mode ${mode ?? 'unknown'}: the sub-account must be a Unified Trading Account` };
    const rows = await this.marginModes();
    const cross = rows.filter(row => row.marginMode !== 'ISOLATED');
    const isolated = rows.length > 0 && cross.length === 0;
    const margin = !rows.length
      ? 'no contract\'s margin mode listed'
      : isolated
        ? `ISOLATED on all ${rows.length} USDT contracts`
        : `not ISOLATED on ${cross.length} of ${rows.length} USDT contracts (${cross.slice(0, 3).map(row => row.symbol).join(', ')}${cross.length > 3 ? ', …' : ''})`;
    return { oneWay: true, isolated, detail: `account mode UNIFIED (one-way), margin mode ${margin}` };
  }

  /** Sets every USDT contract to isolated margin. The account mode is the person's to change on KuCoin: this client never changes it. */
  async setModes(): Promise<void> {
    const mode = await this.accountMode();
    if (mode !== 'UNIFIED') {
      throw new ExchangeError(NAME, ACCOUNT_MODE, 'not-unified', `the sub-account is in ${mode ?? 'an unknown'} mode: switch it to the Unified Trading Account on KuCoin (VIP1 and above)`);
    }
    const rows = await this.marginModes();
    const symbols = rows.length
      ? rows.filter(row => row.marginMode !== 'ISOLATED').map(row => row.symbol)
      : (await this.instruments()).map(row => kucoinSymbol(row.instId));
    await this.setIsolated(symbols);
  }

  /** Leverage for new positions on the contract. KuCoin's order takes the contract's margin mode, so it is set to isolated first when it is not. */
  async setLeverage(instId: string, leverage: number): Promise<void> {
    const symbol = kucoinSymbol(instId);
    const [row] = await this.marginModes(symbol);
    if (row?.marginMode !== 'ISOLATED') await this.setIsolated([symbol]);
    const data = z.object({ code: optStr }).nullish().parse(await this.request('POST', LEVERAGE, {}, { symbol, leverage: String(leverage) }));
    if (data?.code && !SUCCESS.has(data.code)) throw this.refused(LEVERAGE, data.code, `leverage ${leverage} not set`, null);
  }

  async positions(instId?: string): Promise<PositionInfo[]> {
    const data = await this.request('GET', POSITIONS, { symbol: instId ? kucoinSymbol(instId) : undefined });
    const rows = z.array(positionRow).parse(Array.isArray(data) ? data : (z.object({ items: z.array(z.unknown()).nullish() }).nullish().parse(data)?.items ?? []));
    return rows
      .filter(row => !d(row.size).isZero() && instIdOf(row.symbol) !== null && (!instId || instIdOf(row.symbol) === instId))
      .map(row => ({ instId: instIdOf(row.symbol)!, contracts: plain(d(row.size)), entryPrice: row.entryPrice, leverage: row.leverage ? Number(row.leverage) || null : null }));
  }

  private async openList(filter: 'NORMAL' | 'ADVANCED', instId?: string): Promise<OrderRow[]> {
    const data = orderList.parse(await this.request('GET', OPEN_ORDERS, { tradeType: 'FUTURES', symbol: instId ? kucoinSymbol(instId) : undefined, orderFilter: filter, pageSize: 200 }));
    return data?.items ?? [];
  }

  /** Resting limit (and market) orders, each with the stop-loss attached to it. Conditional orders are `stops()`. */
  async openOrders(instId?: string): Promise<OrderInfo[]> {
    return (await this.openList('NORMAL', instId)).map(orderInfo);
  }

  private async detail(symbol: string, by: { orderId: string } | { clientOid: string }): Promise<OrderRow | null> {
    try {
      const data = await this.request('GET', ORDER_DETAIL, { tradeType: 'FUTURES', symbol, ...by });
      return data ? orderRow.parse(data) : null;
    } catch (error) {
      if (isGone(error)) return null;
      throw error;
    }
  }

  /**
   * An order by our clientOid, open or done. KuCoin keeps a cancelled order that never filled for
   * 2 hours, and an order with fills for 7 days: past that it is null, as if never placed.
   */
  async findOrder(instId: string, clientOrderId: string): Promise<OrderInfo | null> {
    const row = await this.detail(kucoinSymbol(instId), { clientOid: clientOrderId });
    if (!row) return null;
    this.oids.set(row.orderId, row.clientOid);
    return orderInfo(row);
  }

  /**
   * Stop-losses resting on positions: KuCoin's conditional (ADVANCED) orders. A reduce-only one
   * that sells on the way down or buys on the way up is a stop-loss; any other (a take-profit
   * trigger, or a conditional entry placed by hand) is listed with trigger null. An entry's attached
   * stop shows here once the entry fills, as a conditional order of KuCoin's own, without our id.
   */
  async stops(instId?: string): Promise<StopInfo[]> {
    return (await this.openList('ADVANCED', instId)).map(row => {
      const side = sideOf(row.side);
      const losing = row.triggerDirection === (side === 'sell' ? 'DOWN' : 'UP');
      return {
        stopId: row.orderId, clientOrderId: row.clientOid, instId: instIdOf(row.symbol) ?? row.symbol, side,
        trigger: row.reduceOnly && losing && positive(row.triggerPrice) ? row.triggerPrice : null,
      };
    });
  }

  /** Our clientOid of a fill's order, looked up once when KuCoin's fill comes without it. */
  private async clientOidOf(symbol: string, orderId: string): Promise<string | null> {
    if (this.oids.has(orderId)) return this.oids.get(orderId);
    const row = await this.detail(symbol, { orderId });
    this.oids.set(orderId, row?.clientOid ?? null);
    return row?.clientOid ?? null;
  }

  /** Fills from `since` (ms; KuCoin's default is the last 7 days), newest first, at most 100. */
  async fills(since?: number): Promise<FillInfo[]> {
    const data = z.object({ items: z.array(fillRow).nullish() }).nullish().parse(await this.request('GET', EXECUTIONS, { tradeType: 'FUTURES', startAt: since, pageSize: 100 }));
    const rows = (data?.items ?? [])
      .map(row => ({ row, instId: instIdOf(row.symbol), at: Math.round(Number(row.executionTime) / 1_000_000) }))
      .filter(item => item.instId !== null && (since === undefined || item.at >= since))
      .sort((a, b) => b.at - a.at)
      .slice(0, 100);
    let lookups = 0;
    const out: FillInfo[] = [];
    for (const { row, instId, at } of rows) {
      let clientOrderId = row.clientOid;
      if (clientOrderId) this.oids.set(row.orderId, clientOrderId);
      else if (this.oids.has(row.orderId) || lookups++ < 20) clientOrderId = await this.clientOidOf(row.symbol, row.orderId);
      out.push({
        tradeId: row.tradeId, orderId: row.orderId, clientOrderId, instId: instId!, side: row.side?.toLowerCase() ?? '',
        price: row.price, contracts: row.size, fee: row.fee ?? '0', at,
      });
    }
    return out;
  }

  // ─── orders ────────────────────────────────────────────────────────

  /** Places one limit order, isolated, sized in contracts. Anything not reduce-only carries its stop-loss, run at the market. */
  async placeOrder(order: NewOrder): Promise<{ orderId: string }> {
    assertProtected({ side: order.side, type: order.type, reduceOnly: order.reduceOnly, price: order.price, stop: order.stop });
    const body: Record<string, unknown> = {
      tradeType: 'FUTURES', symbol: kucoinSymbol(order.instId), side: order.side.toUpperCase(), orderType: 'LIMIT',
      size: order.size, sizeUnit: 'UNIT', price: order.price, timeInForce: 'GTC', postOnly: order.type === 'post_only',
      reduceOnly: order.reduceOnly, marginMode: 'ISOLATED', clientOid: order.clientOrderId,
    };
    if (!order.reduceOnly) Object.assign(body, { slTriggerPrice: order.stop, slTriggerPriceType: 'TP' });
    const row = z.object({ orderId: optStr }).nullish().parse(await this.request('POST', PLACE, {}, body));
    if (!row?.orderId) throw new Uncertain(NAME, PLACE, 'no-id', 'no order id in the answer');
    this.oids.set(row.orderId, order.clientOrderId);
    return { orderId: row.orderId };
  }

  /**
   * A stop-loss on the position: a conditional reduce-only market order sized to the position as it
   * is now, triggered when the last price crosses `trigger` (a sell on the way down, a buy on the way
   * up). KuCoin's `closeOrder` (the whole position, whatever its size) is never sent.
   */
  async placeStop(args: { instId: string; side: Side; trigger: string; clientOrderId: string }): Promise<{ stopId: string | null }> {
    assertStopKept(args.trigger);
    const [held] = await this.positions(args.instId);
    if (!held) throw new ExchangeError(NAME, PLACE, 'no-position', `no ${args.instId} position to protect`);
    const long = d(held.contracts).gt(0);
    if (args.side !== (long ? 'sell' : 'buy')) throw new ExchangeError(NAME, PLACE, 'wrong-side', `a ${args.side} stop does not close a ${long ? 'long' : 'short'}`);
    const row = z.object({ orderId: optStr }).nullish().parse(await this.request('POST', PLACE, {}, {
      tradeType: 'FUTURES', symbol: kucoinSymbol(args.instId), side: args.side.toUpperCase(), orderType: 'MARKET',
      size: plain(d(held.contracts).abs()), sizeUnit: 'UNIT', reduceOnly: true, marginMode: 'ISOLATED', clientOid: args.clientOrderId,
      triggerDirection: long ? 'DOWN' : 'UP', triggerPrice: args.trigger, triggerPriceType: 'TP',
    }));
    return { stopId: row?.orderId ?? null };
  }

  /**
   * Moves the stop attached to a resting entry (`POST order/amend`, the stop alone). KuCoin takes
   * an amend and applies it after answering: `openOrders()` shows the new stop once it is done. A
   * stop is never removed: an empty or zero stop is refused before sending. KuCoin's amend has no
   * request id, so `requestId` is not sent.
   */
  async moveEntryStop(args: { instId: string; orderId: string; stop: string; requestId: string }): Promise<void> {
    assertStopKept(args.stop);
    const row = z.object({ orderId: optStr }).nullish().parse(await this.request('POST', AMEND, {}, {
      symbol: kucoinSymbol(args.instId), orderId: args.orderId, slTriggerPrice: args.stop, slTriggerPriceType: 'TP',
    }));
    if (!row?.orderId) throw new Uncertain(NAME, AMEND, 'no-id', 'no order id in the answer: look the order up');
  }

  private async cancel(instId: string, orderId: string): Promise<'cancelled' | 'gone'> {
    try {
      await this.request('POST', CANCEL, {}, { tradeType: 'FUTURES', symbol: kucoinSymbol(instId), orderId });
      return 'cancelled';
    } catch (error) {
      if (isGone(error)) return 'gone';
      throw error;
    }
  }

  async cancelOrder(instId: string, orderId: string): Promise<'cancelled' | 'gone'> {
    return this.cancel(instId, orderId);
  }

  /** A conditional order is cancelled by its order id, through the same endpoint as any order. */
  async cancelStop(instId: string, stopId: string): Promise<'cancelled' | 'gone'> {
    return this.cancel(instId, stopId);
  }
}
