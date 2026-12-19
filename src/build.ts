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
