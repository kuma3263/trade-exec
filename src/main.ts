/**
 * pnpm start [-- --live]          the service: checks every sub-account, then serves the API the engine
 *                                 pushes snapshots to, with a pass (converge, then reconcile) every
 *                                 `reconcileSeconds`
 * pnpm check                      the settings and every sub-account, as `start` checks them, then exits
 * pnpm status                     each sub-account: its key, its settings, equity, positions and stops
 * pnpm keys [-- --live|--demo] [--trader <a,b>]
 *                                 the .env lines each trader needs, and whether each is set, never a
 *                                 value (`keys.ts`): config.json's traders, or the ones named
 * pnpm setup-accounts [-- --yes]  one-way positions and isolated margin on each sub-account (flat only)
 * pnpm verify [-- --yes] [--trader <name>] [--instrument <id>]
 *                                 the key test: each sub-account places an order with its stop-loss far
 *                                 from the price, and cancels it (`verify.ts`); the service must be stopped
 * pnpm conformance -- --trader <name> [--instrument BTC-USDT] [--yes]
 *                                 the exchange suite: proves the exchange's client with one sub-account
 *                                 (`exchange/conformance.ts`), and records a pass (`proofs.ts`); the service
 *                                 must be stopped. Every exchange but BloFin needs a pass here first.
 * pnpm ready [-- --url https://…] everything the copy needs before its line goes to the engine's owner,
 *                                 checked while it runs, then the line (`ready.ts`)
 * pnpm config-from-env            writes config.json from the settings an older copy kept in .env
 *
 * Every command reads the settings from config.json in the repo, or the file after `--config <path>`
 * (`config.ts`), and the exchange keys from .env (`env.ts`).
 *
 * Exit codes: 0 done; 78 a setting or sub-account a person must fix (systemd does not restart it);
 * 1 anything else, such as the exchange not answering (systemd tries again).
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import type { ExecContext } from './account';
import { buildAccounts, DRY_KEYS, type DryFake } from './build';
import { existsSync, writeFileSync } from 'node:fs';
import { configFromEnv, DEFAULT_CONFIG, loadConfig, readConfig, riskText, traderNames, type Settings } from './config';
import { STRATEGIES } from './contract';
import { d } from './decimal';
import { ConfigError, EX_CONFIG, loadEnvFile, REPO_ROOT } from './env';
import { markSuiteFills, runConformance, suitePassed, type StepResult } from './exchange/conformance';
import { connectAccount, exchangeNamed, keysFor } from './exchange/registry';
import type { Exchange, Venue } from './exchange/types';
import { blofin } from './exchanges/blofin';
import { FakeBlofin } from './exchanges/blofin/fake';
import { FakeMexc } from './exchanges/mexc/fake';
import { keyLines, renderKeys } from './keys';
import { log } from './log';
import { awaitSource, familyLabel, onThisMachine, pinIpFamily, pinSource } from './net';
import { maskId, notFollowedBefore, preflight, refuseUnlessReady, requestBudget } from './preflight';
import { keyTestsFor, PROOFS_FILE, provenProblem, readProofs, recordKeyTests, recordSuite, refuseUnproven, type KeyTest } from './proofs';
import { type Check, engineChecks, keyChecks, localChecks, machineChecks, publicChecks, addressChecks, realProbe, render, type Section, settingsChecks } from './ready';
import { createApp } from './server';
import { COSTS } from './sizing';
import { ExecService } from './service';
import { Store } from './store';
import { sleep, toErrorMessage } from './util';
import { priceReadMs, verifyAccount } from './verify';

/** The value after a flag (`--config <path>`), or undefined. */
function flagValue(flags: string[], name: string): string | undefined {
  const at = flags.indexOf(name);
  if (at < 0) return undefined;
  const value = flags[at + 1];
  if (!value || value.startsWith('--')) throw new ConfigError(`${name} needs a value`);
  return value;
}

