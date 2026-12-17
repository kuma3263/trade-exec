/**
 * BloFin's REST API for one sub-account, signed with that sub-account's own key: the `Exchange`
 * (`src/exchange/types.ts`) on BloFin.
 *
 * - The address is one of two constants, chosen by the mode: `live` (real money) or `demo`
 *   (BloFin's demo-trading environment). No setting, argument or variable gives it another host.
 *   The dry mode and the tests hand a fake exchange in as `fetcher`; the host is still the constant.
 * - It may only make the calls on `ALLOWED`: no transfer, no withdrawal, no batch or algo order, no
 *   close-position (a market order), so the only way to open a position is `placeOrder`, which the
 *   two rules guard (`assertProtected` on the order, `assertBodyProtected` on the exact body).
 * - The key, secret and passphrase live only in this object: never logged, never put in an error,
 *   never stored.
 * - Every answer is checked: BloFin answers HTTP 200 with a non-zero `code` for a refusal, and an
 *   action's own `code` inside `data`. Codes become the service's error kinds (`errors.ts`).
 * - Reads are retried on 429, 5xx and timeouts. A write is never resent here: a write that may or
 *   may not have reached BloFin throws `Uncertain`, and the caller looks the order up by its
 *   clientOrderId before trying again.
 * - Spacing: BloFin allows 500 requests a minute per IP (one gate for every sub-account in the
 *   process) and 30 trading requests per 10 s per account.
 */

import { createHmac, randomUUID } from 'node:crypto';
import * as z from 'zod/v4';
import { Busy, DuplicateClientId, ExchangeError, KeyRejected, Uncertain } from '../../exchange/errors';
import { RateGate } from '../../exchange/gate';
import { assertLimit, assertProtected, assertStopKept, positive, UnprotectedOrderError } from '../../exchange/guard';
import type { Balance, Exchange, FillInfo, InstrumentInfo, KeyInfo, Modes, NewOrder, OrderInfo, PositionInfo, Side, StopInfo, Ticker, Venue } from '../../exchange/types';
import { sleep } from '../../util';

export const BLOFIN_URLS = {
  live: 'https://openapi.blofin.com',
  demo: 'https://demo-trading-openapi.blofin.com',
} as const;

/** Every call this client may make, as "METHOD path". */
export const ALLOWED = new Set([
  'GET /api/v1/user/query-apikey',
  'GET /api/v1/account/balance',
  'GET /api/v1/account/positions',
  'GET /api/v1/account/margin-mode',
  'GET /api/v1/account/position-mode',
  'POST /api/v1/account/set-margin-mode',
  'POST /api/v1/account/set-position-mode',
  'POST /api/v1/account/set-leverage',
  'POST /api/v1/trade/order',
  'POST /api/v1/trade/order-tpsl',
  'POST /api/v1/trade/amend-order',
  'POST /api/v1/trade/cancel-order',
  'POST /api/v1/trade/cancel-tpsl',
  'GET /api/v1/trade/orders-pending',
  'GET /api/v1/trade/orders-history',
  'GET /api/v1/trade/orders-tpsl-pending',
  'GET /api/v1/trade/fills-history',
  'GET /api/v1/market/instruments',
  'GET /api/v1/market/tickers',
  'GET /api/v1/market/books',
]);

const PUBLIC = /^GET \/api\/v1\/market\//;
const TRADING = /^POST \/api\/v1\/(trade|account\/set-)/;
const NAME = 'blofin';

/** BloFin's codes for a key it won't take: nothing more is sent with it until restart. */
const KEY_REFUSED = new Set(['401', '152401', '152402', '152406', '152408', '152409']);
/**
 * BloFin's refusal of a clientOrderId already used. Its demo answered a used order id with 102002
 * "Duplicate customized order ID" (the exchange suite, 2026-12-17), not the 152030 this client was
 * written for, which stays. 102002 is also its code for other bad parameters ("price is required"), so
 * the words decide. Taken for any other refusal, an entry sent again after a lost answer is dropped as
 * refused, and the first one, resting on the exchange, is then cancelled as one this copy didn't place.
 */
