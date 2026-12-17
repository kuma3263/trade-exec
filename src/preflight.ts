/**
 * The check before the copy starts (`pnpm start`, and alone as `pnpm check`): every trader this copy
 * follows (the config's `traders`) has his own sub-account, its key in .env, and the key works. The copy does
 * not start while any of these is wrong, and names every problem at once:
 *
 * - a trader with no key (each missing variable is named, never a value);
 * - a key the exchange refuses (wrong, expired, or not bound to this machine's IP);
 * - a read-only key (it can't trade);
 * - on live, the main account's key (each trader trades a sub-account of his own). On demo it is
 *   only warned (the owner's choice, 2026-12-10: BloFin's demo may have no sub-accounts), and still
 *   one trader per account, as two traders on one sub-account are refused;
 * - two traders on one sub-account;
 * - live: a key bound to no IP (anyone who copies it could trade with it from anywhere);
 * - an expired key;
 * - a sub-account not in one-way position mode with isolated margin (`pnpm setup-accounts`).
 *
 * Only warned: the exchange not saying whether a key is a sub-account's, a key that expires within
 * 7 days, a demo key bound to no IP, and a sub-account with nothing in it yet.
 *
 * A request that fails for a reason that passes (the network, the exchange busy) is tried again 3
 * times, then the check fails without saying the settings are wrong, so systemd tries again later.
 */

import type { Account } from './account';
import { d } from './decimal';
import { ConfigError } from './env';
import { Busy, KeyRejected, Uncertain } from './exchange/errors';
import type { ExchangeFactory, KeyInfo } from './exchange/types';
import { sleep, toErrorMessage } from './util';

const WEEK_MS = 7 * 86_400_000;

export interface Finding {
  trader: string | null;
  level: 'error' | 'warn';
  text: string;
}

/** Only the end of an account id, in messages and logs. */
export const maskId = (id: string): string => (id.length > 4 ? `…${id.slice(-4)}` : '…');

/** A transient failure: tried again a few times. */
const passing = (error: unknown): boolean => error instanceof Busy || error instanceof Uncertain || (error instanceof Error && /fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|network|timeout/i.test(error.message));

async function retried<T>(what: () => Promise<T>, wait: (ms: number) => Promise<void>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await what();
    } catch (error) {
      if (!passing(error) || attempt >= 4) throw error;
      await wait(2_000 * 2 ** (attempt - 1));
    }
  }
}

export interface PreflightResult {
  findings: Finding[];
  /** Equity per trader, for the start-up line. */
  equity: Map<string, string>;
  /** Each trader's account id as the exchange gave it, masked (`maskId`), or null when it gave none: set for every key it accepted. */
  accountIds: Map<string, string | null>;
  /** The exchange could not be reached (after retries): not a setting's fault. */
  unreachable: string | null;
}

