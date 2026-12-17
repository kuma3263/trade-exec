/**
 * Bitget's REST API (Classic account, API v2 "mix", USDT-margined perpetuals) for one sub-account,
 * signed with that sub-account's own key: the `Exchange` (`src/exchange/types.ts`) on Bitget.
 *
 * - One address, `https://api.bitget.com`, for both modes: demo trading is the same host with the
 *   header `paptrading: 1` on every request, set by the mode and nothing else. No setting, argument
 *   or variable gives the client another host or turns the header off.
 * - It may only make the calls on `ALLOWED`: no transfer, no withdrawal, no batch order, no plan
 *   (trigger) order, no flash close or reversal (market orders), so the only way to open a position
 *   is `placeOrder`, which the two rules guard (`assertProtected` on the order, `assertBodyBitget`
 *   on the exact body of every order call).
 * - Classic sub-accounts only: a sub-account upgraded to the Unified Trading Account answers the v2
 *   calls with an error, and the error says to make it a Classic one.
 * - The key, secret and passphrase live only in this object: never logged, never put in an error,
 *   never stored.
 * - Bitget answers a refusal with HTTP 400 and its own `code` ("00000" is success). Codes become
 *   the service's error kinds (`errors.ts`).
 * - Reads are retried on 429, 5xx and timeouts. A write is never resent here: a write that may or
 *   may not have reached Bitget throws `Uncertain`, and the caller looks the order up by its
 *   clientOid before trying again.
 *
 * Bitget's own ways, and what this client does with them:
 * - Sizes are in the coin (`contractValue` 1, the coin's step as `lotSize`); names are BTCUSDT.
 * - Margin mode is per coin: `setLeverage` makes the coin isolated first.
 * - An entry's stop is `presetStopLossPrice` with no execute price (a market stop). What it becomes
 *   once the entry fills is the position's own stop-loss (`pos_loss`). Bitget's help pages say a
 *   limit order's preset TP/SL is placed only once the order has filled completely: a part filled
 *   would have no stop. That is why the client is not in the registry (`index.ts`) until a demo
 *   test with a partly filled entry shows otherwise; the conformance check fills whole orders only.
 * - A stop on a position is a `loss_plan` sized to the position now (a `pos_loss` can't be placed
 *   while one exists, so "the new one first, then the old one off" could not work with it).
 * - `modify-order` asks for a new client id: it is sent the order's own, so the order keeps ours.
 * - `cancel-plan-order` without `orderIdList` cancels every plan on the coin: the body check refuses
 *   one without exactly one id.
 * - A client id is unique only among open orders, and fills don't carry it: the client keeps which
 *   order is which id (shared by a sub-account's two clients) and looks the rest up.
 * - Spacing: Bitget counts per UID (10 a second per endpoint; positions 5, the key's info 1) and
 *   public data per IP (20 a second).
 */

import { createHmac } from 'node:crypto';
import * as z from 'zod/v4';
import { d, plain } from '../../decimal';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../../exchange/errors';
import { RateGate } from '../../exchange/gate';
import { assertLimit, assertProtected, assertStopKept, positive, UnprotectedOrderError } from '../../exchange/guard';
import type { Balance, Exchange, FillInfo, InstrumentInfo, KeyInfo, Modes, NewOrder, OrderInfo, PositionInfo, Side, StopInfo, Ticker, Venue } from '../../exchange/types';
import { sleep } from '../../util';

/** Live and demo are one host: demo is the header `paptrading: 1`. */
export const BITGET_URLS = {
  live: 'https://api.bitget.com',
  demo: 'https://api.bitget.com',
} as const;

const PRODUCT = 'USDT-FUTURES';
const MARGIN_COIN = 'USDT';
const NAME = 'bitget';

export const PATHS = {
  contracts: '/api/v2/mix/market/contracts',
  ticker: '/api/v2/mix/market/ticker',
  keyInfo: '/api/v2/spot/account/info',
  accounts: '/api/v2/mix/account/accounts',
  account: '/api/v2/mix/account/account',
  setMarginMode: '/api/v2/mix/account/set-margin-mode',
  setPositionMode: '/api/v2/mix/account/set-position-mode',
  setAssetMode: '/api/v2/mix/account/set-asset-mode',
  setLeverage: '/api/v2/mix/account/set-leverage',
  positions: '/api/v2/mix/position/all-position',
  placeOrder: '/api/v2/mix/order/place-order',
  modifyOrder: '/api/v2/mix/order/modify-order',
  cancelOrder: '/api/v2/mix/order/cancel-order',
  placeTpsl: '/api/v2/mix/order/place-tpsl-order',
  cancelPlan: '/api/v2/mix/order/cancel-plan-order',
  pending: '/api/v2/mix/order/orders-pending',
  history: '/api/v2/mix/order/orders-history',
  detail: '/api/v2/mix/order/detail',
  planPending: '/api/v2/mix/order/orders-plan-pending',
  fills: '/api/v2/mix/order/fills',
} as const;

/** Every call this client may make, as "METHOD path". */
export const ALLOWED = new Set([
  `GET ${PATHS.contracts}`,
  `GET ${PATHS.ticker}`,
  `GET ${PATHS.keyInfo}`,
  `GET ${PATHS.accounts}`,
  `GET ${PATHS.account}`,
  `POST ${PATHS.setMarginMode}`,
  `POST ${PATHS.setPositionMode}`,
  `POST ${PATHS.setAssetMode}`,
  `POST ${PATHS.setLeverage}`,
  `GET ${PATHS.positions}`,
  `POST ${PATHS.placeOrder}`,
  `POST ${PATHS.modifyOrder}`,
  `POST ${PATHS.cancelOrder}`,
  `POST ${PATHS.placeTpsl}`,
  `POST ${PATHS.cancelPlan}`,
  `GET ${PATHS.pending}`,
  `GET ${PATHS.history}`,
  `GET ${PATHS.detail}`,
  `GET ${PATHS.planPending}`,
  `GET ${PATHS.fills}`,
]);