const isDuplicate = (code: string, message: string): boolean => code === '152030' || /duplicat\w*\s+(customi[sz]ed\s+)?(algo\s+)?(client\s*)?(order\s*)?id\b/i.test(message);
/** Codes that pass by themselves: too many requests, the clock, a repeated nonce. */
const BUSY = new Set(['429', '152405', '152407']);
/** BloFin's words for an order or TP/SL that is already filled, cancelled or unknown. */
const GONE = /filled|triggered|cancel+ed|not exist|no position/i;
const isGone = (error: unknown): boolean => error instanceof ExchangeError && !(error instanceof Uncertain) && !(error instanceof KeyRejected) && !(error instanceof Busy) && GONE.test(error.detail);

export interface BlofinKeys {
  key: string;
  secret: string;
  passphrase: string;
}

/** BloFin's signature: Base64 of the hex HMAC-SHA256 of path + METHOD + timestamp + nonce + body. */
export function signBlofin(secret: string, method: 'GET' | 'POST', pathWithQuery: string, timestamp: string, nonce: string, body: string): string {
  const hex = createHmac('sha256', secret).update(`${pathWithQuery}${method}${timestamp}${nonce}${body}`).digest('hex');
  return Buffer.from(hex, 'utf8').toString('base64');
}

/**
 * The two rules on the exact body about to be sent to `POST /api/v1/trade/order`: a limit with its
 * price, and anything not reduce-only carries `slTriggerPrice` with a market stop (`slOrderPrice` -1).
 */
export function assertBodyProtected(body: unknown): void {
  const rows = Array.isArray(body) ? body : [body];
  for (const row of rows) {
    if (!row || typeof row !== 'object') throw new UnprotectedOrderError('an order body that is not an object');
    const order = row as Record<string, unknown>;
    assertLimit({ type: String(order.orderType), price: typeof order.price === 'string' ? order.price : null });
    if (order.reduceOnly === 'true') continue;
    if (!positive(typeof order.slTriggerPrice === 'string' ? order.slTriggerPrice : null)) throw new UnprotectedOrderError('the order body has no stop-loss');
    if (order.slOrderPrice !== '-1') throw new UnprotectedOrderError('the order body\'s stop-loss is not a market stop (slOrderPrice -1)');
  }
}

/** BloFin allows 500 a minute per IP: 20 at once, then 400 a minute, is at most 420 in any minute. */
export const IP_GATE = new RateGate(150, 20);

/** BloFin allows 30 trading requests per 10 s per account: 4 at once, then one per 400 ms, is at most 29. */
export const tradeGate = (): RateGate => new RateGate(400, 4);

const envelope = z.object({ code: z.union([z.string(), z.number()]).transform(String), msg: z.string().nullish(), data: z.unknown().optional() });
const str = z.union([z.string(), z.number()]).transform(String);
const optStr = str.nullish().transform(value => value ?? null);

const positionRow = z.object({
  instId: z.string(),
  leverage: optStr,
  /** Signed contracts in one-way mode: + long, − short. */
  positions: str,
  averagePrice: optStr,
});

const orderRow = z.object({
  orderId: str,
  clientOrderId: optStr,
  instId: z.string(),
  side: optStr,
  orderType: optStr,
  price: optStr,
  size: optStr,
  filledSize: optStr,
  reduceOnly: optStr,
  state: optStr,
  slTriggerPrice: optStr,
});
type OrderRow = z.infer<typeof orderRow>;

const tpslRow = z.object({
  tpslId: str,
  clientOrderId: optStr,
  instId: z.string(),
  side: optStr,
  slTriggerPrice: optStr,
});

const fillRow = z.object({
  instId: z.string(),
  tradeId: str,
  orderId: str,
  clientOrderId: optStr,
  fillPrice: str,
  fillSize: str,
  side: optStr,
  fee: optStr,
  ts: str,
});

const actionRow = z.object({ orderId: optStr, tpslId: optStr, clientOrderId: optStr, code: optStr, msg: optStr });

