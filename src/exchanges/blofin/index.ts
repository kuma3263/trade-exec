/** BloFin, as the registry lists it: one sub-account's key is BLOFIN_<MODE>_<TRADER>_API_KEY, _SECRET and _PASSPHRASE. */

import { RateGate } from '../../exchange/gate';
import type { ExchangeFactory } from '../../exchange/types';
import { BlofinClient, tradeGate } from './client';

export const blofin: ExchangeFactory = {
  name: 'blofin',
  label: 'BloFin',
  hasDemo: true,
  // The owner's copy has traded it on BloFin's demo beside the engine since 2026-12-10.
  trusted: true,
  ipRequestsPerMinute: 500,
  envPrefix: 'BLOFIN',
  keyParts: ['KEY', 'SECRET', 'PASSPHRASE'],
  connect(venue, keys, options = {}) {
    const k = keys ? { key: keys.KEY, secret: keys.SECRET, passphrase: keys.PASSPHRASE } : null;
    // One trading gate per sub-account: BloFin counts its trading requests across both clients.
    const trades = options.unlimited ? new RateGate(0) : tradeGate();
    const gate = options.unlimited ? new RateGate(0) : undefined;
    const base = { fetcher: options.fetcher, now: options.now, sleep: options.sleep, gate, tradeGate: trades };
    return { client: new BlofinClient(venue, k, base), quiet: new BlofinClient(venue, k, { ...base, low: true }) };
  },
};
