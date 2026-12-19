/**
 * The exchange boundary: everything trade-exec asks of an exchange, in words that belong to no
 * exchange. The rest of the service (`converge.ts`, `executor.ts`, `working.ts`, `reconcile.ts`)
 * talks only to an `Exchange`; each exchange is one client under `src/exchanges/<name>/` that turns
 * these calls into its own API, and one `ExchangeFactory` registered in `registry.ts`.
 *
 * To add an exchange, read "Adding an exchange" in AGENTS.md, copy `src/exchanges/template/`, and
 * prove the client with the conformance check (`conformance.ts`, `pnpm conformance`) on the
 * exchange's demo or testnet before it trades for anyone.
 *
 * What every client must keep (the conformance check tests each one):
 * - **USDT-margined linear perpetuals only**, named `COIN-USDT` here whatever the exchange calls
 *   them (BTCUSDT, BTC_USDT, BTC-USDT-SWAP): the client translates both ways.
 * - **Sizes in contracts.** `contractValue` is how much of the coin one contract is; an exchange
 *   that sizes orders in the coin itself has `contractValue` 1 and its quantity step as `lotSize`.
 * - **One-way positions, isolated margin**: one signed position per instrument (+ long, − short).
 * - **Every order is a limit or a post-only limit with a price**: no market order, no "close
 *   position" endpoint, no batch or algo endpoint that could skip the checks below.
 * - **Every order that can open or add to a position carries its stop-loss** (`NewOrder.stop`),
 *   attached to the order itself, so the exchange protects a fill the moment it happens, and runs
 *   the stop at the market when it triggers. An exchange that can't attach a stop-loss to a limit
 *   order can't be used. The client checks this itself (`assertProtected`, and on the exact body it
 *   sends) before anything is signed, besides the check every client gets from `guard.ts`.
 * - **A stop is never removed**: `moveEntryStop` moves it, and a position's old stop is cancelled
 *   only after its new one is live (the caller's order).
 * - **Our ids**: every order and stop carries our `clientOrderId` (32 hex characters, the same for
 *   one step every time it is tried). Placing an id the exchange has seen throws `DuplicateClientId`.
 * - **Errors by kind** (`errors.ts`): a refused key `KeyRejected`; a write whose answer was lost
 *   `Uncertain` (never sent again by the client: the caller looks it up by its id); too many
 *   requests or the clock `Busy`; anything the exchange refused `ExchangeError` with its own code
 *   and message. A cancel of something already filled, cancelled or unknown is `'gone'`, not an
 *   error.
 * - **Keys stay in the client**: never logged, never in an error message, never stored. A
 *   client talks to its exchange's fixed addresses only (live and demo); no setting gives it another
 *   host, and it makes no transfer or withdrawal call.
 * - **Spacing**: the client keeps under the exchange's request limits itself. `client` and `quiet`
 *   from one `connect` share one sub-account's limits; `quiet` (the reconciler's) waits for `client`.
 */

export type Side = 'buy' | 'sell';
export type Venue = 'live' | 'demo';

/** A USDT-margined linear perpetual. */
export interface InstrumentInfo {
  /** `COIN-USDT`, as trade-exec and the engine name it. */
  instId: string;
  /** How much of the coin one contract is: 0.001 for BloFin's BTC-USDT; 1 where orders are sized in the coin. */
  contractValue: string;
  /** The step of an order's size, in contracts. */
  lotSize: string;
  /** The smallest order, in contracts. */
  minSize: string;
  /**
   * The smallest order's value in USDT at its own price, where the exchange has one beside `minSize`
   * (MEXC: 5 USDT, its error 7008; not in its contract list). Unset: none.
   */
  minNotional?: string;
  /** The step of a price. */
  tickSize: string;
  maxLeverage: number;
  /** Open for trading now. */
  live: boolean;
}

