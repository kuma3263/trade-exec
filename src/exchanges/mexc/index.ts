/**
 * MEXC, its USDT-margined perpetual futures: one sub-account's key is MEXC_LIVE_<TRADER>_API_KEY and
 * _API_SECRET (Read and Trade for futures only, bound to the machine's IP). MEXC has no demo for its
 * futures API, so `"mode": "demo"` is refused; the exchange suite runs on live (real fees).
 *
 * MEXC protects an order with its attached stop-loss only once the whole order has filled, so its
 * entries are fill-or-kill (`fillOrKillEntries`, `client.ts`). Registered in `src/exchange/registry.ts`,
 * but, like every client but BloFin's, it runs for a copy only once it has passed the exchange suite
 * on MEXC on that machine (`proofs.ts`). MEXC's terms exclude several countries, Canada and the
 * United States among them, and its futures API is open only to accounts that passed its KYC.
 */

import { RateGate } from '../../exchange/gate';
import type { ExchangeFactory } from '../../exchange/types';
import { accountGates, MexcClient, MexcShared, NO_DEMO, unlimitedGates } from './client';

export const mexc: ExchangeFactory = {
  name: 'mexc',
  label: 'MEXC',
  hasDemo: false,
  /**
   * MEXC counts its limits per endpoint, per account for private calls and per IP for public data (10
   * per 2 s each). About 6 requests per sub-account per pass, mostly per account, stay far under it.
   */
  ipRequestsPerMinute: 1_200,
  envPrefix: 'MEXC',
  keyParts: ['KEY', 'SECRET'],
  connect(venue, keys, options = {}) {
    if (venue !== 'live') throw new Error(NO_DEMO);
    const k = keys ? { key: keys.KEY, secret: keys.SECRET } : null;
    // One set of gates per sub-account, shared by its two clients: MEXC counts per account.
    const shared = {
      fetcher: options.fetcher, now: options.now, sleep: options.sleep, shared: new MexcShared(),
      gates: options.unlimited ? unlimitedGates() : accountGates(),
      publicGate: options.unlimited ? new RateGate(0) : undefined,
    };
    return { client: new MexcClient(venue, k, shared), quiet: new MexcClient(venue, k, { ...shared, low: true }) };
  },
};
