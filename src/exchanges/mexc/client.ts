/**
 * MEXC's futures REST API (contract API v1, USDT-margined perpetuals) for one sub-account, signed with
 * that sub-account's own key: the `Exchange` (`src/exchange/types.ts`) on MEXC.
 *
 * - One address, `https://api.mexc.com`, and no demo: MEXC has no testnet for its futures API, so
 *   there is no `demo` venue (connecting to one throws). Dry mode and the tests hand in a fake; the
 *   exchange suite runs on live (real fees, the owner's yes).
 * - It may only make the calls on `ALLOWED`: no transfer, no withdrawal, no batch order, no plan
 *   (trigger) order, no cancel-all, no close-all, so the only way to open a position is `placeOrder`,
 *   which the rules guard (`assertProtected` on the order, `assertBodyMexc` on the exact body of every
 *   order, stop and setting call).
 * - The key and secret live only in this object: never logged, never put in an error, never stored.
 * - MEXC answers `{success, code, message, data}`, code 0 for success, mostly with HTTP 200. Codes
 *   become the service's error kinds (`errors.ts`).
 * - Reads are retried on 429/510, 5xx and timeouts. A write is never resent here: a write that may or
 *   may not have reached MEXC throws `Uncertain`, and the caller looks the order up by its externalOid.
 *
 * **Fill-or-kill entries** (`fillOrKillEntries`). MEXC's help pages say an order's attached take-profit
 * and stop-loss take effect only once the whole order has filled: a part filled would be a position
 * with no stop, against the first hard rule. So every order that can open a position is fill-or-kill
 * (`type` 4): it fills whole at once or is cancelled with nothing filled, and its stop-loss is on the
 * position from the fill. The guard, this client and `assertBodyMexc` each refuse any other entry. The
 * service sends one when the book is at the price, each pass (`working.ts`); none ever rests. Closes and
 * take-profits are reduce-only limits or post-only limits, as on every exchange.
 *
 * MEXC's own ways, and what this client does with them:
 * - Sizes are in contracts (`vol`; BTC_USDT's contract is 0.0001 BTC); names are BTC_USDT.
 * - Margin mode is per order (`openType` 1, isolated, on every order); position mode is the account's
 *   (one-way is 2). Leverage is set per coin and side while nothing is held, and sent on each entry.
 * - A position keeps one take-profit/stop-loss order: placing a second is refused (5005). So
 *   `placeStop` moves the one on the position to the new price in place (`change_plan_price`) and
 *   returns its id, and places one only when there is none: never a moment with no stop.
 * - Stop orders carry no client id, and fills carry no externalOid: which order is which id is kept
 *   (shared by a sub-account's two clients), and an id this client has not seen is looked up.
 * - An externalOid may be unique only while its order is open (fill-or-kill orders never are): before
 *   sending an order, the client looks its id up and refuses an id MEXC already has
 *   (`DuplicateClientId`), whatever MEXC's own rule.
 * - Order and stop ids are longer than a JavaScript number holds: every integer of 16 digits or more
 *   in an answer is read as text, and ids go back to MEXC as JSON numbers written out digit by digit.
 * - Fills are listed per coin (`symbol` is required): the client reads those of the coins held and
 *   of the coins it sent an order on in the last day.
 * - MEXC says nothing of a futures key through the futures API (its account, IP binding, expiry,
 *   permissions): `keyInfo` proves only that the key is accepted. `pnpm verify` proves it can trade.
 *
 * What MEXC's documents leave open, proved by the exchange suite on MEXC itself before a copy may run
 * on it (`proofs.ts`): the cancel body's shape (a bare list of order ids); how a used externalOid of a
 * finished order is answered; reduce-only orders as sides 2 and 4 in one-way mode; that an entry's
 * attached stop shows in the stop-order list once it fills; the answer of an externalOid lookup that
 * finds nothing; whether the ticker's best bid and ask lag the book (they are read from the book).
 */

import { createHmac } from 'node:crypto';
import * as z from 'zod/v4';
import { d, plain } from '../../decimal';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../../exchange/errors';
import { RateGate } from '../../exchange/gate';
import { assertLimit, assertProtected, assertStopKept, positive, UnprotectedOrderError } from '../../exchange/guard';
import type { Balance, Exchange, FillInfo, InstrumentInfo, KeyInfo, Modes, NewOrder, OrderInfo, PositionInfo, Side, StopInfo, Ticker, Venue } from '../../exchange/types';
import { sleep } from '../../util';

/** MEXC's futures API has one address, and no demo. */
export const MEXC_URLS = {
  live: 'https://api.mexc.com',
} as const;

/**
 * MEXC refuses an order worth under this many USDT at its price (7008 "Cannot be less than the minimum
 * order amount 5 USDT"; the first live run of the exchange suite, 2026-12-17). Its contract list doesn't
 * give it.
 */
export const MIN_ORDER_USDT = '5';

export const NO_DEMO = 'MEXC has no demo or testnet for its futures API: use "mode": "dry", or "live" (the exchange suite on live costs real fees and needs the owner\'s yes)';

const NAME = 'mexc';

export const PATHS = {
  contracts: '/api/v1/contract/detail',
  ticker: '/api/v1/contract/ticker',
  depth: '/api/v1/contract/depth/{symbol}',
  assets: '/api/v1/private/account/assets',
  positions: '/api/v1/private/position/open_positions',
  positionMode: '/api/v1/private/position/position_mode',
  changePositionMode: '/api/v1/private/position/change_position_mode',
  leverage: '/api/v1/private/position/leverage',
  changeLeverage: '/api/v1/private/position/change_leverage',
  createOrder: '/api/v1/private/order/create',
  cancelOrder: '/api/v1/private/order/cancel',
  byExternal: '/api/v1/private/order/external/{symbol}/{externalOid}',
  byId: '/api/v1/private/order/get/{orderId}',
  openOrders: '/api/v1/private/order/list/open_orders',
  fills: '/api/v1/private/order/list/order_deals/v3',
  stopOrders: '/api/v1/private/stoporder/list/orders',
  placeStop: '/api/v1/private/stoporder/place',
  moveStop: '/api/v1/private/stoporder/change_plan_price',
  cancelStop: '/api/v1/private/stoporder/cancel',
} as const;