const sideOf = (value: string | null): Side => (value === 'sell' ? 'sell' : 'buy');
const ORDER_TYPES = new Set(['limit', 'post_only', 'market']);
const ORDER_STATES: Record<string, OrderInfo['state']> = { live: 'open', partially_filled: 'partially_filled', filled: 'filled', canceled: 'canceled', cancelled: 'canceled' };

function orderInfo(row: OrderRow): OrderInfo {
  return {
    orderId: row.orderId, clientOrderId: row.clientOrderId, instId: row.instId, side: sideOf(row.side),
    type: row.orderType && ORDER_TYPES.has(row.orderType) ? (row.orderType as OrderInfo['type']) : 'other',
    price: row.price, size: row.size ?? '0', filled: row.filledSize ?? '0', reduceOnly: row.reduceOnly === 'true',
    stop: positive(row.slTriggerPrice) ? row.slTriggerPrice : null, state: ORDER_STATES[row.state ?? ''] ?? 'other',
  };
}

export interface BlofinClientOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  nonce?: () => string;
  /** The process's IP gate; tests give their own. */
  gate?: RateGate;
  /** The account's trading gate, shared by its clients (`tradeGate()`); tests give their own. */
  tradeGate?: RateGate;
  timeoutMs?: number;
  /** The reconciler's client: its requests wait for the snapshots'. */
  low?: boolean;
}

export class BlofinClient implements Exchange {
  readonly exchange = NAME;
  requests = 0;
  private readonly trades: RateGate;
  private rejected: KeyRejected | null = null;
  readonly baseUrl: string;

  constructor(
    readonly venue: Venue,
    private readonly keys: BlofinKeys | null,
    private readonly options: BlofinClientOptions = {}
  ) {
    this.baseUrl = BLOFIN_URLS[venue];
    this.trades = options.tradeGate ?? tradeGate();
  }

  get keyRejected(): boolean {
    return this.rejected !== null;
  }

  /** BloFin's refusal as the service's error kind. */
  private refused(path: string, code: string, message: string, status: number | null): ExchangeError {
    if (KEY_REFUSED.has(code)) return (this.rejected = new KeyRejected(NAME, path, code, message || 'the key was refused', status));
    if (isDuplicate(code, message)) return new DuplicateClientId(NAME, path, code, message, status);
    if (BUSY.has(code)) return new Busy(NAME, path, code, message, status);
    return new ExchangeError(NAME, path, code, message, status);
  }