const PUBLIC = '/api/v2/mix/market/';
const ORDER_CALLS = '/api/v2/mix/order/';

/** Bitget's codes for a key it won't take (or a place it won't serve): nothing more is sent with it until restart. */
const KEY_REFUSED = new Set([
  '40001', '40002', '40003', '40006', '40009', '40011', '40012', '40013', '40014', '40018', '40023', '40024',
  '40036', '40037', '40038', '40040', '40041', '22010', '40103', '40104',
]);
const DUPLICATE_CLIENT_ID = new Set(['45034', '43118']);
/** Refused, and passes by itself: too many requests, the clock, an upgrade, the demo's own limit. */
const BUSY = new Set(['429', '40005', '40008', '40079', '40200', '22035']);
/** Bitget's own trouble: a read is tried again later; a write may have gone through, so it is looked up first. */
const SYSTEM = new Set(['40010', '40015', '45001', '40725']);
/** Codes for an order or plan already filled, triggered, cancelled or unknown. */
const GONE_CODES = new Set(['43001', '43004', '22001', '45031', '45055', '43020', '43021', '43025', '43026', '40109', '31007']);
const GONE_WORDS = /not ?exist|cannot be found|finali[sz]ed|no order to cancel|has been (closed|filled|cancel+ed|triggered)|cannot be cancel+ed/i;
const UTA_WORDS = /unified|\buta\b/i;

const isGone = (error: unknown): boolean =>
  error instanceof ExchangeError && !(error instanceof Uncertain) && !(error instanceof KeyRejected) && !(error instanceof Busy) && !(error instanceof DuplicateClientId)
  && (GONE_CODES.has(error.code) || GONE_WORDS.test(error.detail));

export interface BitgetKeys {
  key: string;
  secret: string;
  passphrase: string;
}

/** Bitget's signature: Base64 of the HMAC-SHA256 of timestamp + METHOD + path (+ "?" + query) + body. */
export function signBitget(secret: string, timestamp: string, method: 'GET' | 'POST', pathWithQuery: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}${method}${pathWithQuery}${body}`).digest('base64');
}

// ─── the body check ──────────────────────────────────────────────────

const ORDER_KEYS = new Set(['symbol', 'productType', 'marginMode', 'marginCoin', 'size', 'price', 'side', 'orderType', 'force', 'clientOid', 'reduceOnly', 'presetStopLossPrice', 'presetStopLossExecutePrice']);
const MODIFY_KEYS = new Set(['symbol', 'productType', 'marginCoin', 'orderId', 'clientOid', 'newClientOid', 'newPresetStopLossPrice']);
const TPSL_KEYS = new Set(['marginCoin', 'productType', 'symbol', 'planType', 'triggerPrice', 'triggerType', 'executePrice', 'holdSide', 'size', 'clientOid']);
const CANCEL_PLAN_KEYS = new Set(['productType', 'symbol', 'marginCoin', 'planType', 'orderIdList']);
const CANCEL_KEYS = new Set(['symbol', 'productType', 'marginCoin', 'orderId', 'clientOid']);

/** "", "0" or nothing: Bitget runs the stop at the market. */
const marketExecute = (value: unknown): boolean => value === undefined || value === null || value === '' || value === '0';
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function onlyKeys(path: string, body: Record<string, unknown>, keys: Set<string>): void {
  for (const key of Object.keys(body)) {
    if (!keys.has(key)) throw new UnprotectedOrderError(`the ${path} body carries ${key}, which this client never sends`);
  }
}

/**
 * The two rules, and Bitget's traps, on the exact body about to be sent to any order call:
 * - `place-order`: a limit (`orderType` limit, `force` gtc or post_only) with its price, isolated,
 *   and unless reduce-only a `presetStopLossPrice` run at the market;
 * - `modify-order`: only the stop moves, to a price (never "0", never `newPrice` or `newSize`, which
 *   would cancel the order and place a new one), and the order keeps a client id;
 * - `place-tpsl-order`: a sized stop-loss plan (`loss_plan`) run at the market;
 * - `cancel-plan-order`: exactly one plan id (without the list Bitget cancels every plan on the coin);
 * - `cancel-order`: one order id.
 */
export function assertBodyBitget(path: string, body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UnprotectedOrderError(`a ${path} body that is not one object`);
  const b = body as Record<string, unknown>;
  switch (path) {
    case PATHS.placeOrder: {
      onlyKeys(path, b, ORDER_KEYS);
      if (b.orderType !== 'limit') throw new UnprotectedOrderError(`every order is a limit order: a ${String(b.orderType)} order is never sent`);
      if (b.force !== 'gtc' && b.force !== 'post_only') throw new UnprotectedOrderError(`a limit rests (gtc) or is post-only: force ${String(b.force)} is never sent`);
      assertLimit({ type: b.force === 'post_only' ? 'post_only' : 'limit', price: textOf(b.price) });
      if (b.marginMode !== 'isolated') throw new UnprotectedOrderError(`every order is isolated: margin mode ${String(b.marginMode)} is never sent`);
      if (b.reduceOnly !== 'YES' && b.reduceOnly !== 'NO') throw new UnprotectedOrderError('reduceOnly must say YES or NO');
      if (!positive(textOf(b.size))) throw new UnprotectedOrderError('an order needs its size');
      if (b.reduceOnly === 'YES') return;
      if (!positive(textOf(b.presetStopLossPrice))) throw new UnprotectedOrderError('the order body has no stop-loss (presetStopLossPrice)');
      if (!marketExecute(b.presetStopLossExecutePrice)) throw new UnprotectedOrderError('the order body\'s stop-loss is not a market stop (presetStopLossExecutePrice)');
      return;
    }
    case PATHS.modifyOrder: {
      if ('newPrice' in b || 'newSize' in b) throw new UnprotectedOrderError('only an entry\'s stop is moved: a new price or size would cancel the order and place another');
      if ('newPresetStopSurplusPrice' in b) throw new UnprotectedOrderError('only an entry\'s stop is moved here');
      onlyKeys(path, b, MODIFY_KEYS);
      if (!positive(textOf(b.newPresetStopLossPrice))) throw new UnprotectedOrderError('a stop is moved, never removed');
      if (!textOf(b.newClientOid)) throw new UnprotectedOrderError('a modified order keeps our client id: newClientOid is missing');
      if (!textOf(b.orderId)) throw new UnprotectedOrderError('a stop is moved on one order, named by its id');
      return;
    }
    case PATHS.placeTpsl: {
      onlyKeys(path, b, TPSL_KEYS);
      if (b.planType !== 'loss_plan') throw new UnprotectedOrderError(`a stop on a position is a sized stop-loss plan (loss_plan): ${String(b.planType)} is never sent`);
      if (!positive(textOf(b.triggerPrice))) throw new UnprotectedOrderError('a stop is moved, never removed: the plan has no trigger price');
      if (!marketExecute(b.executePrice)) throw new UnprotectedOrderError('a stop-loss runs at the market: executePrice must be 0');
      if (!positive(textOf(b.size))) throw new UnprotectedOrderError('the stop-loss plan has no size');
      if (b.holdSide !== 'buy' && b.holdSide !== 'sell') throw new UnprotectedOrderError(`holdSide ${String(b.holdSide)} is not a one-way position's`);
      return;
    }
    case PATHS.cancelPlan: {
      onlyKeys(path, b, CANCEL_PLAN_KEYS);
      const list = b.orderIdList;
      const one = Array.isArray(list) && list.length === 1 && list[0] && typeof list[0] === 'object' ? (list[0] as Record<string, unknown>) : null;
      if (!one || !textOf(one.orderId)) throw new UnprotectedOrderError('a plan is cancelled by its one id: without orderIdList Bitget cancels every plan on the coin');
      if (!textOf(b.symbol) || !textOf(b.planType)) throw new UnprotectedOrderError('a plan is cancelled on its coin and type');
      return;
    }
    case PATHS.cancelOrder: {
      onlyKeys(path, b, CANCEL_KEYS);
      if (!textOf(b.orderId) || !textOf(b.symbol)) throw new UnprotectedOrderError('an order is cancelled by its id on its coin');
      return;
    }
    default:
      throw new UnprotectedOrderError(`no body check for ${path}: this client sends nothing there`);
  }
}