/**
 * Every call this client may make, and nothing else: no transfer, no withdrawal, no batch order, no
 * plan (trigger) order, no cancel-all, no close-all, no change of an order's price.
 */
export const ALLOWED = new Set([
  `GET ${PATHS.contracts}`,
  `GET ${PATHS.ticker}`,
  `GET ${PATHS.depth}`,
  `GET ${PATHS.assets}`,
  `GET ${PATHS.positions}`,
  `GET ${PATHS.positionMode}`,
  `POST ${PATHS.changePositionMode}`,
  `GET ${PATHS.leverage}`,
  `POST ${PATHS.changeLeverage}`,
  `POST ${PATHS.createOrder}`,
  `POST ${PATHS.cancelOrder}`,
  `GET ${PATHS.byExternal}`,
  `GET ${PATHS.byId}`,
  `GET ${PATHS.openOrders}`,
  `GET ${PATHS.fills}`,
  `GET ${PATHS.stopOrders}`,
  `POST ${PATHS.placeStop}`,
  `POST ${PATHS.moveStop}`,
  `POST ${PATHS.cancelStop}`,
]);

const PUBLIC = '/api/v1/contract/';

/** The key refused, expired, not for this IP, a bad signature, or without the permission asked for. */
const KEY_REFUSED = new Set(['401', '402', '406', '602', '701', '702', '703', '704']);
const DUPLICATE_CLIENT_ID = new Set(['2042']);
/** Too many requests, or the clock. */
const BUSY = new Set(['429', '510', '513', '2036', '2037']);
/** MEXC's own trouble: a write may or may not have gone through. */
const SYSTEM = new Set(['500', '501', '502', '503', '504', '603', '9999']);
/** The order or stop is filled, cancelled or unknown. */
const GONE_CODES = new Set(['2040', '2041']);
const GONE_WORDS = /not ?exist|cannot be cancel+ed|already (filled|cancel+ed|completed|triggered)|has been (closed|filled|cancel+ed|triggered)/i;

const isGone = (error: unknown): boolean =>
  error instanceof ExchangeError && !(error instanceof KeyRejected) && !(error instanceof Busy) && !(error instanceof Uncertain) && (GONE_CODES.has(error.code) || GONE_WORDS.test(error.message));

export interface MexcKeys {
  key: string;
  secret: string;
}

/** MEXC's signature: HMAC-SHA256 of the key, the time and the parameters (the sorted query, or the JSON body), in lower-case hex. */
export function signMexc(secret: string, key: string, time: string, params: string): string {
  return createHmac('sha256', secret).update(`${key}${time}${params}`).digest('hex');
}

// ─── JSON with exact numbers ─────────────────────────────────────────

/**
 * A number written into the JSON body as it is: an id longer than a JavaScript number holds, or a
 * price or size in exact decimals. MEXC reads them as numbers.
 */
export class Num {
  constructor(readonly text: string) {
    if (!/^-?\d+(\.\d+)?$/.test(text)) throw new Error(`not a number: ${text}`);
  }
}

const num = (value: string | number): Num => new Num(typeof value === 'number' ? String(value) : value);
const MARK = '\u0001num:';

/** JSON with each `Num` written out as a number, digit by digit. */
export function toJson(value: unknown): string {
  const text = JSON.stringify(value, (_key, item) => (item instanceof Num ? `${MARK}${item.text}` : item));
  return text.replace(/"\\u0001num:(-?\d+(?:\.\d+)?)"/g, '$1');
}

