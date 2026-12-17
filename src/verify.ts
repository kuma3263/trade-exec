/**
 * `pnpm verify`: the key test. `pnpm check` only reads each trader's key and sub-account; this has
 * the exchange take an order from it, as the service would, and takes the order back before anything
 * can fill: a post-only buy of the smallest size 20% under the price with its stop-loss attached, the
 * stop moved, the same client id refused, then cancelled (`runConformance` with `fills: false`).
 *
 * It proves what reading can't: that the exchange takes this sub-account's orders (the key's Trade
 * permission, an account allowed to trade futures from here, margin for the order), with an entry's
 * stop-loss attached and movable. No fee is paid and nothing is held after it.
 *
 * It also times a price read from this machine, which shows how far the machine is from the
 * exchange (README, "Which AWS region").
 *
 * Never beside the running service, which cancels any entry it didn't place: the command takes the
 * state file's lock (`store.ts`) for as long as it runs.
 */

import { runConformance, type StepResult } from './exchange/conformance';
import type { Exchange } from './exchange/types';

/** The instruments the test may use, in order: the first one the sub-account holds nothing on. */
export const VERIFY_INSTRUMENTS = ['BTC-USDT', 'ETH-USDT', 'SOL-USDT', 'XRP-USDT', 'DOGE-USDT'];

/** The first of `candidates` with no position, order or stop on this sub-account, or null. */
export async function flatInstrument(client: Exchange, candidates: string[] = VERIFY_INSTRUMENTS): Promise<string | null> {
  const [positions, orders, stops] = await Promise.all([client.positions(), client.openOrders(), client.stops()]);
  const busy = new Set([...positions, ...orders, ...stops].map(row => row.instId));
  return candidates.find(instId => !busy.has(instId)) ?? null;
}

/** The fastest of `tries` price reads from this machine, in whole ms: about one round trip to the exchange. */
export async function priceReadMs(client: Exchange, instId: string, tries = 5, now: () => number = () => performance.now()): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < tries; attempt++) {
    const started = now();
    await client.ticker(instId);
    best = Math.min(best, now() - started);
  }
  return Math.round(best);
}

export interface Verified {
  /** The instrument the test used, or null when every candidate was busy. */
  instId: string | null;
  results: StepResult[];
  ok: boolean;
}

export interface VerifyOptions {
  /** The instrument to use; by default the first of `VERIFY_INSTRUMENTS` this sub-account holds nothing on. */
  instId?: string;
  settleMs?: number;
  wait?: (ms: number) => Promise<void>;
  report?: (result: StepResult) => void;
}

/** The key test on one sub-account. */
export async function verifyAccount(client: Exchange, options: VerifyOptions = {}): Promise<Verified> {
  const instId = options.instId ?? (await flatInstrument(client));
  if (!instId) {
    const result: StepResult = { step: 'an instrument with nothing on it', ok: false, detail: `this sub-account holds something on each of ${VERIFY_INSTRUMENTS.join(', ')}: name another with --instrument` };
    options.report?.(result);
    return { instId: null, results: [result], ok: false };
  }
  const results = await runConformance(client, { instId, fills: false, settleMs: options.settleMs, wait: options.wait, report: options.report });
  return { instId, results, ok: results.every(result => result.ok) };
}
