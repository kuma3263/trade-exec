/** Bybit, as the registry lists it: one sub-account's key is BYBIT_<MODE>_<TRADER>_API_KEY and _SECRET. */

import { RateGate } from '../../exchange/gate';
import type { ExchangeFactory } from '../../exchange/types';
import { BybitClient, tradeGate } from './client';

export const bybit: ExchangeFactory = {
  name: 'bybit',
  label: 'Bybit',
  hasDemo: true,
  // 600 requests per 5 s from one IP.
  ipRequestsPerMinute: 7200,
  envPrefix: 'BYBIT',
  keyParts: ['KEY', 'SECRET'],
  connect(venue, keys, options = {}) {
    const k = keys ? { key: keys.KEY, secret: keys.SECRET } : null;
    // One trading gate per sub-account: Bybit counts its order requests per account, across both clients.
    const trades = options.unlimited ? new RateGate(0) : tradeGate();
    const gate = options.unlimited ? new RateGate(0) : undefined;
    const ip = options.unlimited ? { coolUntil: 0 } : undefined;
    const base = { fetcher: options.fetcher, now: options.now, sleep: options.sleep, gate, tradeGate: trades, ip };
    return { client: new BybitClient(venue, k, base), quiet: new BybitClient(venue, k, { ...base, low: true }) };
  },
};