  private async request(method: 'GET' | 'POST', path: string, params: Record<string, string | number | undefined> = {}, body?: unknown): Promise<unknown> {
    const call = `${method} ${path}`;
    if (!ALLOWED.has(call)) throw new Error(`this client may not call ${call}`);
    if (path === '/api/v1/trade/order') assertBodyProtected(body);
    const isPublic = PUBLIC.test(call);
    if (!isPublic && !this.keys) throw new Error(`${call} needs a key, and this client has none`);
    if (!isPublic && this.rejected) throw this.rejected;
    const now = this.options.now ?? Date.now;
    const wait = this.options.sleep ?? sleep;
    const gate = this.options.gate ?? IP_GATE;
    const query = Object.entries(params).filter(([, value]) => value !== undefined && value !== '');
    const pathWithQuery = query.length ? `${path}?${query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')}` : path;
    const bodyText = method === 'POST' ? JSON.stringify(body ?? {}) : '';
    const trading = TRADING.test(call);
    for (let attempt = 1; ; attempt += 1) {
      if (trading) await this.trades.pass(this.options.low === true);
      await gate.pass(this.options.low === true);
      this.requests += 1;
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'trade-exec/0.1' };
      if (!isPublic && this.keys) {
        const timestamp = String(now());
        const nonce = (this.options.nonce ?? randomUUID)();
        headers['ACCESS-KEY'] = this.keys.key;
        headers['ACCESS-SIGN'] = signBlofin(this.keys.secret, method, pathWithQuery, timestamp, nonce, bodyText);
        headers['ACCESS-TIMESTAMP'] = timestamp;
        headers['ACCESS-NONCE'] = nonce;
        headers['ACCESS-PASSPHRASE'] = this.keys.passphrase;
      }
      let response: Response;
      try {
        response = await (this.options.fetcher ?? fetch)(`${this.baseUrl}${pathWithQuery}`, {
          method, headers, body: method === 'POST' ? bodyText : undefined, signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
        });
      } catch (error) {
        const why = error instanceof Error ? error.name : 'network';
        if (method === 'POST') throw new Uncertain(NAME, path, 'network', `${why}: look it up before sending it again`);
        if (attempt >= 3) throw new Busy(NAME, path, 'network', `${why}, ${attempt} times`);
        await wait(500 * attempt);
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        // A 403 is also BloFin's firewall (too many requests): five minutes' ban, not a bad key.
        if (response.status === 403 && isPublic) throw new Busy(NAME, path, '403', 'refused by BloFin\'s firewall (too many requests?)', 403);
        this.rejected = new KeyRejected(NAME, path, String(response.status), 'the key was refused', response.status);
        throw this.rejected;
      }
      if (response.status === 429 || response.status >= 500) {
        if (method === 'POST') throw new Uncertain(NAME, path, String(response.status), 'answered with an error: look it up before sending it again', response.status);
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
      if (parsed.code !== '0') {
        if (KEY_REFUSED.has(parsed.code)) throw this.refused(path, parsed.code, parsed.msg ?? '', response.status);
        // An action's own code and message, when BloFin put one in `data`.
        const inner = actionRow.safeParse(Array.isArray(parsed.data) ? parsed.data[0] : parsed.data);
        const code = inner.success && inner.data.code && inner.data.code !== '0' ? inner.data.code : parsed.code;
        const message = (inner.success ? inner.data.msg : null) ?? parsed.msg ?? '';
        throw this.refused(path, code, message, response.status);
      }
      return parsed.data;
    }
  }

  /** An action's answer: a per-order code inside `data` (an object or a one-item array). */
  private action(path: string, data: unknown) {
    const row = actionRow.parse(Array.isArray(data) ? data[0] : data);
    if (row.code && row.code !== '0') throw this.refused(path, row.code, row.msg ?? 'refused', null);
    return row;
  }

  // ─── public ────────────────────────────────────────────────────────

  async instruments(): Promise<InstrumentInfo[]> {
    const rows = z.array(z.object({ instId: z.string(), contractValue: str, lotSize: str, minSize: str, tickSize: str, maxLeverage: str, state: optStr }))
      .parse(await this.request('GET', '/api/v1/market/instruments'));
    return rows.map(row => ({
      instId: row.instId, contractValue: row.contractValue, lotSize: row.lotSize, minSize: row.minSize, tickSize: row.tickSize,
      maxLeverage: Number(row.maxLeverage), live: !row.state || row.state === 'live',
    }));
  }

  /**
   * The last price from the ticker, and the best bid and ask from the order book itself. BloFin's
   * ticker lags its book by a tick or more about one read in ten (measured on demo and live on
   * 2026-12-11), and a post-only order priced off a stale ask or bid crosses the book and is
   * cancelled on arrival (`cancel_by_post_only_depth`): that lost both of ryukxbt's demo entries
   * that day. The ticker's bid and ask stand in only when the book has no side.
   */
  async ticker(instId: string): Promise<Ticker> {
    const level = z.array(z.union([z.string(), z.number()]).transform(String));
    const [rows, books] = await Promise.all([
      this.request('GET', '/api/v1/market/tickers', { instId }).then(value => z.array(z.object({ instId: z.string(), last: str, bidPrice: optStr, askPrice: optStr })).parse(value)),
      this.request('GET', '/api/v1/market/books', { instId, size: 1 }).then(value => z.array(z.object({ bids: z.array(level), asks: z.array(level) })).parse(value)),
    ]);
    const row = rows.find(item => item.instId === instId);
    if (!row) throw new ExchangeError(NAME, '/api/v1/market/tickers', 'no-price', `no price for ${instId}`);
    const book = books[0];
    return { last: row.last, bid: book?.bids[0]?.[0] ?? row.bidPrice, ask: book?.asks[0]?.[0] ?? row.askPrice };
  }