// ─── names ───────────────────────────────────────────────────────────

const SYMBOLS = new Map<string, string>();
const INST_IDS = new Map<string, string>();

/** BTC-USDT → BTCUSDT, as Bitget's list names it. */
export const symbolOf = (instId: string): string => SYMBOLS.get(instId) ?? instId.replace('-', '');
/** BTCUSDT (or btcusdt) → BTC-USDT. */
export function instIdOf(symbol: string): string {
  const upper = symbol.toUpperCase();
  return INST_IDS.get(upper) ?? (upper.endsWith('USDT') ? `${upper.slice(0, -4)}-USDT` : upper);
}

// ─── spacing ─────────────────────────────────────────────────────────

/** Every request from this IP: 40 at once, then 100 a second, is about 5,000 a minute; Bitget allows 8,000. */
export const IP_GATE = new RateGate(12, 40);
/** Public data: Bitget allows 20 a second per IP; 5 at once, then 10 a second. */
export const PUBLIC_GATE = new RateGate(100, 5);

/** What Bitget counts per sub-account (UID). */
export interface BitgetGates {
  /** Every private call: 10 a second per endpoint; 2 at once, then 8 a second, across all of them. */
  account: RateGate;
  /** The positions: 5 a second. */
  positions: RateGate;
  /** The key's information: 1 a second. */
  keyInfo: RateGate;
  /** Margin, position and asset modes, leverage: 5 a second (asset mode 2). */
  settings: RateGate;
}

export const accountGates = (): BitgetGates => ({
  account: new RateGate(125, 2),
  positions: new RateGate(250, 1),
  keyInfo: new RateGate(1_100, 1),
  settings: new RateGate(550, 1),
});

export const unlimitedGates = (): BitgetGates => ({ account: new RateGate(0), positions: new RateGate(0), keyInfo: new RateGate(0), settings: new RateGate(0) });

const extraGate = (gates: BitgetGates, path: string): RateGate | null => {
  if (path === PATHS.positions) return gates.positions;
  if (path === PATHS.keyInfo) return gates.keyInfo;
  if (path.startsWith('/api/v2/mix/account/set-')) return gates.settings;
  return null;
};