/** Checks every sub-account and returns what it found; `refuseUnlessReady` decides. */
export async function preflight(
  accounts: Map<string, Account>,
  factory: ExchangeFactory,
  mode: 'demo' | 'live',
  options: { now?: () => number; wait?: (ms: number) => Promise<void> } = {}
): Promise<PreflightResult> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? sleep;
  const findings: Finding[] = [];
  const say = (trader: string | null, level: Finding['level'], text: string) => findings.push({ trader, level, text });
  const owners = new Map<string, string[]>();
  /** Account ids that are a main account's (allowed on demo only). */
  const mains = new Set<string>();
  const equity = new Map<string, string>();
  const accountIds = new Map<string, string | null>();
  let unreachable: string | null = null;

  for (const account of accounts.values()) {
    const trader = account.trader;
    let key: KeyInfo;
    try {
      key = await retried(() => account.client.keyInfo(), wait);
    } catch (error) {
      // The exchange's own words name the address it saw when that was the reason (BloFin's 152406).
      if (error instanceof KeyRejected) say(trader, 'error', `${factory.label} refused ${trader}'s key (${error.code}${error.detail ? ` ${error.detail}` : ''}): a wrong key, secret or passphrase, an expired key, or a key not bound to the address this copy connects from ("sourceAddress" in config.json, or with none set, an address of its "ipFamily")`);
      else if (passing(error)) unreachable ??= `${factory.label} could not be reached for ${trader}: ${toErrorMessage(error)}`;
      else say(trader, 'error', `${trader}'s key could not be checked: ${toErrorMessage(error)}`);
      continue;
    }
    accountIds.set(trader, key.accountId ? maskId(key.accountId) : null);
    if (!key.canTrade) say(trader, 'error', `${trader}'s key is read-only: make one with Read and Trade (never Transfer or Withdraw)`);
    if (key.subAccount === false) {
      if (mode === 'live') say(trader, 'error', `${trader}'s key belongs to the main account: make the key while logged in to ${trader}'s own sub-account`);
      else say(trader, 'warn', `${trader}'s demo key belongs to the demo main account: taken on demo only, for this one trader (a live key must be his own sub-account's)`);
      if (key.accountId) mains.add(key.accountId);
    }
    if (key.subAccount === null) say(trader, 'warn', `${factory.label} does not say whether ${trader}'s key is a sub-account's: make sure it is`);
    if (key.accountId) owners.set(key.accountId, [...(owners.get(key.accountId) ?? []), trader]);
    if (key.ipCount === 0) {
      if (mode === 'live') say(trader, 'error', `${trader}'s key is bound to no IP address: anyone who copies it could trade with it from anywhere. Bind it to this machine's public IP`);
      else say(trader, 'warn', `${trader}'s demo key is bound to no IP address (a live key must be)`);
    }
    if (key.ipCount === null && mode === 'live') say(trader, 'warn', `${factory.label} does not say which IP addresses ${trader}'s key is bound to: make sure it is`);
    if (key.expiresAt !== null && key.expiresAt <= now()) say(trader, 'error', `${trader}'s key expired on ${new Date(key.expiresAt).toISOString().slice(0, 10)}: make a new one`);
    else if (key.expiresAt !== null && key.expiresAt - now() < WEEK_MS) say(trader, 'warn', `${trader}'s key expires on ${new Date(key.expiresAt).toISOString().slice(0, 10)}: make a new one before then`);

    try {
      const modes = await retried(() => account.client.modes(), wait);
      if (!modes.oneWay || !modes.isolated) say(trader, 'error', `${trader}'s sub-account is not one-way with isolated margin (${modes.detail}): run pnpm setup-accounts -- --yes while it holds nothing`);
      const balance = await retried(() => account.client.balance(), wait);
      equity.set(trader, balance.equity);
      if (d(balance.equity).lte(0)) say(trader, 'warn', `${trader}'s sub-account has no USDT in its futures account: nothing is entered until it is funded`);
    } catch (error) {
      if (passing(error)) unreachable ??= `${factory.label} could not be reached for ${trader}: ${toErrorMessage(error)}`;
      else say(trader, 'error', `${trader}'s sub-account could not be read: ${toErrorMessage(error)}`);
    }
  }
  for (const [id, traders] of owners) {
    if (traders.length > 1) {
      const what = mains.has(id) ? 'main account' : 'sub-account';
      say(null, 'error', `${traders.join(' and ')} use the same ${what} (${maskId(id)}): each trader needs ${mains.has(id) ? 'an account' : 'a sub-account'} of his own`);
    }
  }

  return { findings, equity, accountIds, unreachable };
}

/**
 * Throws ConfigError naming every problem (exit 78: a person must fix it), or a plain Error when
 * the exchange could not be reached (exit 1: systemd tries again later).
 */
export function refuseUnlessReady(result: PreflightResult): void {
  const errors = result.findings.filter(finding => finding.level === 'error');
  if (errors.length) throw new ConfigError(`not started: ${errors.length} problem${errors.length === 1 ? '' : 's'} with the sub-accounts:\n  - ${errors.map(finding => finding.text).join('\n  - ')}`);
  if (result.unreachable) throw new Error(`not started: ${result.unreachable}`);
}

/**
 * Traders in the config whom the engine did not follow in the last snapshot this copy took: a
 * warning only (a misspelt name, or a trader the engine dropped). The engine may follow him by now,
 * and the first snapshot after the start says for sure.
 */
export function notFollowedBefore(traders: string[], last: { traders: string[]; at: number } | null): Finding[] {
  if (!last) return [];
  const when = new Date(last.at).toISOString().slice(0, 16).replace('T', ' ');
  return traders.filter(trader => !last.traders.includes(trader)).map(trader => ({
    trader, level: 'warn' as const,
    text: `the engine did not follow ${trader} in the last snapshot this copy took (${when} UTC), which followed ${last.traders.join(', ') || 'no one'}: a trader's name is as the engine writes it, and nothing new of his comes while the engine doesn't follow him`,
  }));
}

/**
 * Requests a minute the copy needs at its pass, against the exchange's limit per IP: a warning when
 * too many traders share one IP at this pass.
 */
export function requestBudget(traders: number, reconcileMs: number, factory: ExchangeFactory): string | null {
  // A pass reads positions, orders, stops and fills per sub-account, and a snapshot's converge reads positions and orders again.
  const perMinute = Math.ceil(traders * 6 * (60_000 / reconcileMs));
  const limit = factory.ipRequestsPerMinute;
  if (perMinute <= limit * 0.6) return null;
  const seconds = Math.ceil((traders * 6 * 60) / (limit * 0.6));
  return `${traders} sub-accounts at a pass every ${reconcileMs / 1000} s need about ${perMinute} requests a minute, and ${factory.label} allows ${limit} a minute from one IP address: set "reconcileSeconds" in the config to at least ${seconds}, or split the traders over two copies`;
}