  // ─── the sub-account ───────────────────────────────────────────────

  /**
   * What BloFin says about this key. `parentUid` is the main account's uid for a sub-account's key,
   * and "0" for the main account's own key; `uid` is the account the key trades.
   */
  async keyInfo(): Promise<KeyInfo> {
    const row = z.object({
      uid: optStr,
      parentUid: optStr,
      readOnly: z.union([z.number(), z.string()]).transform(Number),
      ips: z.array(z.string()).nullish(),
      expireTime: optStr,
    }).parse(await this.request('GET', '/api/v1/user/query-apikey'));
    const expires = row.expireTime ? Number(row.expireTime) : 0;
    return {
      canTrade: row.readOnly !== 1,
      accountId: row.uid,
      subAccount: row.parentUid === null ? null : row.parentUid !== '0',
      ipCount: row.ips === undefined || row.ips === null ? null : row.ips.filter(ip => ip.trim()).length,
      expiresAt: expires > 0 ? expires : null,
    };
  }

  /** The futures account's USDT equity and what is free. */
  async balance(): Promise<Balance> {
    const row = z.object({
      totalEquity: optStr,
      details: z.array(z.object({ currency: z.string(), equity: optStr, available: optStr, balance: optStr })).nullish(),
    }).parse(await this.request('GET', '/api/v1/account/balance'));
    const usdt = row.details?.find(item => item.currency === 'USDT');
    const equity = usdt?.equity ?? row.totalEquity;
    if (!equity) throw new ExchangeError(NAME, '/api/v1/account/balance', 'no-equity', 'no USDT equity in the answer');
    return { equity, available: usdt?.available ?? usdt?.balance ?? '0' };
  }

  async modes(): Promise<Modes> {
    const { positionMode } = z.object({ positionMode: z.string() }).parse(await this.request('GET', '/api/v1/account/position-mode'));
    const { marginMode } = z.object({ marginMode: z.string() }).parse(await this.request('GET', '/api/v1/account/margin-mode'));
    return { oneWay: positionMode === 'net_mode', isolated: marginMode === 'isolated', detail: `position mode ${positionMode}, margin mode ${marginMode}` };
  }

  async setModes(): Promise<void> {
    const now = await this.modes();
    if (!now.oneWay) await this.request('POST', '/api/v1/account/set-position-mode', {}, { positionMode: 'net_mode' });
    if (!now.isolated) await this.request('POST', '/api/v1/account/set-margin-mode', {}, { marginMode: 'isolated' });
  }

  async setLeverage(instId: string, leverage: number): Promise<void> {
    await this.request('POST', '/api/v1/account/set-leverage', {}, { instId, leverage: String(leverage), marginMode: 'isolated', positionSide: 'net' });
  }

  async positions(instId?: string): Promise<PositionInfo[]> {
    return z.array(positionRow).parse(await this.request('GET', '/api/v1/account/positions', { instId }))
      .filter(row => Number(row.positions) !== 0)
      .map(row => ({ instId: row.instId, contracts: row.positions, entryPrice: row.averagePrice, leverage: row.leverage ? Number(row.leverage) || null : null }));
  }

  async openOrders(instId?: string): Promise<OrderInfo[]> {
    return z.array(orderRow).parse(await this.request('GET', '/api/v1/trade/orders-pending', { instId, limit: 100 })).map(orderInfo);
  }

  private async ordersHistory(instId?: string): Promise<OrderInfo[]> {
    return z.array(orderRow).parse(await this.request('GET', '/api/v1/trade/orders-history', { instId, limit: 100 })).map(orderInfo);
  }

  async findOrder(instId: string, clientOrderId: string): Promise<OrderInfo | null> {
    for (const read of [() => this.openOrders(instId), () => this.ordersHistory(instId)]) {
      const hit = (await read()).find(row => row.clientOrderId === clientOrderId);
      if (hit) return hit;
    }
    return null;
  }