/** Which order is which client id, kept for a sub-account's two clients: Bitget's fills don't say. */
export class OrderIds {
  private ids = new Map<string, string | null>();
  has(orderId: string): boolean {
    return this.ids.has(orderId);
  }
  get(orderId: string): string | null {
    return this.ids.get(orderId) ?? null;
  }
  set(orderId: string, clientOid: string | null): void {
    this.ids.delete(orderId);
    this.ids.set(orderId, clientOid);
    if (this.ids.size > 5_000) for (const key of [...this.ids.keys()].slice(0, 1_000)) this.ids.delete(key);
  }
}

// ─── answers ─────────────────────────────────────────────────────────

const envelope = z.object({ code: z.union([z.string(), z.number()]).transform(String), msg: z.string().nullish(), data: z.unknown().optional() });
const str = z.union([z.string(), z.number()]).transform(String);
/** Bitget writes an empty field as "" or leaves it out: both are null here. */
const optStr = z.union([z.string(), z.number()]).nullish().transform(value => (value === undefined || value === null || value === '' ? null : String(value)));

const orderRow = z.object({
  symbol: z.string(),
  orderId: str,
  clientOid: optStr,
  size: optStr,
  baseVolume: optStr,
  price: optStr,
  /** The lists say `status`, the order's detail says `state`. */
  status: optStr,
  state: optStr,
  side: optStr,
  force: optStr,
  orderType: optStr,
  reduceOnly: optStr,
  presetStopLossPrice: optStr,
  cTime: optStr,
});
type OrderRow = z.infer<typeof orderRow>;
const orderList = z.object({ entrustedList: z.array(orderRow).nullish() }).nullish();

const planRow = z.object({
  orderId: str,
  clientOid: optStr,
  symbol: z.string(),
  planType: z.string(),
  triggerPrice: optStr,
  stopLossTriggerPrice: optStr,
  side: optStr,
  size: optStr,
});
type PlanRow = z.infer<typeof planRow>;
/** The plans that are stop-losses: the position's own and a sized one. */
const LOSS_PLANS = new Set(['pos_loss', 'loss_plan']);

const fillRow = z.object({
  tradeId: str,
  symbol: z.string(),
  orderId: str,
  price: str,
  baseVolume: str,
  feeDetail: z.array(z.object({ totalFee: optStr })).nullish(),
  side: optStr,
  cTime: str,
});
type FillRow = z.infer<typeof fillRow>;

const actionRow = z.object({ orderId: optStr, clientOid: optStr }).nullish();

const accountRow = z.object({
  marginCoin: z.string().nullish(),
  available: optStr,
  isolatedMaxAvailable: optStr,
  accountEquity: optStr,
  usdtEquity: optStr,
  marginMode: optStr,
  posMode: optStr,
  assetMode: optStr,
});

const sideOf = (value: string | null): Side => (value === 'sell' ? 'sell' : 'buy');
const STATES: Record<string, OrderInfo['state']> = { live: 'open', new: 'open', partially_filled: 'partially_filled', filled: 'filled', canceled: 'canceled', cancelled: 'canceled' };

function orderInfo(row: OrderRow): OrderInfo {
  const type: OrderInfo['type'] = row.orderType === 'limit' ? (row.force === 'post_only' ? 'post_only' : 'limit') : row.orderType === 'market' ? 'market' : 'other';
  return {
    orderId: row.orderId, clientOrderId: row.clientOid, instId: instIdOf(row.symbol), side: sideOf(row.side), type,
    price: row.price, size: row.size ?? '0', filled: row.baseVolume ?? '0', reduceOnly: row.reduceOnly === 'YES',
    stop: positive(row.presetStopLossPrice) ? row.presetStopLossPrice : null, state: STATES[row.status ?? row.state ?? ''] ?? 'other',
  };
}

export interface BitgetClientOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The process's IP gates; tests give their own. */
  ipGate?: RateGate;
  publicGate?: RateGate;
  /** The sub-account's gates, shared by its clients (`accountGates()`). */
  gates?: BitgetGates;
  /** Which order is which client id, shared by the sub-account's clients. */
  orderIds?: OrderIds;
  timeoutMs?: number;
  /** The reconciler's client: its requests wait for the snapshots'. */
  low?: boolean;
}

type Params = Record<string, string | number | undefined>;

export class BitgetClient implements Exchange {
  readonly exchange = NAME;
  requests = 0;
  readonly baseUrl: string;
  private rejected: KeyRejected | null = null;
  private readonly gates: BitgetGates;
  private readonly orderIds: OrderIds;

  constructor(
    readonly venue: Venue,
    private readonly keys: BitgetKeys | null,
    private readonly options: BitgetClientOptions = {}
  ) {
    this.baseUrl = BITGET_URLS[venue];
    this.gates = options.gates ?? accountGates();
    this.orderIds = options.orderIds ?? new OrderIds();
  }

  get keyRejected(): boolean {
    return this.rejected !== null;
  }

  /** Bitget's refusal as the service's error kind. */
  private refused(path: string, code: string, message: string, status: number | null, write: boolean): ExchangeError {
    if (KEY_REFUSED.has(code)) return (this.rejected = new KeyRejected(NAME, path, code, message || 'the key was refused', status));
    if (DUPLICATE_CLIENT_ID.has(code)) return new DuplicateClientId(NAME, path, code, message, status);
    if (BUSY.has(code)) return new Busy(NAME, path, code, message, status);
    if (SYSTEM.has(code)) return write ? new Uncertain(NAME, path, code, `${message}: look it up before sending it again`, status) : new Busy(NAME, path, code, message, status);
    if (UTA_WORDS.test(message)) return new ExchangeError(NAME, path, code, `${message} (a Unified Trading Account: this client needs a Classic one, so make the sub-account a Classic one)`, status);
    return new ExchangeError(NAME, path, code, message, status);
  }

