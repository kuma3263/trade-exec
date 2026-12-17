/**
 * TEMPLATE: copy this folder to `src/exchanges/<name>/` to add an exchange. Read "Adding an
 * exchange" in AGENTS.md first, and the promises at the top of `src/exchange/types.ts`; the BloFin
 * client (`src/exchanges/blofin/client.ts`) is a complete example of every method.
 *
 * Fill in each method from the exchange's own API documentation, keeping these:
 * - Two fixed addresses (`URLS`), live and demo. No setting changes them.
 * - `ALLOWED`: every endpoint the client may call, and nothing that moves money (transfer,
 *   withdrawal), closes at the market, or places a batch or algo order.
 * - Before signing `placeOrder`'s body, check it again on the exact body (`assertBody` below):
 *   a limit or post-only with a price, and a stop-loss attached unless reduce-only.
 * - Map the exchange's errors onto `src/exchange/errors.ts`; `cancelOrder` and `cancelStop`
 *   answer 'gone' for something already filled, cancelled or unknown.
 * - Keep under the exchange's request limits (`src/exchange/gate.ts`).
 * - Never log, store or put in an error the key, the secret, a signature or a whole answer.
 *
 * Then prove it: `pnpm test` (add it to `src/__tests__/exchange.test.ts` with a fake of the
 * exchange's API), and `pnpm conformance -- --trader <name> --yes` on the exchange's demo.
 */

import { RateGate } from '../../exchange/gate';
import { assertProtected, assertStopKept, UnprotectedOrderError } from '../../exchange/guard';
import type { Balance, Exchange, FillInfo, InstrumentInfo, KeyInfo, Modes, NewOrder, OrderInfo, PositionInfo, Side, StopInfo, Ticker, Venue } from '../../exchange/types';

export const URLS = {
  live: 'https://api.example-exchange.com',
  demo: 'https://testnet.example-exchange.com',
} as const;

/** Every call this client may make, as "METHOD path". */
export const ALLOWED = new Set<string>([
  // 'GET /v1/instruments', 'POST /v1/order', ...
]);

const NAME = 'template';

export interface TemplateKeys {
  key: string;
  secret: string;
}

/** The two rules on the exact body about to be sent: a limit with a price, and a stop-loss unless reduce-only. */
export function assertBody(body: Record<string, unknown>): void {
  void body;
  throw new UnprotectedOrderError('the template checks nothing yet: write assertBody for this exchange\'s order body');
}

const todo = <T>(what: string): Promise<T> => Promise.reject(new Error(`${NAME}: ${what} is not written yet (src/exchanges/template/client.ts)`));

export class TemplateClient implements Exchange {
  readonly exchange = NAME;
  requests = 0;
  keyRejected = false;
  readonly baseUrl: string;

  constructor(
    readonly venue: Venue,
    private readonly keys: TemplateKeys | null,
    private readonly gate: RateGate
  ) {
    this.baseUrl = URLS[venue];
    void this.keys;
    void this.gate;
  }

  /** Signs and sends one request: refuses anything not on ALLOWED, checks an order's body, keeps under the limits, maps errors. */
  private async request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: Record<string, unknown>): Promise<unknown> {
    if (!ALLOWED.has(`${method} ${path}`)) throw new Error(`this client may not call ${method} ${path}`);
    if (body && /order/.test(path)) assertBody(body);
    return todo('request');
  }

  instruments(): Promise<InstrumentInfo[]> {
    return todo('instruments: every USDT-margined linear perpetual, named COIN-USDT, sizes in contracts');
  }

  ticker(instId: string): Promise<Ticker> {
    return todo(`ticker ${instId}`);
  }

  keyInfo(): Promise<KeyInfo> {
    return todo('keyInfo: can it trade, which account, a sub-account or the main one, bound to how many IP addresses, when it expires');
  }

  balance(): Promise<Balance> {
    return todo('balance: the futures account\'s USDT equity and what is available');
  }

  modes(): Promise<Modes> {
    return todo('modes: one-way positions and isolated margin');
  }

  setModes(): Promise<void> {
    return todo('setModes');
  }

  setLeverage(instId: string, leverage: number): Promise<void> {
    return todo(`setLeverage ${instId} ${leverage}`);
  }

  positions(instId?: string): Promise<PositionInfo[]> {
    return todo(`positions ${instId ?? ''}: signed contracts, flat ones left out`);
  }

  openOrders(instId?: string): Promise<OrderInfo[]> {
    return todo(`openOrders ${instId ?? ''}: with each entry's attached stop-loss`);
  }

  findOrder(instId: string, clientOrderId: string): Promise<OrderInfo | null> {
    return todo(`findOrder ${instId} ${clientOrderId}: open or done, by our id`);
  }

  stops(instId?: string): Promise<StopInfo[]> {
    return todo(`stops ${instId ?? ''}: the stop-losses resting on positions, including the one an entry left when it filled`);
  }

  fills(since?: number): Promise<FillInfo[]> {
    return todo(`fills ${since ?? ''}`);
  }

  async placeOrder(order: NewOrder): Promise<{ orderId: string }> {
    assertProtected({ side: order.side, type: order.type, reduceOnly: order.reduceOnly, price: order.price, stop: order.stop });
    await this.request('POST', '/v1/order', { /* the exchange's body, with the stop-loss attached as a market stop */ });
    return todo('placeOrder');
  }

  async placeStop(args: { instId: string; side: Side; trigger: string; clientOrderId: string }): Promise<{ stopId: string | null }> {
    assertStopKept(args.trigger);
    return todo('placeStop: a stop-loss for the whole position, run at the market');
  }

  async moveEntryStop(args: { instId: string; orderId: string; stop: string; requestId: string }): Promise<void> {
    assertStopKept(args.stop);
    return todo('moveEntryStop: amend the resting entry\'s attached stop-loss');
  }

  cancelOrder(instId: string, orderId: string): Promise<'cancelled' | 'gone'> {
    return todo(`cancelOrder ${instId} ${orderId}`);
  }

  cancelStop(instId: string, stopId: string): Promise<'cancelled' | 'gone'> {
    return todo(`cancelStop ${instId} ${stopId}`);
  }
}