/**
 * `bid` and `ask` are the order book's best, read now: every post-only order is priced from them, and
 * one priced off a lagging ticker crosses the book and is cancelled on arrival. Read them from the
 * exchange's order book where its ticker can lag (BloFin's does; see its client's `ticker`).
 */
export interface Ticker {
  last: string;
  bid: string | null;
  ask: string | null;
}

/** What the exchange says about the key in use. */
export interface KeyInfo {
  /** False for a read-only key. */
  canTrade: boolean;
  /** The account (sub-account) the key belongs to: two traders must never share one. Null when the exchange doesn't say. */
  accountId: string | null;
  /** True for a sub-account's key, false for the main account's, null when the exchange doesn't say. */
  subAccount: boolean | null;
  /** How many IP addresses the key is bound to: 0 is none, so anyone holding it can use it from anywhere. Null when the exchange doesn't say. */
  ipCount: number | null;
  /** When the key stops working (ms), or null. */
  expiresAt: number | null;
}

/** The futures account's USDT. */
export interface Balance {
  equity: string;
  available: string;
}

export interface Modes {
  /** One position per instrument (one-way, "net"), never a long and a short side by side. */
  oneWay: boolean;
  /** New positions use isolated margin. */
  isolated: boolean;
  /** The exchange's own words for both, for messages. */
  detail: string;
}

export interface PositionInfo {
  instId: string;
  /** Signed: + long, − short. A flat instrument is not listed. */
  contracts: string;
  entryPrice: string | null;
  leverage: number | null;
}

export interface OrderInfo {
  orderId: string;
  clientOrderId: string | null;
  instId: string;
  side: Side;
  /** As the exchange has it: an order placed by hand may be a market order or something else. */
  type: 'limit' | 'post_only' | 'fok' | 'market' | 'other';
  price: string | null;
  /** Contracts ordered, and filled so far. */
  size: string;
  filled: string;
  reduceOnly: boolean;
  /** The stop-loss attached to the order (an entry's), or null. */
  stop: string | null;
  state: 'open' | 'partially_filled' | 'filled' | 'canceled' | 'other';
}

/** A stop-loss resting on a position (or a conditional order on it placed by hand). */
export interface StopInfo {
  stopId: string;
  clientOrderId: string | null;
  instId: string;
  side: Side;
  /** The stop-loss's trigger price; null for a conditional order with no stop-loss (a take-profit trigger placed by hand). */
  trigger: string | null;
}

export interface FillInfo {
  /** The exchange's id of this fill: never the same for two fills. */
  tradeId: string;
  /** The exchange's id of the order it filled: how a fill is tied to its order. */
  orderId: string;
  /** Our id of that order, only where the exchange's fills carry it (BloFin's don't). */
  clientOrderId: string | null;
  instId: string;
  side: string;
  price: string;
  contracts: string;
  fee: string;
  /** When it filled (ms). */
  at: number;
}

export interface NewOrder {
  instId: string;
  side: Side;
  /**
   * Limits only: `post_only` is cancelled by the exchange rather than take liquidity; `fok`
   * (fill-or-kill) fills whole at its price or better at once, or is cancelled with nothing filled.
   * `fok` is sent only to an exchange with `fillOrKillEntries`, and there every order that can open a
   * position is one.
   */
  type: 'limit' | 'post_only' | 'fok';
  price: string;
  /** Contracts. */
  size: string;
  reduceOnly: boolean;
  /** 32 hex characters, the same every time one step is tried. */
  clientOrderId: string;
  /** The stop-loss attached to the order: required unless `reduceOnly`. Runs at the market when it triggers, for whatever the order filled. */
  stop?: string;
}