  private async request(method: 'GET' | 'POST', path: string, params: Params = {}, body?: Record<string, unknown>): Promise<unknown> {
    const call = `${method} ${path}`;
    if (!ALLOWED.has(call)) throw new Error(`this client may not call ${call}`);
    if (method === 'POST' && path.startsWith(ORDER_CALLS)) assertBodyBitget(path, body);
    const isPublic = path.startsWith(PUBLIC);
    if (!isPublic && !this.keys) throw new Error(`${call} needs a key, and this client has none`);
    if (!isPublic && this.rejected) throw this.rejected;
    const now = this.options.now ?? Date.now;
    const wait = this.options.sleep ?? sleep;
    const low = this.options.low === true;
    const query = Object.entries(params).filter(([, value]) => value !== undefined && value !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
    const pathWithQuery = query ? `${path}?${query}` : path;
    const write = method === 'POST';
    const bodyText = write ? JSON.stringify(body ?? {}) : '';
    const extra = isPublic ? null : extraGate(this.gates, path);
    for (let attempt = 1; ; attempt += 1) {
      if (isPublic) await (this.options.publicGate ?? PUBLIC_GATE).pass(low);
      else {
        if (extra) await extra.pass(low);
        await this.gates.account.pass(low);
      }
      await (this.options.ipGate ?? IP_GATE).pass(low);
      this.requests += 1;
      const headers: Record<string, string> = { 'Content-Type': 'application/json', locale: 'en-US', 'User-Agent': 'trade-exec/0.1' };
      if (this.venue === 'demo') headers.paptrading = '1';
      if (!isPublic && this.keys) {
        const timestamp = String(now());
        headers['ACCESS-KEY'] = this.keys.key;
        headers['ACCESS-SIGN'] = signBitget(this.keys.secret, timestamp, method, pathWithQuery, bodyText);
        headers['ACCESS-TIMESTAMP'] = timestamp;
        headers['ACCESS-PASSPHRASE'] = this.keys.passphrase;
      }
      let response: Response;
      try {
        response = await (this.options.fetcher ?? fetch)(`${this.baseUrl}${pathWithQuery}`, {
          method, headers, body: write ? bodyText : undefined, signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
        });
      } catch (error) {
        const why = error instanceof Error ? error.name : 'network';
        if (write) throw new Uncertain(NAME, path, 'network', `${why}: look it up before sending it again`);
        if (attempt >= 3) throw new Busy(NAME, path, 'network', `${why}, ${attempt} times`);
        await wait(500 * attempt);
        continue;
      }
      if (response.status === 429) {
        // Too many requests: refused, so a write did not go through.
        if (write) throw new Busy(NAME, path, '429', 'too many requests', 429);
        if (attempt >= 3) throw new Busy(NAME, path, '429', `too many requests, ${attempt} times`, 429);
        await wait(Math.max(Number(response.headers.get('retry-after') ?? 0) * 1000, 1_000 * attempt));
        continue;
      }
      if (response.status >= 500) {
        if (write) throw new Uncertain(NAME, path, String(response.status), 'answered with an error: look it up before sending it again', response.status);
        if (attempt >= 3) throw new Busy(NAME, path, String(response.status), `answered ${response.status} ${attempt} times`, response.status);
        await wait(1_000 * attempt);
        continue;
      }
      let parsed: z.infer<typeof envelope> | null = null;
      try {
        parsed = envelope.parse(await response.json());
      } catch {
        parsed = null;
      }
      if (!parsed) {
        if (response.status === 401 || response.status === 403) {
          if (isPublic) throw new Busy(NAME, path, String(response.status), 'refused (too many requests?)', response.status);
          this.rejected = new KeyRejected(NAME, path, String(response.status), 'the key was refused', response.status);
          throw this.rejected;
        }
        if (write) throw new Uncertain(NAME, path, String(response.status), 'an answer of an unknown shape', response.status);
        throw new ExchangeError(NAME, path, String(response.status), 'an answer of an unknown shape', response.status);
      }
      if (parsed.code !== '00000') {
        const error = this.refused(path, parsed.code, parsed.msg ?? '', response.status, write);
        if (!(error instanceof KeyRejected) && (response.status === 401 || response.status === 403) && !isPublic) {
          this.rejected = new KeyRejected(NAME, path, parsed.code, parsed.msg || 'the key was refused', response.status);
          throw this.rejected;
        }
        throw error;
      }
      return parsed.data;
    }
  }

  // ─── public ────────────────────────────────────────────────────────

  /** USDT-margined perpetuals, sized in the coin: contractValue 1, the coin's step as lotSize. */
  async instruments(): Promise<InstrumentInfo[]> {
    const rows = z.array(z.object({
      symbol: z.string(), baseCoin: z.string(), quoteCoin: z.string(), minTradeNum: str, priceEndStep: optStr, pricePlace: str, sizeMultiplier: str,
      symbolType: optStr, symbolStatus: optStr, maxLever: str, supportMarginCoins: z.array(z.string()).nullish(),
    })).parse(await this.request('GET', PATHS.contracts, { productType: PRODUCT }));
    return rows
      .filter(row => row.quoteCoin === 'USDT' && (row.symbolType ?? 'perpetual') === 'perpetual' && (!row.supportMarginCoins || row.supportMarginCoins.includes(MARGIN_COIN)))
      .map(row => {
        const instId = `${row.baseCoin.toUpperCase()}-USDT`;
        SYMBOLS.set(instId, row.symbol);
        INST_IDS.set(row.symbol.toUpperCase(), instId);
        const lot = d(row.sizeMultiplier);
        const min = d(row.minTradeNum).gt(lot) ? d(row.minTradeNum) : lot;
        const tick = d(row.priceEndStep ?? '1').div(d(10).pow(Number(row.pricePlace)));
        return {
          instId, contractValue: '1', lotSize: plain(lot), minSize: plain(min), tickSize: plain(tick),
          maxLeverage: Number(row.maxLever), live: row.symbolStatus === 'normal',
        };
      });
  }

  async ticker(instId: string): Promise<Ticker> {
    const symbol = symbolOf(instId);
    const rows = z.array(z.object({ symbol: z.string(), lastPr: str, bidPr: optStr, askPr: optStr })).parse(await this.request('GET', PATHS.ticker, { symbol, productType: PRODUCT }));
    const row = rows.find(item => item.symbol.toUpperCase() === symbol.toUpperCase());
    if (!row) throw new ExchangeError(NAME, PATHS.ticker, 'no-price', `no price for ${instId}`);
    return { last: row.lastPr, bid: row.bidPr, ask: row.askPr };
  }

  // ─── the sub-account ───────────────────────────────────────────────

  /**
   * What Bitget says about this key: `userId` is the account it trades, `parentId` the main
   * account's id (the key's own id when it is the main account's), `ips` the addresses it is bound
   * to, and `authorities` what it may do (`coow`: futures orders, read and write).
   */
  async keyInfo(): Promise<KeyInfo> {
    const row = z.object({
      userId: optStr,
      parentId: optStr,
      ips: z.union([z.string(), z.array(z.string())]).nullish(),
      authorities: z.array(z.string()).nullish(),
    }).parse(await this.request('GET', PATHS.keyInfo));
    const ips = row.ips === undefined || row.ips === null ? null : (Array.isArray(row.ips) ? row.ips : row.ips.split(/[\s,;]+/)).filter(ip => ip.trim()).length;
    const parent = row.parentId && row.parentId !== '0' ? row.parentId : null;
    return {
      canTrade: (row.authorities ?? []).includes('coow'),
      accountId: row.userId,
      subAccount: parent === null || row.userId === null ? null : parent !== row.userId,
      ipCount: ips,
      expiresAt: null,
    };
  }

  /** The futures account's USDT: its equity, and what is free to open isolated positions. */
  async balance(): Promise<Balance> {
    const rows = z.array(accountRow).parse(await this.request('GET', PATHS.accounts, { productType: PRODUCT }));
    const usdt = rows.find(row => (row.marginCoin ?? '').toUpperCase() === MARGIN_COIN);
    const equity = usdt?.accountEquity ?? usdt?.usdtEquity;
    if (!usdt || !equity) throw new ExchangeError(NAME, PATHS.accounts, 'no-equity', 'no USDT equity in the answer');
    return { equity, available: usdt.isolatedMaxAvailable ?? usdt.available ?? '0' };
  }

  private async accountOf(symbol: string): Promise<z.infer<typeof accountRow>> {
    return accountRow.parse(await this.request('GET', PATHS.account, { symbol, productType: PRODUCT, marginCoin: MARGIN_COIN }));
  }

  /** Bitget sets the margin mode per coin: BTC's stands for the account here, and `setLeverage` sets each coin's. */
  async modes(): Promise<Modes> {
    const row = await this.accountOf('BTCUSDT');
    const assetMode = row.assetMode ?? 'single';
    return {
      oneWay: row.posMode === 'one_way_mode',
      isolated: row.marginMode === 'isolated' && assetMode === 'single',
      detail: `position mode ${row.posMode}, asset mode ${assetMode}, margin mode ${row.marginMode} on BTCUSDT (Bitget sets it per coin, with the leverage)`,
    };
  }

  async setModes(): Promise<void> {
    const row = await this.accountOf('BTCUSDT');
    if (row.posMode !== 'one_way_mode') await this.request('POST', PATHS.setPositionMode, {}, { productType: PRODUCT, posMode: 'one_way_mode' });
    if (row.assetMode && row.assetMode !== 'single') await this.request('POST', PATHS.setAssetMode, {}, { productType: PRODUCT, assetMode: 'single' });
    if (row.marginMode !== 'isolated') await this.request('POST', PATHS.setMarginMode, {}, { symbol: 'BTCUSDT', productType: PRODUCT, marginCoin: MARGIN_COIN, marginMode: 'isolated' });
  }

  /** The coin made isolated first (Bitget keeps a margin mode per coin), then its leverage. */
  async setLeverage(instId: string, leverage: number): Promise<void> {
    const symbol = symbolOf(instId);
    const row = await this.accountOf(symbol);
    if (row.marginMode !== 'isolated') await this.request('POST', PATHS.setMarginMode, {}, { symbol, productType: PRODUCT, marginCoin: MARGIN_COIN, marginMode: 'isolated' });
    await this.request('POST', PATHS.setLeverage, {}, { symbol, productType: PRODUCT, marginCoin: MARGIN_COIN, leverage: String(leverage) });
  }

  async positions(instId?: string): Promise<PositionInfo[]> {
    const rows = z.array(z.object({ symbol: z.string(), holdSide: optStr, total: str, openPriceAvg: optStr, leverage: optStr }))
      .parse((await this.request('GET', PATHS.positions, { productType: PRODUCT, marginCoin: MARGIN_COIN })) ?? []);
    return rows
      .filter(row => !d(row.total).isZero() && (!instId || instIdOf(row.symbol) === instId))
      .map(row => ({
        instId: instIdOf(row.symbol), contracts: row.holdSide === 'short' ? plain(d(row.total).abs().neg()) : plain(d(row.total).abs()),
        entryPrice: row.openPriceAvg, leverage: row.leverage ? Number(row.leverage) || null : null,
      }));
  }

  private remember(rows: OrderRow[]): OrderRow[] {
    for (const row of rows) this.orderIds.set(row.orderId, row.clientOid);
    return rows;
  }

  private async pendingRows(params: Params): Promise<OrderRow[]> {
    return this.remember(orderList.parse(await this.request('GET', PATHS.pending, { productType: PRODUCT, ...params, limit: 100 }))?.entrustedList ?? []);
  }

  /**
   * Resting orders: Bitget's list is read for its default (orders not filled yet) and once more for
   * the partly filled ones, in case its default leaves them out.
   */
  async openOrders(instId?: string): Promise<OrderInfo[]> {
    const symbol = instId ? symbolOf(instId) : undefined;
    const rows = [...(await this.pendingRows({ symbol })), ...(await this.pendingRows({ symbol, status: 'partially_filled' }))];
    const seen = new Set<string>();
    return rows.filter(row => !seen.has(row.orderId) && seen.add(row.orderId)).map(orderInfo).filter(row => row.state === 'open' || row.state === 'partially_filled');
  }

  private async historyRows(params: Params): Promise<OrderRow[]> {
    return this.remember(orderList.parse(await this.request('GET', PATHS.history, { productType: PRODUCT, ...params, limit: 100 }))?.entrustedList ?? []);
  }

  async findOrder(instId: string, clientOrderId: string): Promise<OrderInfo | null> {
    const symbol = symbolOf(instId);
    try {
      const data = orderRow.nullish().parse(await this.request('GET', PATHS.detail, { symbol, productType: PRODUCT, clientOid: clientOrderId }));
      if (data && data.clientOid === clientOrderId) return orderInfo(this.remember([data])[0]);
    } catch (error) {
      if (!isGone(error)) throw error;
    }
    const hit = (await this.historyRows({ symbol, clientOid: clientOrderId })).find(row => row.clientOid === clientOrderId);
    return hit ? orderInfo(hit) : null;
  }

  private async planRows(instId?: string): Promise<PlanRow[]> {
    const data = z.object({ entrustedList: z.array(planRow).nullish() }).nullish()
      .parse(await this.request('GET', PATHS.planPending, { planType: 'profit_loss', productType: PRODUCT, symbol: instId ? symbolOf(instId) : undefined, limit: 100 }));
    return data?.entrustedList ?? [];
  }

  /**
   * The take-profit and stop-loss plans: the position's own (`pos_loss`, what an entry's stop
   * becomes), the sized ones `placeStop` puts on, and any placed by hand. A take-profit or trailing
   * plan has no stop-loss trigger. Its side is read as the position's (Bitget's `holdSide`: buy for a
   * long), so the side that closes is the other.
   */
  async stops(instId?: string): Promise<StopInfo[]> {
    return (await this.planRows(instId)).map(row => {
      const trigger = row.triggerPrice ?? row.stopLossTriggerPrice;
      return {
        stopId: row.orderId, clientOrderId: row.clientOid, instId: instIdOf(row.symbol), side: row.side === 'sell' ? 'buy' : 'sell',
        trigger: LOSS_PLANS.has(row.planType) && positive(trigger) ? trigger : null,
      };
    });
  }

  /** Bitget's fills don't carry the client id: it comes from the orders this sub-account's clients have seen, or is looked up. */
  private async clientIdsFor(rows: FillRow[]): Promise<void> {
    const unknown = () => [...new Set(rows.map(row => row.orderId))].filter(id => !this.orderIds.has(id));
    if (!unknown().length) return;
    const oldest = Math.min(...rows.map(row => Number(row.cTime)));
    await this.historyRows({ startTime: Number.isFinite(oldest) ? oldest - 60_000 : undefined });
    if (unknown().length) await this.pendingRows({});
    for (const orderId of unknown().slice(0, 10)) {
      const row = rows.find(item => item.orderId === orderId)!;
      try {
        const data = orderRow.nullish().parse(await this.request('GET', PATHS.detail, { symbol: row.symbol, productType: PRODUCT, orderId }));
        this.orderIds.set(orderId, data?.clientOid ?? null);
      } catch (error) {
        if (!isGone(error)) throw error;
        this.orderIds.set(orderId, null);
      }
    }
  }

  /** Fills from `since` on, newest first. The fee is what it cost: Bitget writes a charge as a negative number. */
  async fills(since?: number): Promise<FillInfo[]> {
    const data = z.object({ fillList: z.array(fillRow).nullish() }).nullish().parse(await this.request('GET', PATHS.fills, { productType: PRODUCT, startTime: since, limit: 100 }));
    const rows = (data?.fillList ?? []).slice().sort((a, b) => Number(b.cTime) - Number(a.cTime));
    await this.clientIdsFor(rows);
    return rows.map(row => {
      const fee = (row.feeDetail ?? []).reduce((sum, item) => (item.totalFee ? sum.plus(d(item.totalFee)) : sum), d(0)).neg();
      return {
        tradeId: row.tradeId, orderId: row.orderId, clientOrderId: this.orderIds.get(row.orderId), instId: instIdOf(row.symbol), side: row.side ?? '',
        price: row.price, contracts: row.baseVolume, fee: plain(fee), at: Number(row.cTime),
      };
    });
  }

  // ─── orders ────────────────────────────────────────────────────────

  /** Places one order. Anything not reduce-only carries its stop, run at the market. */
  async placeOrder(order: NewOrder): Promise<{ orderId: string }> {
    assertProtected({ side: order.side, type: order.type, reduceOnly: order.reduceOnly, price: order.price, stop: order.stop });
    const body: Record<string, string> = {
      symbol: symbolOf(order.instId), productType: PRODUCT, marginMode: 'isolated', marginCoin: MARGIN_COIN, size: order.size, price: order.price,
      side: order.side, orderType: 'limit', force: order.type === 'post_only' ? 'post_only' : 'gtc', clientOid: order.clientOrderId, reduceOnly: order.reduceOnly ? 'YES' : 'NO',
    };
    if (order.stop) body.presetStopLossPrice = order.stop;
    const row = actionRow.parse(await this.request('POST', PATHS.placeOrder, {}, body));
    let orderId = row?.orderId ?? null;
    if (!orderId) {
      // Bitget answers a reduce-only order that pushed older ones out without its id: it is found by ours.
      const found = await this.findOrder(order.instId, order.clientOrderId);
      if (!found) throw new Uncertain(NAME, PATHS.placeOrder, 'no-id', 'no order id in the answer, and none found by our id');
      orderId = found.orderId;
    }
    this.orderIds.set(orderId, order.clientOrderId);
    return { orderId };
  }

  /** A stop-loss plan on the position as it is now (its size), run at the market when the last price reaches it. */
  async placeStop(args: { instId: string; side: Side; trigger: string; clientOrderId: string }): Promise<{ stopId: string | null }> {
    assertStopKept(args.trigger);
    const held = (await this.positions(args.instId))[0];
    if (!held) throw new ExchangeError(NAME, PATHS.placeTpsl, 'no-position', `no ${args.instId} position to put a stop on`);
    const long = d(held.contracts).gt(0);
    if (args.side !== (long ? 'sell' : 'buy')) throw new ExchangeError(NAME, PATHS.placeTpsl, 'wrong-side', `a ${args.side} stop would not close the ${long ? 'long' : 'short'} position`);
    const row = actionRow.parse(await this.request('POST', PATHS.placeTpsl, {}, {
      marginCoin: MARGIN_COIN, productType: PRODUCT, symbol: symbolOf(args.instId), planType: 'loss_plan', triggerPrice: args.trigger, triggerType: 'fill_price',
      executePrice: '0', holdSide: long ? 'buy' : 'sell', size: plain(d(held.contracts).abs()), clientOid: args.clientOrderId,
    }));
    return { stopId: row?.orderId ?? null };
  }

  /**
   * Moves the stop attached to a resting entry, and nothing else. Bitget asks for a new client id
   * on every modify: it is sent the order's own, so the order keeps ours. A stop is never removed:
   * Bitget's "0" is refused.
   */
  async moveEntryStop(args: { instId: string; orderId: string; stop: string; requestId: string }): Promise<void> {
    assertStopKept(args.stop);
    const symbol = symbolOf(args.instId);
    const resting = (await this.pendingRows({ symbol, orderId: args.orderId })).find(row => row.orderId === args.orderId);
    if (!resting) throw new ExchangeError(NAME, PATHS.modifyOrder, '43001', `order ${args.orderId} is filled, cancelled or unknown: its stop was not moved`);
    if (!resting.clientOid) throw new ExchangeError(NAME, PATHS.modifyOrder, 'no-client-id', `order ${args.orderId} has no client id, and Bitget gives a modified order the one it is sent: not moved`);
    await this.request('POST', PATHS.modifyOrder, {}, { symbol, productType: PRODUCT, orderId: args.orderId, newClientOid: resting.clientOid, newPresetStopLossPrice: args.stop });
  }

  async cancelOrder(instId: string, orderId: string): Promise<'cancelled' | 'gone'> {
    try {
      await this.request('POST', PATHS.cancelOrder, {}, { symbol: symbolOf(instId), productType: PRODUCT, marginCoin: MARGIN_COIN, orderId });
      return 'cancelled';
    } catch (error) {
      if (isGone(error)) return 'gone';
      throw error;
    }
  }

  /** Cancels one plan by its id and type (read from the list first): never every plan on the coin. */
  async cancelStop(instId: string, stopId: string): Promise<'cancelled' | 'gone'> {
    const row = (await this.planRows(instId)).find(plan => plan.orderId === stopId);
    if (!row) return 'gone';
    try {
      const data = z.object({
        successList: z.array(z.object({ orderId: optStr })).nullish(),
        failureList: z.array(z.object({ orderId: optStr, errorMsg: optStr })).nullish(),
      }).nullish().parse(await this.request('POST', PATHS.cancelPlan, {}, {
        productType: PRODUCT, symbol: row.symbol, marginCoin: MARGIN_COIN, planType: row.planType, orderIdList: [{ orderId: stopId }],
      }));
      const failed = data?.failureList?.find(item => item.orderId === stopId) ?? (data?.failureList?.length && !data.successList?.length ? data.failureList[0] : undefined);
      if (failed) {
        if (GONE_WORDS.test(failed.errorMsg ?? '')) return 'gone';
        throw new ExchangeError(NAME, PATHS.cancelPlan, 'failed', failed.errorMsg ?? 'not cancelled');
      }
      if (!data?.successList?.length) throw new ExchangeError(NAME, PATHS.cancelPlan, 'no-answer', 'the answer names neither a cancelled nor a failed plan');
      return 'cancelled';
    } catch (error) {
      if (isGone(error)) return 'gone';
      throw error;
    }
  }
}
