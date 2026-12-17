/**
 * KuCoin, its Unified Trading Account (UTA) futures: one sub-account's key is
 * KUCOIN_LIVE_<TRADER>_API_KEY, _SECRET and _PASSPHRASE (a version-3 key, Read and Unified
 * permissions only, bound to the machine's IP). KuCoin has no demo for the UTA API, and the UTA API
 * is open to VIP1 users and above only.
 *
 * Not registered in `src/exchange/registry.ts` until it has passed the conformance check on KuCoin
 * itself (on live: real fees, the owner's yes).
 */

import { RateGate } from '../../exchange/gate';
import type { ExchangeFactory } from '../../exchange/types';
import { KucoinClient, manageGate, NO_DEMO, OidCache, tradeGate } from './client';

export const kucoin: ExchangeFactory = {
  name: 'kucoin',
  label: 'KuCoin',
  hasDemo: false,
  /**
   * KuCoin's public pool: 2000 weight per 30 s per IP. Its private calls count per sub-account (per
   * UID) instead, 2000 weight per 30 s each, so traders on one IP share only the public calls (a
   * ticker weighs 15).
   */
  ipRequestsPerMinute: 4000,
  envPrefix: 'KUCOIN',
  keyParts: ['KEY', 'SECRET', 'PASSPHRASE'],
  connect(venue, keys, options = {}) {
    if (venue !== 'live') throw new Error(NO_DEMO);
    const k = keys ? { key: keys.KEY, secret: keys.SECRET, passphrase: keys.PASSPHRASE } : null;
    // One Management gate and one trading gate per sub-account: KuCoin counts both per UID, across both clients.
    const free = () => new RateGate(0);
    const shared = {
      fetcher: options.fetcher, now: options.now, sleep: options.sleep, oids: new OidCache(),
      ipGate: options.unlimited ? free() : undefined,
      manageGate: options.unlimited ? free() : manageGate(),
      tradeGate: options.unlimited ? free() : tradeGate(),
    };
    return { client: new KucoinClient(venue, k, shared), quiet: new KucoinClient(venue, k, { ...shared, low: true }) };
  },
};
