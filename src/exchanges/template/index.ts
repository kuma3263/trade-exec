/**
 * TEMPLATE: the factory `src/exchange/registry.ts` lists, once the client is written and has passed
 * the conformance check. Its keys in .env: TEMPLATE_<MODE>_<TRADER>_API_KEY and _API_SECRET (add a
 * part to `keyParts` if the exchange has a passphrase).
 */

import { RateGate } from '../../exchange/gate';
import type { ExchangeFactory } from '../../exchange/types';
import { TemplateClient } from './client';

export const template: ExchangeFactory = {
  name: 'template',
  label: 'Template',
  hasDemo: true,
  /** The exchange's limit per IP address, from its documentation. */
  ipRequestsPerMinute: 600,
  envPrefix: 'TEMPLATE',
  keyParts: ['KEY', 'SECRET'],
  connect(venue, keys, options = {}) {
    const k = keys ? { key: keys.KEY, secret: keys.SECRET } : null;
    // One gate per sub-account, shared by its two clients, set to the exchange's per-account limit.
    const gate = options.unlimited ? new RateGate(0) : new RateGate(200, 5);
    return { client: new TemplateClient(venue, k, gate), quiet: new TemplateClient(venue, k, gate) };
  },
};
