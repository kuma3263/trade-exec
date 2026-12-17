/**
 * Bitget (Classic account): one sub-account's key is BITGET_<MODE>_<TRADER>_API_KEY, _SECRET and _PASSPHRASE.
 *
 * NOT in the registry (`EXCHANGES`), like the template: Bitget's help pages say a limit order's preset
 * stop-loss starts only once the order has filled completely, so a partly filled entry would hold
 * a position with no stop, against the rule that every opening order carries its stop for whatever
 * part of it fills (AGENTS.md). The conformance check fills whole orders only and can't show it. It
 * is listed only once a test on Bitget's demo with a partly filled entry shows the filled part
 * protected at once, and with the owner's yes.
 */

import { RateGate } from '../../exchange/gate';
import type { ExchangeFactory } from '../../exchange/types';
import { accountGates, BitgetClient, OrderIds, unlimitedGates } from './client';

export const bitget: ExchangeFactory = {
  name: 'bitget',
  label: 'Bitget',
  hasDemo: true,
  ipRequestsPerMinute: 8_000,
  envPrefix: 'BITGET',
  keyParts: ['KEY', 'SECRET', 'PASSPHRASE'],
  connect(venue, keys, options = {}) {
    const k = keys ? { key: keys.KEY, secret: keys.SECRET, passphrase: keys.PASSPHRASE } : null;
    // One set of gates per sub-account: Bitget counts by UID across both clients. And one record of
    // which order is which client id, since Bitget's fills don't carry it.
    const gates = options.unlimited ? unlimitedGates() : accountGates();
    const ipGate = options.unlimited ? new RateGate(0) : undefined;
    const publicGate = options.unlimited ? new RateGate(0) : undefined;
    const base = { fetcher: options.fetcher, now: options.now, sleep: options.sleep, ipGate, publicGate, gates, orderIds: new OrderIds() };
    return { client: new BitgetClient(venue, k, base), quiet: new BitgetClient(venue, k, { ...base, low: true }) };
  },
};