/** An answer's JSON with every integer of 16 digits or more read as text: MEXC's ids are longer than a JavaScript number holds. */
export function parseLongIds(text: string): unknown {
  return JSON.parse(text.replace(/([:[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"'));
}

const numText = (value: unknown): string | null => {
  if (value instanceof Num) return value.text;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) return value;
  return null;
};

// ─── the body check (layer 3 of the stop rule) ───────────────────────

const ORDER_KEYS = new Set(['symbol', 'price', 'vol', 'leverage', 'side', 'type', 'openType', 'positionMode', 'reduceOnly', 'externalOid', 'stopLossPrice', 'lossTrend']);
const PLACE_STOP_KEYS = new Set(['positionId', 'vol', 'volType', 'stopLossPrice', 'lossTrend', 'stopLossType']);
const MOVE_STOP_KEYS = new Set(['stopPlanOrderId', 'stopLossPrice', 'lossTrend']);
const CANCEL_STOP_KEYS = new Set(['symbol', 'stopPlanOrderId']);
const LEVERAGE_KEYS = new Set(['symbol', 'leverage', 'openType', 'positionType']);
const MODE_KEYS = new Set(['positionMode']);

function onlyKeys(path: string, body: Record<string, unknown>, keys: Set<string>): void {
  for (const key of Object.keys(body)) if (!keys.has(key)) throw new UnprotectedOrderError(`${path}: a field this client never sends (${key})`);
}

const record = (path: string, body: unknown): Record<string, unknown> => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UnprotectedOrderError(`${path}: the body is not an object`);
  return body as Record<string, unknown>;
};

/**
 * The two rules on the exact body MEXC is sent, before it is signed:
 * - an order is a limit (1), a post-only limit (2) or fill-or-kill (4) with a price, never IOC (3) or
 *   a market order (5, 6), and always isolated;
 * - an order that can open a position is fill-or-kill, buy as side 1 or sell as side 3, with its
 *   market stop-loss (`stopLossPrice` on the losing side of its price, on the last price); a
 *   reduce-only one is the same sides with `reduceOnly: true` (in one-way mode MEXC refuses its
 *   hedge-mode close sides 2 and 4 as 2001 "Order direction error": the live suite, 2026-12-17), never
 *   fill-or-kill and with no stop-loss;
 * - a position's stop is a market stop-loss and nothing else, moved but never set to 0 (which removes
 *   it); one stop cancelled at a time, by its id.
 */
export function assertBodyMexc(path: string, body: unknown): void {
  if (path === PATHS.createOrder) {
    const order = record(path, body);
    onlyKeys(path, order, ORDER_KEYS);
    const type = numText(order.type);
    const kind = type === '1' ? 'limit' : type === '2' ? 'post_only' : type === '4' ? 'fok' : String(type);
    assertLimit({ type: kind, price: numText(order.price) }, { fillOrKill: true });
    if (numText(order.openType) !== '1') throw new UnprotectedOrderError('every order is isolated (openType 1)');
    if (numText(order.positionMode) !== '2') throw new UnprotectedOrderError('every order is sent for one-way positions (positionMode 2)');
    if (!positive(numText(order.vol))) throw new UnprotectedOrderError('an order needs its size (vol)');
    const side = numText(order.side);
    if (order.reduceOnly === true) {
      if (side !== '1' && side !== '3') throw new UnprotectedOrderError('a reduce-only order in one-way mode is side 1 (buy) or 3 (sell), with reduceOnly true');
      if (kind === 'fok') throw new UnprotectedOrderError('fill-or-kill is for entries only');
      if (order.stopLossPrice !== undefined) throw new UnprotectedOrderError('a reduce-only order carries no stop-loss');
      return;
    }
    if (order.reduceOnly !== false) throw new UnprotectedOrderError('reduceOnly must be said, true or false');
    if (side !== '1' && side !== '3') throw new UnprotectedOrderError('an order that can open a position is side 1 (buy) or 3 (sell)');
    if (kind !== 'fok') throw new UnprotectedOrderError('MEXC protects an order with its stop-loss only once all of it has filled: an order that can open a position is fill-or-kill (type 4)');
    if (!positive(numText(order.leverage))) throw new UnprotectedOrderError('an entry carries its leverage');
    assertProtected({ side: side === '1' ? 'buy' : 'sell', type: 'fok', reduceOnly: false, price: numText(order.price), stop: numText(order.stopLossPrice) }, { fillOrKill: true });
    if (numText(order.lossTrend) !== '1') throw new UnprotectedOrderError('the stop-loss triggers on the last price (lossTrend 1)');
    return;
  }
  if (path === PATHS.placeStop) {
    const stop = record(path, body);
    onlyKeys(path, stop, PLACE_STOP_KEYS);
    assertStopKept(numText(stop.stopLossPrice) ?? '');
    if (numText(stop.stopLossType) !== '0') throw new UnprotectedOrderError('a stop-loss runs at the market when it triggers (stopLossType 0)');
    if (numText(stop.volType) !== '2') throw new UnprotectedOrderError('a position\'s stop-loss covers the whole position (volType 2)');
    if (numText(stop.lossTrend) !== '1') throw new UnprotectedOrderError('the stop-loss triggers on the last price (lossTrend 1)');
    if (!numText(stop.positionId) || !positive(numText(stop.vol))) throw new UnprotectedOrderError('a stop-loss names its position and size');
    return;
  }
  if (path === PATHS.moveStop) {
    const move = record(path, body);
    onlyKeys(path, move, MOVE_STOP_KEYS);
    // 0 takes the stop off: a stop is moved, never removed.
    assertStopKept(numText(move.stopLossPrice) ?? '');
    if (numText(move.lossTrend) !== '1') throw new UnprotectedOrderError('the stop-loss triggers on the last price (lossTrend 1)');
    if (!numText(move.stopPlanOrderId)) throw new UnprotectedOrderError('a stop is moved by its id');
    return;
  }
  if (path === PATHS.cancelStop || path === PATHS.cancelOrder) {
    if (!Array.isArray(body) || body.length !== 1) throw new UnprotectedOrderError(`${path}: exactly one at a time`);
    if (path === PATHS.cancelOrder) {
      if (!numText(body[0])) throw new UnprotectedOrderError(`${path}: an order id`);
      return;
    }
    const row = record(path, body[0]);
    onlyKeys(path, row, CANCEL_STOP_KEYS);
    if (!numText(row.stopPlanOrderId) || typeof row.symbol !== 'string') throw new UnprotectedOrderError(`${path}: a stop by its id and coin`);
    return;
  }
  if (path === PATHS.changeLeverage) {
    const lever = record(path, body);
    onlyKeys(path, lever, LEVERAGE_KEYS);
    if (numText(lever.openType) !== '1') throw new UnprotectedOrderError('leverage is set for isolated margin (openType 1)');
    return;
  }
  if (path === PATHS.changePositionMode) {
    const mode = record(path, body);
    onlyKeys(path, mode, MODE_KEYS);
    if (numText(mode.positionMode) !== '2') throw new UnprotectedOrderError('the position mode is only ever set to one-way (2)');
    return;
  }
  throw new UnprotectedOrderError(`${path}: no body check for this call`);
}

// ─── names ───────────────────────────────────────────────────────────

/** BTC-USDT → BTC_USDT. */
export const symbolOf = (instId: string): string => instId.replace('-', '_');
/** BTC_USDT → BTC-USDT. */
export const instIdOf = (symbol: string): string => symbol.toUpperCase().replace('_', '-');

// ─── spacing ─────────────────────────────────────────────────────────

/** Public data per IP: MEXC allows 10 requests per 2 s per endpoint; 4 at once, then about 4 a second across them. */
export const PUBLIC_GATE = new RateGate(240, 4);

/** What MEXC counts per account (UID). */
export interface MexcGates {
  /** Every private call: 20 per 2 s per endpoint; 4 at once, then 8 a second across them. */
  account: RateGate;
  /** Orders placed and cancelled: 4 per 2 s. */
  orders: RateGate;
  /** Stop orders placed and moved: 5 per 2 s. */
  stops: RateGate;
  /** Leverage and position mode: 10 per 10 s. */
  settings: RateGate;
}

export const accountGates = (): MexcGates => ({
  account: new RateGate(125, 4),
  orders: new RateGate(550, 2),
  stops: new RateGate(450, 2),
  settings: new RateGate(1_100, 2),
});

export const unlimitedGates = (): MexcGates => ({ account: new RateGate(0), orders: new RateGate(0), stops: new RateGate(0), settings: new RateGate(0) });

const extraGate = (gates: MexcGates, path: string): RateGate | null => {
  if (path === PATHS.createOrder || path === PATHS.cancelOrder) return gates.orders;
  if (path === PATHS.placeStop || path === PATHS.moveStop || path === PATHS.cancelStop) return gates.stops;
  if (path === PATHS.changeLeverage || path === PATHS.changePositionMode) return gates.settings;
  return null;
};

/** What a sub-account's two clients share: which order is which id, each coin's leverage, and the coins traded lately. */
export class MexcShared {
  private ids = new Map<string, string | null>();
  /** Leverage set per coin (MEXC asks for it on each entry). */
  readonly leverage = new Map<string, number>();
  /** Coins an order was sent on, and when (ms): their fills are read. */
  readonly touched = new Map<string, number>();
  hasId(orderId: string): boolean {
    return this.ids.has(orderId);
  }
  idOf(orderId: string): string | null {
    return this.ids.get(orderId) ?? null;
  }
  setId(orderId: string, externalOid: string | null): void {
    this.ids.delete(orderId);
    this.ids.set(orderId, externalOid);
    if (this.ids.size > 5_000) for (const key of [...this.ids.keys()].slice(0, 1_000)) this.ids.delete(key);
  }
}

// ─── answers ─────────────────────────────────────────────────────────

const envelope = z.object({
  success: z.boolean().nullish(),
  code: z.union([z.string(), z.number()]).transform(String),
  message: z.string().nullish(),
  msg: z.string().nullish(),
  data: z.unknown().optional(),
});
const str = z.union([z.string(), z.number()]).transform(String);
const optStr = z.union([z.string(), z.number()]).nullish().transform(value => (value === undefined || value === null || value === '' ? null : String(value)));
const optNum = z.union([z.string(), z.number()]).nullish().transform(value => (value === undefined || value === null || value === '' ? null : Number(value)));

const orderRow = z.object({
  orderId: str,
  symbol: z.string(),
  price: optStr,
  vol: str,
  side: optNum,
  orderType: optNum,
  dealVol: optStr,
  state: optNum,
  externalOid: optStr,
  reduceOnly: z.boolean().nullish(),
  stopLossPrice: optStr,
});
type OrderRow = z.infer<typeof orderRow>;

const stopRow = z.object({
  id: str,
  orderId: optStr,
  symbol: z.string(),
  positionId: optStr,
  stopLossPrice: optStr,
  takeProfitPrice: optStr,
  state: optNum,
  positionType: optNum,
  vol: optStr,
});
type StopRow = z.infer<typeof stopRow>;

const positionRow = z.object({
  positionId: str,
  symbol: z.string(),
  positionType: optNum,
  openType: optNum,
  state: optNum,
  holdVol: str,
  holdAvgPrice: optStr,
  leverage: optNum,
});
type PositionRow = z.infer<typeof positionRow>;

const fillRow = z.object({
  id: str,
  symbol: z.string(),
  side: optNum,
  vol: str,
  price: str,
  fee: optStr,
  orderId: str,
  timestamp: optNum,
});

/** MEXC's sides: 1 open long, 2 close short (both buy); 3 open short, 4 close long (both sell). */
const sideOf = (code: number | null): Side => (code === 3 || code === 4 ? 'sell' : 'buy');
const TYPES: Record<number, OrderInfo['type']> = { 1: 'limit', 2: 'post_only', 4: 'fok', 5: 'market', 6: 'market' };

/** MEXC's order states: 1 not yet in the book, 2 resting (a part may have filled), 3 filled, 4 cancelled, 5 invalid (nothing filled). */
function stateOf(row: OrderRow): OrderInfo['state'] {
  const filled = d(row.dealVol ?? '0');
  if (row.state === 3) return 'filled';
  if (row.state === 4 || row.state === 5) return 'canceled';
  if (row.state === 1 || row.state === 2) return filled.gt(0) ? 'partially_filled' : 'open';
  return 'other';
}

function orderInfo(row: OrderRow): OrderInfo {
  return {
    orderId: row.orderId, clientOrderId: row.externalOid, instId: instIdOf(row.symbol), side: sideOf(row.side),
    type: row.orderType !== null ? (TYPES[row.orderType] ?? 'other') : 'other', price: row.price, size: row.vol, filled: row.dealVol ?? '0',
    reduceOnly: row.reduceOnly === true || row.side === 2 || row.side === 4, stop: positive(row.stopLossPrice) ? row.stopLossPrice : null, state: stateOf(row),
  };
}

export interface MexcClientOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The process's public gate; tests give their own. */
  publicGate?: RateGate;
  /** The sub-account's gates, shared by its clients (`accountGates()`). */
  gates?: MexcGates;
  /** What the sub-account's clients share. */
  shared?: MexcShared;
  timeoutMs?: number;
  /** The reconciler's client: its requests wait for the snapshots'. */
  low?: boolean;
}

type Params = Record<string, string | number | undefined>;
interface Call {
  /** The path's parts in braces: `{symbol}`. */
  path?: Record<string, string>;
  params?: Params;
  body?: unknown;
}

/** Fills are read for the coins traded in the last day. */
const TOUCHED_MS = 86_400_000;

export class MexcClient implements Exchange {
  readonly exchange = NAME;
  readonly fillOrKillEntries = true;
  requests = 0;
  readonly baseUrl: string;
  private rejected: KeyRejected | null = null;
  private readonly gates: MexcGates;
  private readonly shared: MexcShared;

  constructor(
    readonly venue: Venue,
    private readonly keys: MexcKeys | null,
    private readonly options: MexcClientOptions = {}
  ) {
    if (venue !== 'live') throw new Error(NO_DEMO);
    this.baseUrl = MEXC_URLS.live;
    this.gates = options.gates ?? accountGates();
    this.shared = options.shared ?? new MexcShared();
  }

  get keyRejected(): boolean {
    return this.rejected !== null;
  }

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** MEXC's refusal as the service's error kind. */
  private refused(path: string, code: string, message: string, status: number | null, write: boolean): ExchangeError {
    if (KEY_REFUSED.has(code)) return (this.rejected = new KeyRejected(NAME, path, code, message || 'the key was refused', status));
    if (DUPLICATE_CLIENT_ID.has(code)) return new DuplicateClientId(NAME, path, code, message, status);
    if (BUSY.has(code)) return new Busy(NAME, path, code, message, status);
    if (SYSTEM.has(code)) return write ? new Uncertain(NAME, path, code, `${message}: look it up before sending it again`, status) : new Busy(NAME, path, code, message, status);
    return new ExchangeError(NAME, path, code, message, status);
  }

  private async request(method: 'GET' | 'POST', template: string, call: Call = {}): Promise<unknown> {
    const route = `${method} ${template}`;
    if (!ALLOWED.has(route)) throw new Error(`this client may not call ${route}`);
    if (method === 'POST') assertBodyMexc(template, call.body);
    const isPublic = template.startsWith(PUBLIC);
    if (!isPublic && !this.keys) throw new Error(`${route} needs a key, and this client has none`);
    if (!isPublic && this.rejected) throw this.rejected;
    const wait = this.options.sleep ?? sleep;
    const low = this.options.low === true;
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = call.path?.[name];
      if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`${route}: no ${name} in the path`);
      return value;
    });
    // MEXC signs the parameters sorted by name, joined with &.
    const query = Object.entries(call.params ?? {})
      .filter(([, value]) => value !== undefined && value !== '')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join('&');
    const write = method === 'POST';
    const bodyText = write ? toJson(call.body ?? {}) : '';
    const extra = isPublic ? null : extraGate(this.gates, template);
    for (let attempt = 1; ; attempt += 1) {
      if (isPublic) await (this.options.publicGate ?? PUBLIC_GATE).pass(low);
      else {
        if (extra) await extra.pass(low);
        await this.gates.account.pass(low);
      }
      this.requests += 1;
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'trade-exec/0.1' };
      if (!isPublic && this.keys) {
        const time = String(this.now);
        headers.ApiKey = this.keys.key;
        headers['Request-Time'] = time;
        headers.Signature = signMexc(this.keys.secret, this.keys.key, time, write ? bodyText : query);
      }
      let response: Response;
      try {
        response = await (this.options.fetcher ?? fetch)(`${this.baseUrl}${path}${query ? `?${query}` : ''}`, {
          method, headers, body: write ? bodyText : undefined, signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
        });
      } catch (error) {
        const why = error instanceof Error ? error.name : 'network';
        if (write) throw new Uncertain(NAME, template, 'network', `${why}: look it up before sending it again`);
        if (attempt >= 3) throw new Busy(NAME, template, 'network', `${why}, ${attempt} times`);
        await wait(500 * attempt);
        continue;
      }
      if (response.status === 429) {
        // Too many requests: refused, so a write did not go through.
        if (write) throw new Busy(NAME, template, '429', 'too many requests', 429);
        if (attempt >= 3) throw new Busy(NAME, template, '429', `too many requests, ${attempt} times`, 429);
        await wait(1_000 * attempt);
        continue;
      }
      if (response.status >= 500) {
        if (write) throw new Uncertain(NAME, template, String(response.status), 'answered with an error: look it up before sending it again', response.status);
        if (attempt >= 3) throw new Busy(NAME, template, String(response.status), `answered ${response.status} ${attempt} times`, response.status);
        await wait(1_000 * attempt);
        continue;
      }
      let parsed: z.infer<typeof envelope> | null = null;
      try {
        parsed = envelope.parse(parseLongIds(await response.text()));
      } catch {
        parsed = null;
      }
      if (!parsed) {
        if (response.status === 401 || response.status === 403) {
          if (isPublic) throw new Busy(NAME, template, String(response.status), 'refused (too many requests?)', response.status);
          this.rejected = new KeyRejected(NAME, template, String(response.status), 'the key was refused', response.status);
          throw this.rejected;
        }
        if (write) throw new Uncertain(NAME, template, String(response.status), 'an answer of an unknown shape', response.status);
        throw new ExchangeError(NAME, template, String(response.status), 'an answer of an unknown shape', response.status);
      }
      if (parsed.code !== '0' || parsed.success === false) {
        const code = parsed.code === '0' ? 'failed' : parsed.code;
        const error = this.refused(template, code, parsed.message ?? parsed.msg ?? '', response.status, write);
        if (!(error instanceof KeyRejected) && !isPublic && (response.status === 401 || response.status === 403)) {
          this.rejected = new KeyRejected(NAME, template, code, parsed.message || parsed.msg || 'the key was refused', response.status);
          throw this.rejected;
        }
        // A read refused for too many requests or the clock is tried again; a write never is.
        if (!write && error instanceof Busy && attempt < 3) {
          await wait(1_000 * attempt);
          continue;
        }
        throw error;
      }
      return parsed.data;
    }
  }

  // ─── public ────────────────────────────────────────────────────────

  /** USDT-margined perpetuals, sized in contracts (`contractSize` of the coin each). */
  async instruments(): Promise<InstrumentInfo[]> {
    const rows = z.array(z.object({
      symbol: z.string(), baseCoin: z.string(), quoteCoin: z.string(), settleCoin: z.string().nullish(), contractSize: str, priceUnit: str,
      volUnit: optStr, minVol: str, maxLeverage: str, state: optNum, apiAllowed: z.boolean().nullish(), futureType: optNum,
    })).parse(await this.request('GET', PATHS.contracts));
    return rows
      .filter(row => row.quoteCoin.toUpperCase() === 'USDT' && (row.settleCoin ?? 'USDT').toUpperCase() === 'USDT' && (row.futureType ?? 1) === 1)
      .map(row => {
        const lot = d(row.volUnit ?? '1');
        const min = d(row.minVol).gt(lot) ? d(row.minVol) : lot;
        return {
          instId: instIdOf(row.symbol), contractValue: row.contractSize, lotSize: plain(lot), minSize: plain(min), tickSize: row.priceUnit,
          minNotional: MIN_ORDER_USDT, maxLeverage: Number(row.maxLeverage), live: row.state === 0 && row.apiAllowed !== false,
        };
      });
  }

  /** The last price from the ticker; the best bid and ask from the book itself (a ticker can lag it). */
  async ticker(instId: string): Promise<Ticker> {
    const symbol = symbolOf(instId);
    const [tick, book] = await Promise.all([
      this.request('GET', PATHS.ticker, { params: { symbol } }),
      this.request('GET', PATHS.depth, { path: { symbol }, params: { limit: 5 } }),
    ]);
    const row = z.object({ symbol: z.string().nullish(), lastPrice: str, bid1: optStr, ask1: optStr }).nullish().parse(tick);
    if (!row) throw new ExchangeError(NAME, PATHS.ticker, 'no-price', `no price for ${instId}`);
    const depth = z.object({ bids: z.array(z.array(z.union([z.string(), z.number()]))).nullish(), asks: z.array(z.array(z.union([z.string(), z.number()]))).nullish() }).nullish().parse(book);
    const best = (rows: (string | number)[][] | null | undefined) => (rows?.[0]?.[0] !== undefined ? String(rows[0][0]) : null);
    return { last: row.lastPrice, bid: best(depth?.bids) ?? row.bid1, ask: best(depth?.asks) ?? row.ask1 };
  }

  // ─── the sub-account ───────────────────────────────────────────────

  /**
   * MEXC's futures API says nothing of a key: not its account, its IP binding, its expiry or what it
   * may do. Reading the assets proves MEXC accepts it (a refused key throws `KeyRejected`); the rest is
   * unknown (null), which the start's check warns about, and `pnpm verify` proves it can trade.
   */
  async keyInfo(): Promise<KeyInfo> {
    await this.request('GET', PATHS.assets);
    return { canTrade: true, accountId: null, subAccount: null, ipCount: null, expiresAt: null };
  }

  /** The futures account's USDT: its equity, and what is free to open positions. */
  async balance(): Promise<Balance> {
    const rows = z.array(z.object({ currency: z.string(), equity: optStr, availableBalance: optStr, availableOpen: optStr })).parse((await this.request('GET', PATHS.assets)) ?? []);
    const usdt = rows.find(row => row.currency.toUpperCase() === 'USDT');
    if (!usdt || !usdt.equity) throw new ExchangeError(NAME, PATHS.assets, 'no-equity', 'no USDT equity in the answer');
    return { equity: usdt.equity, available: usdt.availableOpen ?? usdt.availableBalance ?? '0' };
  }

  /** One-way is the account's position mode (2); margin is isolated on every order this client sends (MEXC sets it per order). */
  async modes(): Promise<Modes> {
    const mode = optNum.parse(await this.request('GET', PATHS.positionMode));
    return {
      oneWay: mode === 2,
      isolated: true,
      detail: `position mode ${mode === 2 ? 'one-way' : mode === 1 ? 'hedge' : String(mode)}; margin isolated on every order (MEXC sets it per order)`,
    };
  }

  async setModes(): Promise<void> {
    const mode = optNum.parse(await this.request('GET', PATHS.positionMode));
    if (mode !== 2) await this.request('POST', PATHS.changePositionMode, { body: { positionMode: num(2) } });
  }

  /** Isolated leverage for both sides of the coin (MEXC keeps one per side), set while nothing is held. */
  async setLeverage(instId: string, leverage: number): Promise<void> {
    const symbol = symbolOf(instId);
    for (const positionType of [1, 2]) {
      await this.request('POST', PATHS.changeLeverage, { body: { symbol, leverage: num(leverage), openType: num(1), positionType: num(positionType) } });
    }
    this.shared.leverage.set(symbol, leverage);
  }

  /** The leverage an entry is sent with: as set here, else as MEXC has it for that side. */
  private async leverageFor(symbol: string, side: Side): Promise<number> {
    const known = this.shared.leverage.get(symbol);
    if (known) return known;
    const rows = z.array(z.object({ positionType: optNum, openType: optNum, leverage: optNum })).parse((await this.request('GET', PATHS.leverage, { params: { symbol } })) ?? []);
    const row = rows.find(item => item.positionType === (side === 'buy' ? 1 : 2) && (item.openType ?? 1) === 1) ?? rows[0];
    if (!row?.leverage) throw new ExchangeError(NAME, PATHS.leverage, 'no-leverage', `no leverage known for ${symbol}`);
    this.shared.leverage.set(symbol, row.leverage);
    return row.leverage;
  }

  private async positionRows(instId?: string): Promise<PositionRow[]> {
    const rows = z.array(positionRow).parse((await this.request('GET', PATHS.positions, { params: { symbol: instId ? symbolOf(instId) : undefined } })) ?? []);
    return rows.filter(row => !d(row.holdVol).isZero() && row.state !== 3 && (!instId || instIdOf(row.symbol) === instId));
  }

  async positions(instId?: string): Promise<PositionInfo[]> {
    return (await this.positionRows(instId)).map(row => ({
      instId: instIdOf(row.symbol), contracts: row.positionType === 2 ? plain(d(row.holdVol).abs().neg()) : plain(d(row.holdVol).abs()),
      entryPrice: row.holdAvgPrice, leverage: row.leverage,
    }));
  }

  private remember(row: OrderRow): OrderRow {
    this.shared.setId(row.orderId, row.externalOid);
    return row;
  }

  /** One order by MEXC's id, with its stop-loss; null when gone from MEXC's records. */
  private async orderById(orderId: string): Promise<OrderRow | null> {
    try {
      const row = orderRow.nullish().parse(await this.request('GET', PATHS.byId, { path: { orderId } }));
      return row ? this.remember(row) : null;
    } catch (error) {
      if (isGone(error)) return null;
      throw error;
    }
  }

  /**
   * Resting orders. MEXC's list doesn't carry an order's stop-loss, so an order that can open a
   * position (only one placed by hand: this client's entries never rest) is read again by its id.
   */
  async openOrders(instId?: string): Promise<OrderInfo[]> {
    const rows = z.array(orderRow).parse((await this.request('GET', PATHS.openOrders, { params: { page_num: 1, page_size: 100 } })) ?? [])
      .filter(row => !instId || instIdOf(row.symbol) === instId)
      .map(row => this.remember(row));
    const out: OrderInfo[] = [];
    for (const row of rows) {
      let info = orderInfo(row);
      if (!info.reduceOnly && info.stop === null) {
        const detail = await this.orderById(row.orderId);
        if (detail) info = { ...info, stop: orderInfo(detail).stop };
      }
      if (info.state === 'open' || info.state === 'partially_filled') out.push(info);
    }
    return out;
  }

  async findOrder(instId: string, clientOrderId: string): Promise<OrderInfo | null> {
    try {
      const row = orderRow.nullish().parse(await this.request('GET', PATHS.byExternal, { path: { symbol: symbolOf(instId), externalOid: clientOrderId } }));
      if (!row || (row.externalOid !== null && row.externalOid !== clientOrderId)) return null;
      return orderInfo(this.remember(row));
    } catch (error) {
      if (isGone(error)) return null;
      throw error;
    }
  }

  private async stopRows(instId?: string): Promise<StopRow[]> {
    const rows = z.array(stopRow).parse((await this.request('GET', PATHS.stopOrders, { params: { symbol: instId ? symbolOf(instId) : undefined, is_finished: 0, page_num: 1, page_size: 100 } })) ?? []);
    // 1: not triggered yet.
    return rows.filter(row => (row.state ?? 1) === 1 && (!instId || instIdOf(row.symbol) === instId));
  }

  /**
   * The position's take-profit/stop-loss orders, an entry's attached one among them once it filled.
   * The side that closes is the other of the position's (`positionType` 1, a long, closes with a
   * sell). One with no stop-loss (a take-profit placed by hand) has no trigger. MEXC gives them no
   * client id.
   */
  async stops(instId?: string): Promise<StopInfo[]> {
    return (await this.stopRows(instId)).map(row => ({
      stopId: row.id, clientOrderId: null, instId: instIdOf(row.symbol), side: row.positionType === 2 ? 'buy' : 'sell',
      trigger: positive(row.stopLossPrice) ? row.stopLossPrice : null,
    }));
  }

  /** MEXC lists fills per coin: those of the coins held and those this sub-account's clients sent an order on in the last day. */
  async fills(since?: number): Promise<FillInfo[]> {
    const now = this.now;
    const coins = new Set<string>();
    for (const [symbol, at] of this.shared.touched) {
      if (now - at <= TOUCHED_MS) coins.add(symbol);
      else this.shared.touched.delete(symbol);
    }
    for (const row of await this.positionRows()) coins.add(row.symbol.toUpperCase());
    const rows: z.infer<typeof fillRow>[] = [];
    for (const symbol of coins) {
      rows.push(...z.array(fillRow).parse((await this.request('GET', PATHS.fills, { params: { symbol, start_time: since, page_num: 1, page_size: 100 } })) ?? []));
    }
    const seen = new Set<string>();
    const sorted = rows.filter(row => !seen.has(row.id) && seen.add(row.id)).sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0)).slice(0, 100);
    // Fills carry no externalOid: it comes from the orders this sub-account's clients have seen, or is looked up.
    for (const orderId of [...new Set(sorted.map(row => row.orderId))].filter(id => !this.shared.hasId(id)).slice(0, 10)) {
      if (!(await this.orderById(orderId))) this.shared.setId(orderId, null);
    }
    return sorted.map(row => ({
      tradeId: row.id, orderId: row.orderId, clientOrderId: this.shared.idOf(row.orderId), instId: instIdOf(row.symbol), side: sideOf(row.side),
      price: row.price, contracts: row.vol, fee: row.fee ?? '0', at: row.timestamp ?? 0,
    }));
  }

  // ─── orders ────────────────────────────────────────────────────────

  /**
   * Places one order: fill-or-kill with its market stop-loss when it can open a position, else a
   * reduce-only limit or post-only limit. An id MEXC already has is refused here, before anything is
   * sent: MEXC may remember an externalOid only while its order is open.
   */
  async placeOrder(order: NewOrder): Promise<{ orderId: string }> {
    assertProtected({ side: order.side, type: order.type, reduceOnly: order.reduceOnly, price: order.price, stop: order.stop }, { fillOrKill: true });
    const symbol = symbolOf(order.instId);
    if (await this.findOrder(order.instId, order.clientOrderId)) {
      throw new DuplicateClientId(NAME, PATHS.createOrder, 'used', `externalOid ${order.clientOrderId} is already on MEXC`);
    }
    const body: Record<string, unknown> = {
      symbol, price: num(order.price), vol: num(order.size), type: num(order.type === 'fok' ? 4 : order.type === 'post_only' ? 2 : 1),
      openType: num(1), positionMode: num(2), reduceOnly: order.reduceOnly, externalOid: order.clientOrderId,
    };
    // One-way mode: buy is side 1 and sell side 3, a close told apart by reduceOnly alone.
    body.side = num(order.side === 'buy' ? 1 : 3);
    if (!order.reduceOnly) {
      body.leverage = num(await this.leverageFor(symbol, order.side));
      body.stopLossPrice = num(order.stop!);
      body.lossTrend = num(1);
    }
    this.shared.touched.set(symbol, this.now);
    const data = await this.request('POST', PATHS.createOrder, { body });
    const answer = z.union([str, z.object({ orderId: str })]).nullish().parse(data);
    const orderId = answer === null || answer === undefined ? null : typeof answer === 'string' ? answer : answer.orderId;
    if (!orderId) {
      const found = await this.findOrder(order.instId, order.clientOrderId);
      if (!found) throw new Uncertain(NAME, PATHS.createOrder, 'no-id', 'no order id in the answer, and none found by our id');
      return { orderId: found.orderId };
    }
    this.shared.setId(orderId, order.clientOrderId);
    return { orderId };
  }

  /**
   * A market stop-loss on the whole position at `trigger`. MEXC keeps one take-profit/stop-loss order
   * on a position (a second is refused, 5005): the one there is moved to `trigger` in place and its id
   * returned, so the position is never without a stop; one is placed only when there is none.
   */
  async placeStop(args: { instId: string; side: Side; trigger: string; clientOrderId: string }): Promise<{ stopId: string | null }> {
    assertStopKept(args.trigger);
    const held = (await this.positionRows(args.instId))[0];
    if (!held) throw new ExchangeError(NAME, PATHS.placeStop, 'no-position', `no ${args.instId} position to put a stop on`);
    const long = held.positionType !== 2;
    if (args.side !== (long ? 'sell' : 'buy')) throw new ExchangeError(NAME, PATHS.placeStop, 'wrong-side', `a ${args.side} stop would not close the ${long ? 'long' : 'short'} position`);
    const existing = (await this.stopRows(args.instId)).find(row => positive(row.stopLossPrice) && (!row.positionId || row.positionId === held.positionId));
    if (existing) {
      if (!d(existing.stopLossPrice!).eq(d(args.trigger))) {
        await this.request('POST', PATHS.moveStop, { body: { stopPlanOrderId: num(existing.id), stopLossPrice: num(args.trigger), lossTrend: num(1) } });
      }
      return { stopId: existing.id };
    }
    const data = await this.request('POST', PATHS.placeStop, {
      body: { positionId: num(held.positionId), vol: num(plain(d(held.holdVol).abs())), volType: num(2), stopLossPrice: num(args.trigger), lossTrend: num(1), stopLossType: num(0) },
    });
    const answer = z.union([str, z.object({ id: str })]).nullish().parse(data);
    const stopId = answer === null || answer === undefined ? null : typeof answer === 'string' ? answer : answer.id;
    if (stopId) return { stopId };
    const placed = (await this.stopRows(args.instId)).find(row => positive(row.stopLossPrice) && d(row.stopLossPrice!).eq(d(args.trigger)));
    return { stopId: placed?.id ?? null };
  }

  /** This client's entries are fill-or-kill and never rest: there is no resting entry's stop to move. */
  async moveEntryStop(args: { instId: string; orderId: string; stop: string; requestId: string }): Promise<void> {
    assertStopKept(args.stop);
    throw new ExchangeError(NAME, 'moveEntryStop', 'no-resting-entry', `order ${args.orderId} was not placed by this client: entries on MEXC are fill-or-kill and never rest, so its stop was not moved`);
  }

  async cancelOrder(instId: string, orderId: string): Promise<'cancelled' | 'gone'> {
    try {
      const data = z.array(z.object({ orderId: optStr, errorCode: optStr, errorMsg: optStr })).nullish().parse(await this.request('POST', PATHS.cancelOrder, { body: [num(orderId)] }));
      const row = data?.find(item => item.orderId === orderId) ?? data?.[0];
      if (!row || !row.errorCode || row.errorCode === '0') return 'cancelled';
      if (GONE_CODES.has(row.errorCode) || GONE_WORDS.test(row.errorMsg ?? '')) return 'gone';
      throw new ExchangeError(NAME, PATHS.cancelOrder, row.errorCode, row.errorMsg ?? `${instId}: not cancelled`);
    } catch (error) {
      if (isGone(error)) return 'gone';
      throw error;
    }
  }

  /** Cancels one stop order by its id (read from the list first). */
  async cancelStop(instId: string, stopId: string): Promise<'cancelled' | 'gone'> {
    const row = (await this.stopRows(instId)).find(stop => stop.id === stopId);
    if (!row) return 'gone';
    try {
      await this.request('POST', PATHS.cancelStop, { body: [{ symbol: row.symbol, stopPlanOrderId: num(stopId) }] });
      return 'cancelled';
    } catch (error) {
      if (isGone(error)) return 'gone';
      throw error;
    }
  }
}
