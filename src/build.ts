/** The sub-accounts a copy runs, one per trader in the config, each with its strategy and its two clients. */

import { newAccount, type Account } from './account';
import { d } from './decimal';
import type { Settings } from './config';
import { ConfigError } from './env';
import { Instruments } from './exchange/instruments';
import { connectAccount, exchangeNamed, keysFor } from './exchange/registry';
import type { Exchange, ExchangeFactory } from './exchange/types';
import { blofin } from './exchanges/blofin';
import { FakeBlofin } from './exchanges/blofin/fake';
import { mexc } from './exchanges/mexc';
import { FakeMexc } from './exchanges/mexc/fake';
import { log } from './log';
import { toErrorMessage } from './util';

/** The simulated sub-accounts' stand-in key: it never leaves the process. */
export const DRY_KEYS = { KEY: 'dry', SECRET: 'dry', PASSPHRASE: 'dry' };

/** A simulated sub-account: BloFin's simulator, or MEXC's for a copy on MEXC (its entries are fill-or-kill). */
export type DryFake = FakeBlofin | FakeMexc;

export interface Built {
  factory: ExchangeFactory;
  accounts: Map<string, Account>;
  /** Dry mode: each trader's simulated sub-account, and the chosen exchange's public data that prices them. */
  fakes: Map<string, DryFake>;
  prices: Exchange | null;
}

/**
 * One account per trader in the config, copying his strategy. Demo and live: each needs his sub-account's key in .env,
 * or nothing starts (every missing variable is named). Dry: a simulated sub-account each, in this
 * process, priced from the chosen exchange's public instruments and prices.
 */
export async function buildAccounts(settings: Settings, env: NodeJS.ProcessEnv = process.env): Promise<Built> {
  const factory = exchangeNamed(settings.exchange);
  const accounts = new Map<string, Account>();
  const fakes = new Map<string, DryFake>();
  if (settings.mode === 'dry') {
    const prices = connectAccount(factory, 'live', null).quiet;
    const specs = await prices.instruments();
    let instruments: Instruments | null = null;
    for (const { name: trader, strategy, riskPercent } of settings.traders) {
      if (factory.name === mexc.name) {
        // MEXC's simulator, so dry mode shows its fill-or-kill entries; one-way, as `pnpm setup-accounts` leaves it.
        const fake = new FakeMexc({ key: DRY_KEYS.KEY, secret: DRY_KEYS.SECRET });
        fake.sim.specs.clear();
        for (const row of specs) if (row.live) fake.sim.list(row.instId, row);
        fake.sim.wallet = d(settings.dryEquity);
        fake.positionMode = 2;
        fake.sim.oneWay = true;
        fake.quote = async instId => (await prices.ticker(instId)).last;
        fakes.set(trader, fake);
        const { client, quiet } = connectAccount(mexc, 'live', DRY_KEYS, { fetcher: fake.fetch, unlimited: true });
        instruments ??= new Instruments(() => client.instruments());
        accounts.set(trader, newAccount(trader, strategy, client, quiet, instruments, riskPercent));
        continue;
      }
      const fake = new FakeBlofin();
      fake.specs.clear();
      for (const row of specs) if (row.live) fake.list(row.instId, row.contractValue, row.lotSize, row.minSize, row.tickSize, row.maxLeverage);
      fake.wallet = d(settings.dryEquity);
      fake.quote = async instId => (await prices.ticker(instId)).last;
      fakes.set(trader, fake);
      // The simulator speaks BloFin's API whatever the exchange: nothing it is sent leaves the process.
      const { client, quiet } = connectAccount(blofin, 'demo', DRY_KEYS, { fetcher: fake.fetch, unlimited: true });
      instruments ??= new Instruments(() => client.instruments());
      accounts.set(trader, newAccount(trader, strategy, client, quiet, instruments, riskPercent));
    }
    return { factory, accounts, fakes, prices };
  }
  const missing: string[] = [];
  const keys = new Map<string, Record<string, string>>();
  for (const { name: trader } of settings.traders) {
    const found = keysFor(factory, settings.mode, trader, env);
    if ('missing' in found) missing.push(`${trader}: ${found.missing.join(', ')}`);
    else keys.set(trader, found.keys);
  }
  if (missing.length) {
    throw new ConfigError(`not started: every trader in the config needs his own sub-account's key in .env (README, "Keys and secrets"). Not set:\n  - ${missing.join('\n  - ')}`);
  }
  let instruments: Instruments | null = null;
  for (const { name: trader, strategy, riskPercent } of settings.traders) {
    const { client, quiet } = connectAccount(factory, settings.mode, keys.get(trader)!);
    instruments ??= new Instruments(() => client.instruments());
    accounts.set(trader, newAccount(trader, strategy, client, quiet, instruments, riskPercent));
  }
  return { factory, accounts, fakes, prices: null };
}

/**
 * Dry mode, before each pass: every simulated coin in play (held, or with an order resting on it) moves to the
 * exchange's public price, which fills resting limits and runs stops. A BloFin simulator forgets the price of every
 * other coin, so the next read of it loads the exchange's price afresh (`FakeBlofin.quote`).
 *
 * Until 2026-12-21 it kept that price until the copy restarted: once a trade closed, the coin's price stopped moving.
 * The `ian` copy's BTC stayed at 46,331 for nine hours after its short closed, so ryukxbt's next short (stop
 * 46,198.5, BTC then at 45,820) was refused as "already past the stop" while every other copy took it.
 * MEXC's simulator moves every coin it has priced: its fill-or-kill entries wait in the copy, not on its book.
 */
export async function refreshDryPrices(fakes: Map<string, DryFake>, prices: Pick<Exchange, 'ticker'>): Promise<void> {
  const instIds = new Set<string>();
  for (const fake of fakes.values()) {
    for (const instId of fake.held.keys()) instIds.add(instId);
    // Nothing rests on MEXC (its entries are fill-or-kill): every coin the copy has priced may be waiting for its price.
    if (fake instanceof FakeMexc) for (const instId of fake.sim.prices.keys()) instIds.add(instId);
    else for (const order of fake.orders) if (order.state === 'live' || order.state === 'partially_filled') instIds.add(order.instId);
  }
  // A coin moved below is moved in every simulator that lists it, so only a coin in play in none of them is forgotten.
  for (const fake of fakes.values()) {
    if (fake instanceof FakeBlofin) for (const instId of [...fake.prices.keys()]) if (!instIds.has(instId)) fake.prices.delete(instId);
  }
  for (const instId of instIds) {
    try {
      const { last } = await prices.ticker(instId);
      for (const fake of fakes.values()) if (fake.specs.has(instId)) fake.setPrice(instId, last);
    } catch (error) {
      log.warn('no public price', { instId, error: toErrorMessage(error) });
    }
  }
}