/**
 * The settings, from `--config <path>` or config.json in the repo, with every connection pinned to
 * their address family, and to their `sourceAddress` once it is on this machine (`net.ts`), before
 * any command reaches the exchange.
 */
async function settingsFrom(flags: string[]): Promise<Settings> {
  const settings = loadConfig(flagValue(flags, '--config') ?? DEFAULT_CONFIG);
  pinIpFamily(settings.ipFamily);
  if (settings.sourceAddress) {
    pinSource(settings.sourceAddress);
    await awaitSource(settings.sourceAddress, settings.ipFamily);
  }
  return settings;
}

/** "IPv6 from 2001:db8:…", or "IPv6" with no `sourceAddress`, for messages. */
const connectsFrom = (settings: Settings): string => `${familyLabel(settings.ipFamily)}${settings.sourceAddress ? ` from ${settings.sourceAddress}` : ''}`;

const strategyText = (strategy: keyof typeof STRATEGIES): string => `${strategy} (${STRATEGIES[strategy]})`;

async function serveCommand(flags: string[]): Promise<void> {
  const settings = await settingsFrom(flags);
  if (settings.mode === 'live' && !flags.includes('--live')) throw new ConfigError('the config\'s mode is live, which places real orders: start it with --live as well (pnpm start -- --live)');
  if (settings.mode !== 'live' && flags.includes('--live')) throw new ConfigError(`--live was given, but the config's mode is ${settings.mode}`);
  const later = refuseUnproven(exchangeNamed(settings.exchange), settings.mode);
  if (later) console.log(`warning: ${later}`);

  // One copy per state file (`store.ts`); dry mode without a stateFile keeps it in memory.
  const store = new Store(settings.stateFile);
  store.lock();
  if (!settings.stateFile) log.warn('dry mode: nothing is kept across a restart (set "stateFile" in the config to keep it)');
  let changed: { trader: string; before: string; after: string }[];
  try {
    ({ changed } = store.claim(settings.exchange, Object.fromEntries(settings.traders.map(trader => [trader.name, trader.strategy]))));
  } catch (error) {
    throw new ConfigError(toErrorMessage(error));
  }

  const built = await buildAccounts(settings);
  if (settings.mode !== 'dry') {
    const result = await preflight(built.accounts, built.factory, settings.mode);
    for (const finding of result.findings) log[finding.level](finding.text, { trader: finding.trader });
    refuseUnlessReady(result);
    for (const [trader, equity] of result.equity) {
      log.info('sub-account ready', { trader, equity, riskPercent: built.accounts.get(trader)?.riskPercent.toString() });
    }
  }
  const budget = requestBudget(settings.traders.length, settings.reconcileMs, built.factory);
  if (budget) log.warn(budget);
  for (const finding of notFollowedBefore(traderNames(settings), store.lastFollowed())) log.warn(finding.text, { trader: finding.trader });
  for (const { trader, before, after } of changed) {
    await store.event({
      trader, kind: 'SNAPSHOT', level: 'warn',
      text: `${trader}'s strategy changed from ${before} to ${after}: his sub-account now follows his ${after} book; a position that book no longer holds is closed, and one only it holds is entered only while it is new`,
    }, Date.now());
  }

  const ctx: ExecContext = {
    store, now: Date.now,
    limits: {
      maxEntryAgeMs: settings.maxEntryAgeMs, maxMarginShare: settings.maxMarginShare, closeJoinMs: settings.closeJoinMs,
      entryChaseMs: settings.entryChaseMs, entryChaseMax: settings.entryChaseMax, crossCap: settings.crossCap,
    },
    costs: COSTS,
  };
  const service = new ExecService(built.accounts, ctx, { mode: settings.mode, name: settings.name, exchange: settings.exchange, staleMs: settings.snapshotStaleMs });
  const app = createApp(service, settings.publicKey);
  if (!['127.0.0.1', '::1', 'localhost'].includes(settings.host)) log.warn('listening beyond this machine: every /v1 request is still signed, but put TLS in front of it', { host: settings.host });
  const server = serve({ fetch: app.fetch, hostname: settings.host, port: settings.port });
  server.on('error', error => {
    log.error('the API could not listen', { host: settings.host, port: settings.port, error });
    process.exit(1);
  });
  log.info('trade-exec started', {
    name: settings.name, mode: settings.mode, exchange: settings.exchange, host: settings.host, port: settings.port, config: settings.file,
    traders: settings.traders.map(trader => `${trader.name}: ${trader.strategy}`), reconcileSeconds: settings.reconcileMs / 1000, stateFile: settings.stateFile,
    connectsOver: connectsFrom(settings),
  });

  let stopping = false;
  const stop = () => {
    stopping = true;
    server.close();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  while (!stopping) {
    const started = Date.now();
    if (built.prices) await refreshDryPrices(built.fakes, built.prices);
    await service.passAll();
    await sleep(Math.max(0, settings.reconcileMs - (Date.now() - started)));
  }
  log.info('trade-exec stopped');
  store.unlock();
  process.exit();
}

/** Dry mode: each simulated instrument in play moves to the exchange's public price, which fills and stops orders. */
async function refreshDryPrices(fakes: Map<string, DryFake>, prices: Exchange): Promise<void> {
  const instIds = new Set<string>();
  for (const fake of fakes.values()) {
    for (const instId of fake.held.keys()) instIds.add(instId);
    // Nothing rests on MEXC (its entries are fill-or-kill): every coin the copy has priced may be waiting for its price.
    if (fake instanceof FakeMexc) for (const instId of fake.sim.prices.keys()) instIds.add(instId);
    else for (const order of fake.orders) if (order.state === 'live' || order.state === 'partially_filled') instIds.add(order.instId);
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

/** `pnpm check`: what `start` checks, in words, without starting. */
async function checkCommand(flags: string[]): Promise<void> {
  const settings = await settingsFrom(flags);
  const factory = exchangeNamed(settings.exchange);
  console.log(`${settings.file}: ${settings.mode} on ${factory.label}, as "${settings.name}", ${settings.traders.length} trader${settings.traders.length === 1 ? '' : 's'}:`);
  for (const trader of settings.traders) console.log(`  ${trader.name}: ${strategyText(trader.strategy)}${riskText(trader.riskPercent)}`);
  console.log(`connects over ${connectsFrom(settings)}: the address each key must be bound to${settings.sourceAddress ? '' : ' (whichever of them the machine picks)'}`);
  const budget = requestBudget(settings.traders.length, settings.reconcileMs, factory);
  if (budget) console.log(`warning: ${budget}`);
  // Read everything first: the keys can be checked before the exchange suite has passed.
  const unproven = settings.mode === 'dry' ? null : provenProblem(factory, settings.mode);
  const later = settings.mode === 'dry' ? refuseUnproven(factory, 'dry') : null;
  if (later) console.log(`warning: ${later}`);
  // Read only: the running copy may hold the state file's lock.
  const kept = settings.stateFile ? new Store(settings.stateFile) : null;
  for (const finding of notFollowedBefore(traderNames(settings), kept?.lastFollowed() ?? null)) console.log(`warning: ${finding.text}`);
  if (settings.mode === 'dry') {
    console.log('dry mode: no key is needed; each sub-account is simulated in the process. Ready to start.');
    console.log('("pnpm keys" names the .env lines each trader will need on demo.)');
    return;
  }
  // Named first, so it shows whatever the keys say (a missing key stops the reading below).
  if (unproven) console.log(`PROBLEM: ${unproven}`);
  const built = await buildAccounts(settings);
  const result = await preflight(built.accounts, factory, settings.mode);
  for (const finding of result.findings) console.log(`${finding.level === 'error' ? 'PROBLEM' : 'warning'}: ${finding.text}`);
  refuseUnlessReady(result);
  if (unproven) throw new ConfigError(unproven);
  for (const trader of settings.traders) console.log(`  ${trader.name} (${trader.strategy}${riskText(trader.riskPercent)}): ready, ${result.equity.get(trader.name) ?? '?'} USDT`);
  console.log('Ready to start.');
}

async function statusCommand(flags: string[]): Promise<void> {
  const settings = await settingsFrom(flags);
  if (settings.mode === 'dry') {
    console.log('The config\'s mode is dry: the sub-accounts are simulated in the running service (GET /v1/positions); nothing to read here.');
    return;
  }
  const { accounts } = await buildAccounts(settings);
  for (const account of accounts.values()) {
    console.log(`\n${account.trader} (${settings.mode} on ${settings.exchange}, ${strategyText(account.strategy)}${riskText(account.riskPercent)})`);
    try {
      const key = await account.client.keyInfo();
      console.log(`  key: ${key.canTrade ? 'read and trade' : 'READ-ONLY'}, ${key.subAccount === false ? 'MAIN ACCOUNT' : key.subAccount ? `sub-account ${key.accountId ? maskId(key.accountId) : ''}` : 'unknown account'}, bound to ${key.ipCount ?? '?'} IP address${key.ipCount === 1 ? '' : 'es'}${key.expiresAt ? `, expires ${new Date(key.expiresAt).toISOString().slice(0, 10)}` : ''}`);
      const modes = await account.client.modes();
      console.log(`  ${modes.detail}${modes.oneWay && modes.isolated ? '' : ' (pnpm setup-accounts -- --yes)'}`);
      const balance = await account.client.balance();
      console.log(`  equity ${balance.equity} USDT, available ${balance.available}`);
      const stops = await account.client.stops();
      for (const position of await account.client.positions()) {
        const its = stops.filter(row => row.instId === position.instId && row.trigger).map(row => row.trigger);
        console.log(`  ${position.instId}: ${position.contracts} contracts at ${position.entryPrice ?? '?'}, stop ${its.length ? its.join(', ') : 'NONE'}`);
      }
      for (const order of await account.client.openOrders()) {
        console.log(`  order ${order.instId} ${order.side} ${order.size} at ${order.price ?? 'market'}${order.reduceOnly ? ' (reduce-only)' : `, stop ${order.stop ?? 'NONE'}`}`);
      }
    } catch (error) {
      console.log(`  could not read it: ${toErrorMessage(error)}`);
    }
  }
}

/** `pnpm keys`: which .env line goes with which trader, and whether each is set (`keys.ts`). */
function keysCommand(flags: string[]): void {
  const file = flagValue(flags, '--config') ?? DEFAULT_CONFIG;
  const named = flagValue(flags, '--trader')?.split(',').map(name => name.trim()).filter(Boolean);
  // A trader can be looked up before there is a config.json; BloFin is then the exchange.
  const settings = named && !existsSync(file) ? null : loadConfig(file);
  const factory = exchangeNamed(settings?.exchange ?? 'blofin');
  const asked: Venue | null = flags.includes('--live') ? 'live' : flags.includes('--demo') ? 'demo' : null;
  const mode: Venue = asked ?? (settings?.mode === 'live' ? 'live' : 'demo');
  const why = !asked && settings?.mode === 'dry'
    ? `${path.basename(file)}'s mode is dry, which needs no key: these are for "mode": "demo" ("pnpm keys -- --live" for live).`
    : undefined;
  const inConfig = new Map(settings?.traders.map(trader => [trader.name, `${trader.strategy}${riskText(trader.riskPercent)}`]) ?? []);
  const traders = (named ?? [...inConfig.keys()]).map(name => ({ name, note: inConfig.get(name) ?? (settings ? `not in ${path.basename(file)}` : undefined) }));
  if (!traders.length) throw new ConfigError('no trader: config.json lists none, and no --trader was given');
  console.log(renderKeys(factory, mode, keyLines(factory, mode, traders), why));
}

async function setupCommand(flags: string[]): Promise<void> {
  const settings = await settingsFrom(flags);
  if (settings.mode === 'dry') {
    console.log('The config\'s mode is dry: nothing to set up.');
    return;
  }
  const yes = flags.includes('--yes');
  const { accounts } = await buildAccounts(settings);
  for (const account of accounts.values()) {
    const modes = await account.client.modes();
    if (modes.oneWay && modes.isolated) {
      console.log(`${account.trader}: already one-way with isolated margin`);
      continue;
    }
    const flat = (await account.client.positions()).length === 0 && (await account.client.openOrders()).length === 0;
    if (!flat) {
      console.log(`${account.trader}: ${modes.detail}, but it holds positions or orders: close them first`);
      continue;
    }
    if (!yes) {
      console.log(`${account.trader}: ${modes.detail}: would set one-way positions and isolated margin (run again with --yes)`);
      continue;
    }
    await account.client.setModes();
    const after = await account.client.modes();
    console.log(`${account.trader}: now ${after.detail}`);
  }
}

/** Each part of an exchange's key, made up: the suite checks the exchange refuses it, and that the client then sends nothing more with it. */
const madeUpKeys = (parts: readonly string[]): Record<string, string> => Object.fromEntries(parts.map(part => [part, randomBytes(16).toString('hex')]));

const reportStep = (result: StepResult) => console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.step}: ${result.detail}`);

/**
 * `pnpm conformance -- --trader <name> [--instrument BTC-USDT] [--yes]`: the exchange suite, on one
 * sub-account (`exchange/conformance.ts`). A full pass is recorded (`proofs.ts`), and lets the service
 * run on an exchange other than BloFin. Never beside the running service: it holds the state file's lock.
 */
async function conformanceCommand(flags: string[]): Promise<void> {
  const settings = await settingsFrom(flags);
  const trader = flagValue(flags, '--trader') ?? settings.traders[0].name;
  const instId = flagValue(flags, '--instrument') ?? 'BTC-USDT';
  const factory = exchangeNamed(settings.exchange);
  if (settings.mode === 'dry') {
    // The simulator itself: shows what the suite does, and that the BloFin client keeps its promises
    // against it. Its price moves only when told, so the step that waits for a stop takes it there.
    const fake = new FakeBlofin();
    fake.setPrice('BTC-USDT', '60000');
    fake.apiKey = DRY_KEYS.KEY;
    const connect = (keys: Record<string, string>) => connectAccount(blofin, 'demo', keys, { fetcher: fake.fetch, unlimited: true }).client;
    console.log('the exchange suite on a simulated BloFin sub-account, with BTC-USDT (dry mode: it shows what the suite does, and proves nothing about an exchange)');
    const results = await runConformance(connect(DRY_KEYS), {
      instId: 'BTC-USDT', stranger: connect(madeUpKeys(blofin.keyParts)), pollMs: 1_000, report: reportStep,
      moveMarket: (id, stop) => fake.setPrice(id, d(stop).mul('0.999').toFixed()),
    });
    const failed = results.filter(result => !result.ok);
    console.log(failed.length ? `\n${failed.length} of ${results.length} steps failed` : `\nall ${results.length} steps passed`);
    if (failed.length) process.exitCode = 1;
    return;
  }
  if (!traderNames(settings).includes(trader)) throw new ConfigError(`--trader ${trader} is not one of the config's traders`);
  const found = keysFor(factory, settings.mode, trader);
  if ('missing' in found) throw new ConfigError(`not set in .env: ${found.missing.join(', ')}`);
  console.log(`the exchange suite of the ${factory.label} client on ${trader}'s ${settings.mode} sub-account, with ${instId}`);
  if (!flags.includes('--yes')) {
    console.log(`It places and cancels orders on ${trader}'s ${settings.mode} sub-account, and buys and sells ${instId}'s smallest size two or three times: closed once by a limit and once by its own stop-loss, which it waits for the price to reach (up to 8 minutes). A few taker fees${settings.mode === 'live' ? ', REAL MONEY' : ', in demo money'}.`);
    console.log(`${instId} must hold nothing on that sub-account, and the service must be stopped (it cancels orders it didn't place). Run again with --yes to do it.`);
    return;
  }
  if (settings.mode === 'live' && !flags.includes('--live')) throw new ConfigError('the config\'s mode is live: add --live as well to trade real money in the check');
  const store = new Store(settings.stateFile);
  try {
    store.lock();
  } catch (error) {
    throw new ConfigError(`${toErrorMessage(error)}. The running copy cancels any order it didn't place, so the suite can't run beside it: stop it (systemctl --user stop trade-exec), run this, then start it again (positions keep their stop-loss on the exchange meanwhile)`);
  }
  const client = connectAccount(factory, settings.mode, found.keys).client;
  const began = Date.now();
  try {
    const stranger = connectAccount(factory, settings.mode, madeUpKeys(factory.keyParts)).client;
    const results = await runConformance(client, { instId, stranger, report: reportStep });
    if (!suitePassed(results, client.fillOrKillEntries === true)) {
      const failed = results.filter(result => !result.ok).length;
      console.log(`\n${failed} step${failed === 1 ? '' : 's'} failed, or the suite stopped before the end: this client is not ready to trade on ${factory.label}`);
      process.exitCode = 1;
      return;
    }
    let account: string | null = null;
    try {
      const key = await client.keyInfo();
      account = key.accountId ? maskId(key.accountId) : null;
    } catch {
      // the pass stands without it
    }
    const proof = recordSuite({ exchange: factory.name, venue: settings.mode, at: Date.now(), trader, account, instId });
    console.log(`\nall ${results.length} steps passed: recorded in ${PROOFS_FILE} (suite ${proof.suite}).`);
    console.log(factory.trusted
      ? `${factory.label}'s client needs no pass to run; this one is recorded all the same.`
      : `The service may now run on ${factory.label} on this machine, until the client's code changes. ${factory.hasDemo ? 'Run it on demo beside the engine for some days before live.' : `${factory.label} has no demo: start it on live with a small balance and a low riskPercent, and watch its first trades.`}`);
  } finally {
    const marked = await markSuiteFills(store, client, trader, instId, began);
    if (marked) console.log(`(${marked})`);
    store.unlock();
  }
}


/**
 * `pnpm verify [-- --yes] [--trader <name>] [--instrument <id>]`: the key test (`verify.ts`). Reads what
 * `pnpm check` reads, times a price read, and with `--yes` (and `--live` on live) has every trader's
 * sub-account place an order with its stop-loss 20% under the price and cancel it. Never beside the
 * running service (which cancels any entry it didn't place): it holds the state file's lock.
 */
async function verifyCommand(flags: string[]): Promise<void> {
  const settings = await settingsFrom(flags);
  if (settings.mode === 'dry') {
    console.log('The config\'s mode is dry: the sub-accounts are simulated, so there is no key to test. Put the demo keys in .env, set "mode": "demo", then run this.');
    return;
  }
  const only = flagValue(flags, '--trader');
  if (only && !traderNames(settings).includes(only)) throw new ConfigError(`--trader ${only} is not one of the config's traders`);
  const instId = flagValue(flags, '--instrument');
  const yes = flags.includes('--yes');
  if (yes && settings.mode === 'live' && !flags.includes('--live')) throw new ConfigError('the config\'s mode is live: add --live as well to place the test orders on the real sub-accounts');
  const factory = exchangeNamed(settings.exchange);

  const store = new Store(settings.stateFile);
  try {
    store.lock();
  } catch (error) {
    throw new ConfigError(`${toErrorMessage(error)}. The running copy cancels any order it didn't place, so the test can't run beside it: stop it (systemctl --user stop trade-exec), run this, then start it again (positions keep their stop-loss on the exchange meanwhile)`);
  }
  try {
    const built = await buildAccounts(settings);
    const accounts = new Map([...built.accounts].filter(([trader]) => !only || trader === only));
    console.log(`The key test on ${factory.label} ${settings.mode}, for ${[...accounts.keys()].join(', ')}:`);
    const read = await preflight(accounts, factory, settings.mode);
    for (const finding of read.findings) console.log(`${finding.level === 'error' ? 'PROBLEM' : 'warning'}: ${finding.text}`);
    refuseUnlessReady(read);
    const first = [...accounts.values()][0];
    const ms = await priceReadMs(first.client, instId ?? 'BTC-USDT');
    console.log(`each key is accepted, and ${factory.label} answers a price read from this machine in ${ms} ms (the best of 5)`);
    if (!yes) {
      console.log(`\nWith --yes${settings.mode === 'live' ? ' --live' : ''}, each sub-account places a post-only buy of the smallest size, 20% under the price, with its stop-loss attached, moves the stop, and cancels it. Nothing can fill and no fee is paid${settings.mode === 'live' ? ', but these are the REAL sub-accounts' : ''}. Stop the service first.`);
      return;
    }
    let failed = 0;
    const tests: Record<string, KeyTest> = {};
    for (const account of accounts.values()) {
      console.log(`\n${account.trader}:`);
      const verified = await verifyAccount(account.client, { instId, report: result => console.log(`  ${result.ok ? 'ok  ' : 'FAIL'} ${result.step}: ${result.detail}`) });
      if (!verified.ok) failed += 1;
      const broke = verified.results.find(result => !result.ok);
      tests[account.trader] = { at: Date.now(), ok: verified.ok, account: read.accountIds.get(account.trader) ?? null, detail: broke ? `${broke.step}: ${broke.detail}` : `an order on ${verified.instId} placed and cancelled` };
    }
    // `pnpm ready` reads them.
    recordKeyTests(settings.exchange, settings.mode, tests);
    console.log(failed
      ? `\n${failed} of ${accounts.size} sub-account${accounts.size === 1 ? '' : 's'} failed (the lines marked FAIL say why): those traders can't be copied until it is fixed`
      : `\nEvery sub-account placed an order with its stop-loss and took it back: the key${accounts.size === 1 ? '' : 's'} can trade.`);
    if (failed) process.exitCode = 1;
  } finally {
    store.unlock();
  }
}

/**
 * `pnpm ready [-- --url https://…]`: everything this copy needs before its owner sends the engine's
 * owner its line, checked while the service runs; with nothing failed, the line (`ready.ts`). Reads
 * only: places nothing, changes nothing.
 */
async function readyCommand(flags: string[]): Promise<void> {
  const file = flagValue(flags, '--config') ?? DEFAULT_CONFIG;
  const settings = loadConfig(file);
  const factory = exchangeNamed(settings.exchange);
  // Pinned as the service is, so the keys are read from the address it uses. An address that is not
  // on the machine is reported below, not waited for.
  pinIpFamily(settings.ipFamily);
  const sourceHere = !settings.sourceAddress || onThisMachine(settings.sourceAddress);
  if (settings.sourceAddress && sourceHere) pinSource(settings.sourceAddress);

  const raw = readConfig(file) as { enginePublicKey?: unknown };
  let exampleKey: string | null = null;
  try {
    const example = JSON.parse(readFileSync(path.join(REPO_ROOT, 'config.example.json'), 'utf8')) as { enginePublicKey?: unknown };
    if (typeof example.enginePublicKey === 'string' && example.enginePublicKey) exampleKey = example.enginePublicKey;
  } catch {
    // no example to compare with
  }
  console.log(`trade-exec ready check: "${settings.name}", ${settings.mode} on ${factory.label}`);
  const sections: Section[] = [{
    title: 'Settings',
    checks: settingsChecks(settings, factory, {
      publicKey: typeof raw.enginePublicKey === 'string' ? raw.enginePublicKey.trim() : null, exampleKey, proofs: readProofs(), proofsFile: PROOFS_FILE, nodeVersion: process.versions.node,
    }),
  }];
  const local = await localChecks(settings, realProbe);
  sections.push({ title: 'This machine', checks: [...(await machineChecks(realProbe, userInfo().username)), ...local.checks] });
  sections.push({ title: 'The address the exchange sees (every key is bound to it)', checks: await addressChecks(settings, realProbe) });
  if (settings.mode !== 'dry') {
    let keys: Check[];
    if (!sourceHere) keys = [{ level: 'fail', text: 'not read: sourceAddress is not on this machine (above)' }];
    else {
      try {
        const built = await buildAccounts(settings);
        keys = keyChecks(settings, await preflight(built.accounts, factory, settings.mode), keyTestsFor(settings.exchange, settings.mode));
      } catch (error) {
        if (!(error instanceof ConfigError)) throw error;
        keys = [{ level: 'fail', text: error.message }];
      }
    }
    sections.push({ title: 'The keys', checks: keys });
  }
  // The engine's snapshots arriving show it reaches this copy, whatever this machine can reach.
  const engineReaches = local.health?.snapshotAgeSeconds !== null && local.health?.snapshotAgeSeconds !== undefined && local.health.snapshotAgeSeconds <= 90;
  const outside = await publicChecks(settings, flagValue(flags, '--url') ?? settings.publicUrl, realProbe, engineReaches);
  sections.push({ title: 'The address the engine sends to', checks: outside.checks });
  // Read only: the running copy holds the state file's lock.
  const kept = settings.stateFile ? new Store(settings.stateFile) : null;
  sections.push({ title: 'The engine', checks: engineChecks(settings, local.health, kept?.lastFollowed() ?? null) });
  const report = render(sections, outside.line);
  console.log(report.text);
  if (report.failed) process.exitCode = 1;
}

/** `pnpm config-from-env`: an older copy's settings, from .env into a new config.json. Never overwrites one. */
function configFromEnvCommand(flags: string[]): void {
  const file = flagValue(flags, '--config') ?? DEFAULT_CONFIG;
  if (existsSync(file)) throw new ConfigError(`${file} exists: nothing written (move it away first, or edit it by hand)`);
  const { config, used } = configFromEnv();
  if (!used.length) {
    console.log('.env sets none of the old settings (EXEC_…): nothing to move. Copy config.example.json to config.json instead.');
    return;
  }
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o644 });
  console.log(`Wrote ${file} from ${used.length} setting${used.length === 1 ? '' : 's'} in .env: ${used.join(', ')}.`);
  console.log('Every trader got EXEC_STRATEGY as his strategy: change any of them in config.json.');
  console.log('Then delete those lines from .env, leaving only the keys, and check:');
  console.log("\n  sed -i '/^EXEC_/d' .env\n  pnpm check\n");
}

async function main(): Promise<void> {
  loadEnvFile();
  const [command = 'serve', ...flags] = process.argv.slice(2);
  if (command === 'serve') await serveCommand(flags);
  else if (command === 'check') await checkCommand(flags);
  else if (command === 'status') await statusCommand(flags);
  else if (command === 'keys') keysCommand(flags);
  else if (command === 'setup') await setupCommand(flags);
  else if (command === 'conformance') await conformanceCommand(flags);
  else if (command === 'verify') await verifyCommand(flags);
  else if (command === 'ready') await readyCommand(flags);
  else if (command === 'config-from-env') configFromEnvCommand(flags);
  else throw new ConfigError(`no command "${command}": serve, check, status, keys, setup, verify, conformance, ready or config-from-env`);
}

// The service logs JSON lines for the journal; the commands a person runs by hand answer in plain text.
const byHand = (process.argv[2] ?? 'serve') !== 'serve';

main().catch(error => {
  if (error instanceof ConfigError) {
    if (byHand) console.error(`\n${error.message}`);
    else log.error(error.message);
    process.exit(EX_CONFIG);
  }
  if (byHand) console.error(`\nfailed: ${toErrorMessage(error)}`);
  else log.error('trade-exec failed', { error });
  process.exit(1);
});
