/**
 * The exchanges a copy can trade on (the config's `exchange`), and the only way the service gets a client:
 * `connectAccount` wraps both of a sub-account's clients in the guard (`guard.ts`), so no order of
 * any exchange reaches its client without the two rules checked.
 *
 * Adding an exchange: its client and factory under `src/exchanges/<name>/` (copy
 * `src/exchanges/template/`), one line here, and the conformance check passed on its demo
 * (AGENTS.md, "Adding an exchange").
 */

import { blofin } from '../exchanges/blofin';
import { bybit } from '../exchanges/bybit';
import { mexc } from '../exchanges/mexc';
import { guarded } from './guard';
import type { ConnectOptions, Exchange, ExchangeFactory, Venue } from './types';

export const EXCHANGES: Record<string, ExchangeFactory> = {
  blofin,
  bybit,
  mexc,
};

export function exchangeNamed(name: string): ExchangeFactory {
  const factory = EXCHANGES[name];
  if (!factory) throw new Error(`exchange: no exchange "${name}" (there is ${Object.keys(EXCHANGES).join(', ')})`);
  return factory;
}

/** One sub-account's two clients, each behind the guard. */
export function connectAccount(factory: ExchangeFactory, venue: Venue, keys: Record<string, string> | null, options?: ConnectOptions): { client: Exchange; quiet: Exchange } {
  const { client, quiet } = factory.connect(venue, keys, options);
  return { client: guarded(client), quiet: guarded(quiet) };
}

/** The .env names of one sub-account's key: `BLOFIN_LIVE_TRADER_PHANTOM_API_KEY`. */
export const keyVarNames = (factory: ExchangeFactory, mode: Venue, trader: string): string[] =>
  factory.keyParts.map(part => `${factory.envPrefix}_${mode.toUpperCase()}_${trader.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_${part}`);

/** A sub-account's key by part, or the names of what is missing (never a value). */
export function keysFor(factory: ExchangeFactory, mode: Venue, trader: string, env: NodeJS.ProcessEnv = process.env): { keys: Record<string, string> } | { missing: string[] } {
  const names = keyVarNames(factory, mode, trader);
  const missing = names.filter(name => !env[name]?.trim());
  if (missing.length) return { missing };
  return { keys: Object.fromEntries(factory.keyParts.map((part, i) => [part, env[names[i]]!.trim()])) };
}