  async stops(instId?: string): Promise<StopInfo[]> {
    return z.array(tpslRow).parse(await this.request('GET', '/api/v1/trade/orders-tpsl-pending', { instId, limit: 100 })).map(row => ({
      stopId: row.tpslId, clientOrderId: row.clientOrderId, instId: row.instId, side: sideOf(row.side), trigger: positive(row.slTriggerPrice) ? row.slTriggerPrice : null,
    }));
  }

  async fills(since?: number): Promise<FillInfo[]> {
    return z.array(fillRow).parse(await this.request('GET', '/api/v1/trade/fills-history', { begin: since, limit: 100 })).map(row => ({
      tradeId: row.tradeId, orderId: row.orderId, clientOrderId: row.clientOrderId, instId: row.instId, side: row.side ?? '', price: row.fillPrice, contracts: row.fillSize, fee: row.fee ?? '0', at: Number(row.ts),
    }));
  }

  // ─── orders ────────────────────────────────────────────────────────

  /** Places one order. Anything not reduce-only must carry its stop. */
  async placeOrder(order: NewOrder): Promise<{ orderId: string }> {
    assertProtected({ side: order.side, type: order.type, reduceOnly: order.reduceOnly, price: order.price, stop: order.stop });
    const path = '/api/v1/trade/order';
    const body: Record<string, string> = {
      instId: order.instId, marginMode: 'isolated', positionSide: 'net', side: order.side, orderType: order.type,
      size: order.size, price: order.price, reduceOnly: order.reduceOnly ? 'true' : 'false', clientOrderId: order.clientOrderId,
    };
    if (order.stop) Object.assign(body, { slTriggerPrice: order.stop, slOrderPrice: '-1', slTriggerPriceType: 'last' });
    const row = this.action(path, await this.request('POST', path, {}, body));
    if (!row.orderId) throw new Uncertain(NAME, path, 'no-id', 'no order id in the answer');
    return { orderId: row.orderId };
  }

  /** A stop-loss on the whole position (size -1), run at the market when the last price reaches it. */
  async placeStop(args: { instId: string; side: Side; trigger: string; clientOrderId: string }): Promise<{ stopId: string | null }> {
    assertStopKept(args.trigger);
    const path = '/api/v1/trade/order-tpsl';
    const data = await this.request('POST', path, {}, {
      instId: args.instId, marginMode: 'isolated', positionSide: 'net', side: args.side, size: '-1', reduceOnly: 'true',
      slTriggerPrice: args.trigger, slOrderPrice: '-1', slTriggerPriceType: 'last', clientOrderId: args.clientOrderId,
    });
    return { stopId: this.action(path, data).tpslId ?? null };
  }

  /** Moves the stop attached to a resting entry. A stop is never removed: BloFin's "0" is refused. */
  async moveEntryStop(args: { instId: string; orderId: string; stop: string; requestId: string }): Promise<void> {
    assertStopKept(args.stop);
    const path = '/api/v1/trade/amend-order';
    this.action(path, await this.request('POST', path, {}, {
      instId: args.instId, orderId: args.orderId, requestId: args.requestId, newSlTriggerPrice: args.stop, newSlOrderPrice: '-1', newSlTriggerPriceType: 'last',
    }));
  }

  async cancelOrder(instId: string, orderId: string): Promise<'cancelled' | 'gone'> {
    const path = '/api/v1/trade/cancel-order';
    try {
      this.action(path, await this.request('POST', path, {}, { instId, orderId }));
      return 'cancelled';
    } catch (error) {
      if (isGone(error)) return 'gone';
      throw error;
    }
  }

  async cancelStop(instId: string, stopId: string): Promise<'cancelled' | 'gone'> {
    const path = '/api/v1/trade/cancel-tpsl';
    try {
      const data = await this.request('POST', path, {}, [{ instId, tpslId: stopId }]);
      const row = actionRow.safeParse(Array.isArray(data) ? data[0] : data);
      if (row.success && row.data.code && row.data.code !== '0') throw this.refused(path, row.data.code, row.data.msg ?? 'refused', null);
      return 'cancelled';
    } catch (error) {
      if (isGone(error)) return 'gone';
      throw error;
    }
  }
}