export interface Exchange {
  /** The exchange's name in the config's `exchange`: `blofin`. */
  readonly exchange: string;
  readonly venue: Venue;
  /** The key was refused: nothing more is sent with it until restart. */
  readonly keyRejected: boolean;
  /** Requests sent so far (the conformance check counts them). */
  readonly requests: number;
  /**
   * The exchange protects an order with its attached stop-loss only once the whole order has filled
   * (MEXC): a part filled would be a position with no stop. On such an exchange every order that can
   * open a position is fill-or-kill (`NewOrder.type` `fok`), which fills whole at once or not at all
   * and never rests: the guard refuses any other, and the service enters by sending one when the book
   * is at the price (`working.ts`). Absent: false.
   */
  readonly fillOrKillEntries?: boolean;

  // Public data: no key needed.
  instruments(): Promise<InstrumentInfo[]>;
  ticker(instId: string): Promise<Ticker>;

  // The sub-account.
  keyInfo(): Promise<KeyInfo>;
  balance(): Promise<Balance>;
  modes(): Promise<Modes>;
  /** One-way positions and isolated margin. The exchange refuses while positions or orders are open. */
  setModes(): Promise<void>;
  /** Leverage for new positions on the instrument, isolated. */
  setLeverage(instId: string, leverage: number): Promise<void>;
  positions(instId?: string): Promise<PositionInfo[]>;
  openOrders(instId?: string): Promise<OrderInfo[]>;
  /** An order by our id, open or done; null when the exchange never got it. */
  findOrder(instId: string, clientOrderId: string): Promise<OrderInfo | null>;
  stops(instId?: string): Promise<StopInfo[]>;
  /** Fills from `since` (ms) on, newest first, at most 100. */
  fills(since?: number): Promise<FillInfo[]>;

  // Orders.
  placeOrder(order: NewOrder): Promise<{ orderId: string }>;
  /** A stop-loss on the whole position, run at the market when the last price reaches `trigger`. */
  placeStop(args: { instId: string; side: Side; trigger: string; clientOrderId: string }): Promise<{ stopId: string | null }>;
  /** Moves the stop-loss attached to a resting entry. Never removes it. */
  moveEntryStop(args: { instId: string; orderId: string; stop: string; requestId: string }): Promise<void>;
  /** `gone`: it was already filled, cancelled or never existed. */
  cancelOrder(instId: string, orderId: string): Promise<'cancelled' | 'gone'>;
  cancelStop(instId: string, stopId: string): Promise<'cancelled' | 'gone'>;
}

export interface ConnectOptions {
  /** Stands in for the network: the tests, the dry mode and the conformance tests hand in a fake exchange. */
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** No request spacing: the tests. */
  unlimited?: boolean;
}

/** One exchange, as `registry.ts` lists it. */
export interface ExchangeFactory {
  /** Its name in the config's `exchange`: lower case. */
  name: string;
  /** How people write it: `BloFin`. */
  label: string;
  /** It has a demo (testnet) environment for `"mode": "demo"`. */
  hasDemo: boolean;
  /**
   * The client has traded beside the engine: BloFin's alone (the owner's copy, since 2026-12-10). The
   * service runs any other exchange's client only once it has passed the exchange suite on that
   * exchange, on this machine (`proofs.ts`). Never set it for a client the owner hasn't run that way.
   */
  trusted?: boolean;
  /** Requests a minute the exchange allows from one IP address, across every sub-account on it. */
  ipRequestsPerMinute: number;
  /**
   * One sub-account's key in .env: `<envPrefix>_<MODE>_<TRADER>_API_<part>` for each part, MODE
   * LIVE or DEMO, TRADER upper-cased with other characters as `_` (`BLOFIN_LIVE_RAIZEL_API_KEY`).
   */
  envPrefix: string;
  keyParts: readonly string[];
  /**
   * Two clients on one sub-account's key (by part name), sharing what the exchange counts per
   * account: `client` for the snapshots' orders, `quiet` for the reconciler, whose requests wait.
   * Keys null: public data only.
   */
  connect(venue: Venue, keys: Record<string, string> | null, options?: ConnectOptions): { client: Exchange; quiet: Exchange };
}
