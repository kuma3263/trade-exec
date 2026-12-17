/**
 * `pnpm ready`: everything a copy needs before its owner sends the engine's owner its line, checked
 * from this machine while the service runs. Nothing is placed and nothing is changed; the only requests
 * are reads (the keys, as `pnpm check` reads them), DNS questions about the copy's own address, and
 * two GETs to it from outside. Each check is `ok`, `warn` or `fail`; with no `fail` it prints the
 * `name=https://…` line, written to the engine's rules, for the engine's `EXEC_TARGETS`.
 *
 * - **Settings**: config.json, the engine's public key, the exchange's client (BloFin's, or one that
 *   passed the exchange suite here: `proofs.ts`), Node.
 * - **This machine**: the clock (the engine's signature allows 30 s), the systemd service, enabled, and
 *   kept running after logout (linger); the copy's own `/health`.
 * - **The address the exchange sees**: every key is bound to it, so it must never change. A home
 *   machine has several IPv6 addresses: temporary ones (a new one every day or so), one from the
 *   router's DHCPv6 server (a /128, which changed when the owner's router restarted on 2026-12-15) and
 *   the stable one built from the network's prefix (a /64, not temporary), which `sourceAddress` should
 *   name. A Tailscale exit node would send everything through another machine.
 * - **The keys** (demo and live): each accepted from that address, and the last key test (`pnpm verify`) passed.
 * - **The address the engine sends to**: `publicUrl` (or `--url`) to the engine's rules, found in public
 *   DNS (not this machine's own resolver, which Tailscale answers from inside), its `/health` this
 *   copy's over valid TLS, and `/v1` passed through to it (an unsigned request refused).
 * - **The engine**: once the owner has added the line, a snapshot within the last 90 s and every trader
 *   followed.
 */

import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import dns from 'node:dns';
import net from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { riskText, type Settings } from './config';
import { d } from './decimal';
import type { ExchangeFactory } from './exchange/types';
import { familyLabel, type IpFamily } from './net';
import type { PreflightResult } from './preflight';
import { type KeyTest, type Proofs, proofText, provenProblem, utcText } from './proofs';

export type Level = 'ok' | 'warn' | 'fail' | 'info';
export interface Check {
  level: Level;
  text: string;
  /** The copy's public address gave no answer at all from this machine: maybe a home router that doesn't loop back to the machine behind it. */
  unreached?: true;
}
export interface Section {
  title: string;
  checks: Check[];
}

export interface Resolved {
  address: string;
  family: 4 | 6;
}
export type Got = { status: number; body: unknown } | { error: string };

/** The world outside the process, so the tests can stand in for it. */
export interface Probe {
  /** A command's exit code (null when it is not there, or timed out) and what it printed. */
  run(command: string, args: string[]): Promise<{ code: number | null; stdout: string }>;
  /** A GET, connecting to `to` when given instead of resolving the host (TLS still checks the URL's host). */
  get(url: string, to?: Resolved): Promise<Got>;
  /** The host's addresses from public resolvers, or null when none of them answers from here. */
  resolvePublic(host: string): Promise<Resolved[] | null>;
  /** The address this machine sends from to the internet over `family` (no packet is sent), or null with no route. */
  routeSource(family: IpFamily): Promise<string | null>;
}

const ok = (text: string): Check => ({ level: 'ok', text });
const warn = (text: string): Check => ({ level: 'warn', text });
const fail = (text: string): Check => ({ level: 'fail', text });
const info = (text: string): Check => ({ level: 'info', text });
/** A problem that stops trading: a fail on demo and live, a warning in dry mode (nothing is traded yet). */
const needed = (settings: Pick<Settings, 'mode'>, text: string): Check => (settings.mode === 'dry' ? warn(text) : fail(text));

// ─── the line for the engine ──────────────────────────────────────────

const ENGINE_NAME = /^[A-Za-z0-9._-]{1,40}$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * This copy's line for the engine's `EXEC_TARGETS`, or what the engine would refuse in it. The same
 * rules as `parseTargets` in localLambdas `exec/fanout.ts`: keep them in step. A bad line there stops
 * the engine's fan-out for every copy, so it is checked here first.
 */
export function engineLine(name: string, address: string): { line: string; url: URL } | { problem: string } {
  const trimmed = address.trim().replace(/\/+$/, '');
  if (!ENGINE_NAME.test(name)) return { problem: `the name "${name}" is not one the engine takes (letters, digits, ".", "_" and "-", at most 40): change "name" in config.json` };
  if (trimmed.includes(',')) return { problem: `${trimmed} has a comma, which the engine's list of copies can't hold` };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { problem: `${trimmed} is not an address (https://…)` };
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return { problem: `${trimmed} must be https (plain http only when the engine runs on this same machine)` };
  if (url.username || url.password || url.search || url.hash) return { problem: `${trimmed} may carry no login, query or fragment` };
  return { line: `${name}=${trimmed}`, url };
}

// ─── settings ─────────────────────────────────────────────────────────

export function settingsChecks(
  settings: Settings,
  factory: ExchangeFactory,
  given: { publicKey: string | null; exampleKey: string | null; proofs: Proofs; proofsFile: string; nodeVersion: string; fingerprint?: string }
): Check[] {
  const checks: Check[] = [];
  const traders = settings.traders.map(trader => `${trader.name} (${trader.strategy}${riskText(trader.riskPercent)})`).join(', ');
  checks.push(ok(`${settings.file ?? 'the settings'}: ${settings.mode} on ${factory.label}, as "${settings.name}", following ${traders}`));
  if (settings.mode === 'dry') checks.push(info('dry mode trades nothing: the engine\'s owner can connect your copy now, and you move to demo when your keys are in'));
  if (given.exampleKey && given.publicKey !== given.exampleKey) checks.push(warn('enginePublicKey is not the one config.example.json comes with: right only if the engine\'s owner sent you another (else every snapshot is refused)'));
  else if (given.exampleKey) checks.push(ok('enginePublicKey is the engine\'s, as config.example.json has it'));
  const unproven = provenProblem(factory, settings.mode === 'dry' ? 'demo' : settings.mode, given.proofsFile, given.fingerprint);
  const proof = given.proofs.suites[factory.name];
  if (factory.trusted) checks.push(ok(`${factory.label}: the client the engine's owner trades with`));
  else if (unproven) checks.push(needed(settings, unproven));
  else if (proof) checks.push(ok(`${factory.label}'s client ${proofText(proof)}`));
  const major = Number(given.nodeVersion.split('.')[0]);
  checks.push(major >= 22 ? ok(`Node ${given.nodeVersion}`) : fail(`Node ${given.nodeVersion}: trade-exec needs Node 22 or newer`));
  return checks;
}

// ─── this machine ─────────────────────────────────────────────────────

export async function machineChecks(probe: Probe, user: string): Promise<Check[]> {
  const checks: Check[] = [];
  const clock = await probe.run('timedatectl', ['show', '--property=NTPSynchronized', '--value']);
  if (clock.code === 0 && clock.stdout.trim() === 'yes') checks.push(ok('the clock is synced (NTP)'));
  else if (clock.code === 0) checks.push(fail('the clock is not synced: the engine signs each snapshot with its time and a copy more than 30 s off refuses them all. Turn on NTP: sudo timedatectl set-ntp true'));
  else checks.push(warn('can\'t tell whether the clock is synced (no timedatectl): make sure it is, since a copy more than 30 s off refuses every snapshot'));

  const active = await probe.run('systemctl', ['--user', 'is-active', 'trade-exec']);
  if (active.code === null) {
    checks.push(warn('no systemd here: make sure the copy starts again by itself after a restart or a crash'));
    return checks;
  }
  const enabled = await probe.run('systemctl', ['--user', 'is-enabled', 'trade-exec']);
  const linger = await probe.run('loginctl', ['show-user', user, '--property=Linger', '--value']);
  if (active.stdout.trim() === 'active') checks.push(ok('the service is running (systemctl --user status trade-exec)'));
  else checks.push(fail(`the service is ${active.stdout.trim() || 'not running'}: README, "Run it as a service" (systemctl --user enable --now trade-exec)`));
  if (enabled.stdout.trim() === 'enabled') checks.push(ok('it starts again at boot (enabled)'));
  else checks.push(fail('it won\'t start again after a restart: systemctl --user enable trade-exec'));
  if (linger.stdout.trim() === 'yes') checks.push(ok('it keeps running after you log out (linger)'));
  else checks.push(fail(`it stops when you log out: sudo loginctl enable-linger ${user}`));
  return checks;
}

export interface Health {
  ok: boolean;
  mode: string;
  name: string;
  accounts: number;
  stale: number;
  snapshotAgeSeconds: number | null;
}

const isHealth = (body: unknown): body is Health => typeof body === 'object' && body !== null && typeof (body as Health).name === 'string' && typeof (body as Health).mode === 'string';

/** The copy's own /health, on the port it listens on. */
export async function localChecks(settings: Settings, probe: Probe): Promise<{ checks: Check[]; health: Health | null }> {
  const host = settings.host === '0.0.0.0' ? '127.0.0.1' : settings.host === '::' ? '::1' : settings.host;
  const url = `http://${net.isIPv6(host) ? `[${host}]` : host}:${settings.port}/health`;
  const got = await probe.get(url);
  if ('error' in got) return { checks: [fail(`nothing answers at ${url} (${got.error}): start the service (systemctl --user start trade-exec), and see its log (journalctl --user -u trade-exec -e)`)], health: null };
  if (!isHealth(got.body)) return { checks: [fail(`${url} answered ${got.status}, but not as trade-exec does: is another program on port ${settings.port}?`)], health: null };
  const health = got.body;
  if (health.name !== settings.name || health.mode !== settings.mode) {
    return { checks: [fail(`${url} is "${health.name}", ${health.mode}, not this config's "${settings.name}", ${settings.mode}: restart the service after changing config.json (systemctl --user restart trade-exec)`)], health };
  }
  const checks = [ok(`${url} answers: "${health.name}", ${health.mode}, ${health.accounts} sub-account${health.accounts === 1 ? '' : 's'}`)];
  if (health.stale) checks.push(fail(`${health.stale} sub-account${health.stale === 1 ? '' : 's'} not checked in the last 2 minutes: if the copy just started, wait a few seconds and run this again; if not, see the log (journalctl --user -u trade-exec -e)`));
  return { checks, health };
}

// ─── the address the exchange sees ────────────────────────────────────

export interface IpAddress {
  address: string;
  prefix: number;
  /** Made for privacy, replaced every day or so: never a key's address. */
  temporary: boolean;
  /** No longer offered by the router (being replaced). */
  deprecated: boolean;
}

/** The global addresses of one family in `ip -j addr show` output. */
export function parseIpAddr(json: string, family: IpFamily): IpAddress[] {
  const links = JSON.parse(json) as { addr_info?: Record<string, unknown>[] }[];
  return links.flatMap(link => (link.addr_info ?? [])
    .filter(row => row.family === (family === 'ipv6' ? 'inet6' : 'inet') && row.scope === 'global' && typeof row.local === 'string')
    .map(row => ({ address: String(row.local), prefix: Number(row.prefixlen), temporary: row.temporary === true, deprecated: row.deprecated === true || row.preferred_life_time === 0 })));
}

const sameAddress = (a: string, b: string): boolean => {
  const type = net.isIP(a) === 6 ? 'ipv6' : 'ipv4';
  const list = new net.BlockList();
  try {
    list.addAddress(a, type);
    return list.check(b, type);
  } catch {
    return false;
  }
};

/** A private or shared IPv4 address: the exchange sees the router's (or the cloud's) public one instead. */
function ipv4Kind(address: string): 'private' | 'shared' | 'public' {
  const [a, b] = address.split('.').map(Number);
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'shared';
  return 'public';
}

const STABLE_DOC = 'README, "A stable address for your keys"';

export async function addressChecks(settings: Settings, probe: Probe): Promise<Check[]> {
  const checks: Check[] = [];
  const family = settings.ipFamily;
  const exitNode = await probe.run('tailscale', ['status', '--json']);
  if (exitNode.code === 0) {
    try {
      if ((JSON.parse(exitNode.stdout) as { ExitNodeStatus?: unknown }).ExitNodeStatus) checks.push(fail('Tailscale sends this machine\'s traffic through an exit node: the exchange sees that node\'s address, not this machine\'s. Turn it off: tailscale set --exit-node='));
    } catch {
      // not JSON: nothing to say
    }
  }

  const listed = await probe.run('ip', ['-j', family === 'ipv6' ? '-6' : '-4', 'addr', 'show', 'scope', 'global']);
  const addresses = listed.code === 0 ? parseIpAddr(listed.stdout, family) : null;
  const used = settings.sourceAddress ?? (await probe.routeSource(family));
  if (!used) {
    checks.push(fail(`this machine has no ${familyLabel(family)} route to the internet: ${family === 'ipv6' ? 'set "ipFamily": "ipv4" in config.json (and bind the keys to the IPv4 address)' : 'fix the network'}`));
    return checks;
  }

  if (family === 'ipv4') {
    const kind = ipv4Kind(used);
    if (kind === 'public') checks.push(ok(`IPv4 from ${used}, a public address on this machine: bind every key to it. It must never change (${STABLE_DOC})`));
    else if (kind === 'shared') checks.push(warn(`IPv4 from ${used}: your provider shares one public IPv4 address among many customers (carrier-grade NAT), and it can change. Use IPv6 with "sourceAddress", or a server with a static IP (${STABLE_DOC})`));
    else checks.push(info(`IPv4 from ${used}, a private address: the exchange sees your router's (or your cloud's) public IPv4 address instead, and every key must be bound to that one. It must never change: on AWS Lightsail attach a static IP; at home most plans change it now and then, so ask your provider for a static IP, or use IPv6 (${STABLE_DOC})`));
    return checks;
  }

  if (!addresses) {
    checks.push(warn(`IPv6 from ${used}${settings.sourceAddress ? ' (sourceAddress)' : ''}: can't tell here whether that address is stable (no "ip" command). A temporary address changes every day or so, and a key bound to it is then refused (${STABLE_DOC})`));
    return checks;
  }
  const stable = addresses.filter(row => !row.temporary && !row.deprecated && row.prefix < 128);
  const best = stable[0]?.address ?? null;
  const advice = best ? `set "sourceAddress": "${best}" in config.json (the stable one: /${stable[0].prefix}, not temporary) and bind every key to it` : 'this machine has no stable IPv6 address (a /64 that is not temporary): use "ipFamily": "ipv4" with a static IPv4 address';
  const row = addresses.find(item => sameAddress(item.address, used));

  if (settings.sourceAddress) {
    if (!row) checks.push(fail(`sourceAddress ${used} is not on this machine (its IPv6 addresses: ${addresses.map(item => item.address).join(', ') || 'none'}). If your provider changed your network's prefix, ${advice} (${STABLE_DOC})`));
    else if (row.temporary) checks.push(fail(`sourceAddress ${used} is a temporary address, replaced every day or so: ${advice}`));
    else if (row.deprecated) checks.push(warn(`sourceAddress ${used} is deprecated (the router no longer offers its prefix), so it will go: ${advice}`));
    else if (row.prefix === 128) checks.push(warn(`sourceAddress ${used} came from a DHCPv6 server (a /128). On a home network the router can hand out another when it restarts (the engine owner's copy lost its key that way on 2026-12-15)${best ? `: the stable one is ${best}` : ''}. On a cloud server a /128 is normal`));
    else checks.push(ok(`IPv6 from ${used} (sourceAddress), this machine's stable address (/${row.prefix}, not temporary): it stays while your provider keeps your network's prefix`));
    return checks;
  }

  const live = addresses.filter(item => !item.deprecated);
  if (row?.temporary) checks.push(needed(settings, `requests leave from ${used}, a temporary address replaced every day or so, and a key bound to it is then refused: ${advice}`));
  else if (live.length > 1) checks.push(needed(settings, `this machine has ${live.length} IPv6 addresses and requests leave from whichever Linux picks (now ${used}; a new one can take over): ${advice}`));
  else if (row && row.prefix === 128) checks.push(warn(`IPv6 from ${used}, from a DHCPv6 server (a /128): on a home network the router can hand out another when it restarts. On a cloud server a /128 is normal`));
  else checks.push(ok(`IPv6 from ${used}, this machine's one IPv6 address: bind every key to it. Setting "sourceAddress" to it keeps it so if another appears`));
  return checks;
}

// ─── the keys ─────────────────────────────────────────────────────────

export function keyChecks(settings: Settings, read: PreflightResult, tests: Record<string, KeyTest>): Check[] {
  const checks: Check[] = [];
  for (const finding of read.findings) checks.push(finding.level === 'error' ? fail(finding.text) : warn(finding.text));
  if (read.unreachable) checks.push(fail(read.unreachable));
  for (const trader of settings.traders.map(item => item.name)) {
    const account = read.accountIds.get(trader);
    if (account === undefined) continue;
    const equity = read.equity.get(trader);
    checks.push(ok(`${trader}: the key is accepted from this address${account ? ` (account ${account})` : ''}${equity ? `, ${d(equity).toFixed(2)} USDT` : ''}`));
    const test = tests[trader];
    if (!test) checks.push(fail(`${trader}: no key test on record. With the service stopped (systemctl --user stop trade-exec), run pnpm verify -- --yes${settings.mode === 'live' ? ' --live' : ''}, then start it again`));
    else if (!test.ok) checks.push(fail(`${trader}: the last key test failed (${utcText(test.at)}): ${test.detail}`));
    else if (account && test.account && test.account !== account) checks.push(fail(`${trader}: the key test passed on another account (${test.account}); this key is ${account}'s: run pnpm verify again`));
    else checks.push(ok(`${trader}: the key test passed (${utcText(test.at)})`));
  }
  return checks;
}

// ─── the address the engine sends to ──────────────────────────────────

const unreached = (text: string): Check => ({ level: 'fail', text, unreached: true });

const healthOf = (got: Got, settings: Settings, where: string): Check => {
  if ('error' in got) return unreached(`${where}: ${got.error}`);
  if (got.status !== 200 && got.status !== 503) return fail(`${where}: answered ${got.status}, not this copy's /health${got.status === 404 ? ' (is the address\'s path right, and is /health passed to the copy?)' : ''}`);
  if (!isHealth(got.body)) return fail(`${where}: answered ${got.status}, but not as trade-exec does`);
  if (got.body.name !== settings.name || got.body.mode !== settings.mode) return fail(`${where}: reaches "${got.body.name}" (${got.body.mode}), not this copy ("${settings.name}", ${settings.mode})`);
  return ok(`${where}: this copy's /health ("${got.body.name}", ${got.body.mode})`);
};

const v1Of = (got: Got, where: string): Check => {
  if ('error' in got) return unreached(`${where}: ${got.error}`);
  const error = typeof got.body === 'object' && got.body !== null ? (got.body as { error?: unknown }).error : null;
  if (got.status === 401 && error === 'not signed') return ok(`${where}: /v1 reaches this copy (it refused an unsigned request, as it should)`);
  if (got.status === 404) return fail(`${where}: /v1 is not passed to the copy (answered 404): the engine sends to ${'/v1/snapshot'}. With Caddy, see docs/Caddyfile.example`);
  return fail(`${where}: /v1 answered ${got.status}, not this copy's refusal of an unsigned request`);
};

/**
 * The copy's public address, as the engine will reach it: found in public DNS, its /health this copy's
 * over valid TLS, and /v1 passed through. `line` is the engine's line whenever the address is one the
 * engine takes (`render` decides whether to show it). `engineReaches`: the engine's snapshots arrive,
 * so an address this machine gets no answer from is still reached from outside.
 */
export async function publicChecks(settings: Settings, address: string | null, probe: Probe, engineReaches = false): Promise<{ checks: Check[]; line: string | null }> {
  if (!address) {
    return { checks: [fail('no address for the engine: set "publicUrl" in config.json to your HTTPS address (README, "Give it an HTTPS address"), or give it with --url')], line: null };
  }
  const parsed = engineLine(settings.name, address);
  if ('problem' in parsed) return { checks: [fail(parsed.problem)], line: null };
  const base = parsed.url.href.replace(/\/+$/, '');
  const checks: Check[] = [];
  const host = parsed.url.hostname.replace(/^\[|\]$/g, '');

  if (parsed.url.protocol === 'http:') {
    checks.push(info(`${base} is this machine: only an engine running here can reach it`));
    checks.push(healthOf(await probe.get(`${base}/health`), settings, base));
    checks.push(v1Of(await probe.get(`${base}/v1/status`), base));
    // No router between: no answer here is a plain failure.
    return { checks: checks.map(check => (check.unreached ? fail(check.text) : check)), line: parsed.line };
  }

  let targets: Resolved[];
  if (net.isIP(host)) {
    targets = [{ address: host, family: net.isIP(host) === 6 ? 6 : 4 }];
  } else {
    const found = await probe.resolvePublic(host);
    if (found === null) {
      checks.push(warn(`the public DNS resolvers (1.1.1.1, 8.8.8.8) don't answer from here, so ${host} is tried through this machine's own resolver, which may reach it a way the engine can't (Tailscale answers its names from inside)`));
      targets = [];
    } else if (!found.length) {
      return { checks: [fail(`${host} is not in public DNS, so the engine can't find it: ${/\.ts\.net$/.test(host) ? 'is Funnel on? (sudo tailscale funnel status)' : 'add its DNS record (an A record to this machine\'s public IP)'}`)], line: parsed.line };
    } else {
      targets = found;
      checks.push(ok(`${host} is in public DNS (${[...new Set(found.map(row => `IPv${row.family}`))].join(' and ')})`));
    }
  }

  const families = targets.length ? [targets.find(row => row.family === 4), targets.find(row => row.family === 6)].filter((row): row is Resolved => Boolean(row)) : [undefined];
  const results: Check[][] = [];
  for (const to of families) {
    const where = `${base} over ${to ? `IPv${to.family}` : 'this machine\'s resolver'}`;
    results.push([healthOf(await probe.get(`${base}/health`, to), settings, where), v1Of(await probe.get(`${base}/v1/status`, to), where)]);
  }
  const working = results.filter(pair => pair.every(check => check.level === 'ok'));
  if (working.length === results.length) checks.push(...results.flat());
  else if (working.length) {
    checks.push(...working.flat());
    for (const pair of results.filter(item => !working.includes(item))) for (const check of pair) if (check.level !== 'ok') checks.push(warn(`${check.text} (the engine tries the other way too)`));
  } else if (engineReaches && results.flat().every(check => check.level === 'ok' || check.unreached)) {
    for (const check of results.flat()) checks.push(check.unreached ? warn(`${check.text}, but the engine's snapshots arrive, so it reaches this copy: only this machine can't reach its own address (a router that doesn't loop back)`) : check);
  } else {
    checks.push(...results.flat());
  }
  return { checks, line: parsed.line };
}

// ─── the engine ───────────────────────────────────────────────────────

export function engineChecks(settings: Settings, health: Health | null, followed: { traders: string[]; at: number } | null): Check[] {
  if (!health) return [];
  if (health.snapshotAgeSeconds === null) {
    // The state file keeps the last snapshot's follow list across restarts: a copy that took one before
    // is waiting for the next, not for its line.
    return [info(followed
      ? `no snapshot from the engine since this copy started (the last one came ${utcText(followed.at)}): one comes at least every 30 s, so run this again in a minute`
      : 'no snapshot from the engine yet: none comes until its owner adds your line')];
  }
  const checks: Check[] = [];
  const age = health.snapshotAgeSeconds;
  if (age > 90) checks.push(warn(`the engine's last snapshot came ${age} s ago (one comes every 30 s): if the engine's owner says it is running, see the log (journalctl --user -u trade-exec -e) for "request refused"`));
  else checks.push(ok(`the engine's last snapshot came ${age} s ago`));
  if (followed) {
    const mine = settings.traders.map(item => item.name);
    for (const trader of mine) {
      if (!followed.traders.includes(trader)) checks.push(warn(`the engine does not follow ${trader}: check the name with the engine's owner (it follows ${followed.traders.join(', ') || 'no one'})`));
    }
    if (mine.every(trader => followed.traders.includes(trader))) checks.push(ok(`the engine follows ${mine.length === 1 ? mine[0] : `all of ${mine.join(', ')}`}`));
  }
  return checks;
}

// ─── the report ───────────────────────────────────────────────────────

const MARK: Record<Level, string> = { ok: 'ok  ', warn: 'WARN', fail: 'FAIL', info: '    ' };

/**
 * The report, and the line when it may be sent: with nothing failed; or when the one thing that failed
 * is that this machine got no answer from its own address, which a home router that doesn't loop back
 * causes, with how to check it from a phone instead.
 */
export function render(sections: Section[], line: string | null): { text: string; failed: number } {
  const out: string[] = [];
  for (const section of sections.filter(item => item.checks.length)) {
    out.push('', section.title);
    for (const check of section.checks) out.push(`  ${MARK[check.level]}  ${check.text}`);
  }
  const all = sections.flatMap(section => section.checks);
  const failed = all.filter(check => check.level === 'fail').length;
  const blocking = all.filter(check => check.level === 'fail' && !check.unreached).length;
  const warned = all.filter(check => check.level === 'warn').length;
  out.push('');
  if (blocking) out.push(`Not ready: ${blocking} thing${blocking === 1 ? '' : 's'} to fix (FAIL above), then run pnpm ready again.`);
  else if (failed && line) {
    const [name, url] = [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)];
    out.push(
      'Everything else is ready, but this machine got no answer from its own address. Some home routers',
      'don\'t loop back to the machine behind them, so check it from outside: on your phone, with Wi-Fi off,',
      `open ${url}/health. If it shows "${name}", the address works: send this line to the engine's owner,`,
      '', `    ${line}`, '',
      'and run pnpm ready again once he has added it: the engine\'s snapshots arriving prove the address.',
    );
  } else if (line) out.push(`Ready${warned ? `, with ${warned} warning${warned === 1 ? '' : 's'} above to read` : ''}. Send this line to the engine's owner:`, '', `    ${line}`, '');
  else out.push('Nothing failed, but there is no address to send: set "publicUrl" in config.json.');
  return { text: out.join('\n'), failed };
}

// ─── the real world ───────────────────────────────────────────────────

const PUBLIC_DNS = ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888'];

function fetchError(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  const code = cause?.code ?? (error as { name?: string })?.name;
  const known: Record<string, string> = {
    ECONNREFUSED: 'connection refused', ENOTFOUND: 'no such host', EAI_AGAIN: 'DNS did not answer', ETIMEDOUT: 'timed out', UND_ERR_CONNECT_TIMEOUT: 'timed out connecting', TimeoutError: 'timed out',
    ERR_TLS_CERT_ALTNAME_INVALID: 'its TLS certificate is for another name', CERT_HAS_EXPIRED: 'its TLS certificate has expired', DEPTH_ZERO_SELF_SIGNED_CERT: 'its TLS certificate is self-signed',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its TLS certificate can\'t be verified', SELF_SIGNED_CERT_IN_CHAIN: 'its TLS certificate can\'t be verified',
  };
  return (code && known[code]) || cause?.message || (error instanceof Error ? error.message : String(error));
}

export const realProbe: Probe = {
  run: (command, args) => new Promise(resolve => {
    execFile(command, args, { timeout: 5_000 }, (error, stdout) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0;
      resolve({ code, stdout: String(stdout ?? '') });
    });
  }),

  async get(url, to) {
    // Its own dispatcher: the process may be pinned to `sourceAddress`, which can't reach 127.0.0.1 or an IPv4 address.
    const lookup = to
      ? (_host: string, options: dns.LookupOptions, callback: (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) =>
        (options.all ? callback(null, [{ address: to.address, family: to.family }]) : callback(null, to.address, to.family))
      : undefined;
    const dispatcher = new Agent({ connect: { timeout: 10_000, ...(lookup ? { lookup } : {}) } });
    try {
      const response = await undiciFetch(url, { dispatcher, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      const text = await response.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // not JSON
      }
      return { status: response.status, body };
    } catch (error) {
      return { error: fetchError(error) };
    } finally {
      await dispatcher.close();
    }
  },

  async resolvePublic(host) {
    const resolver = new Resolver({ timeout: 3_000, tries: 2 });
    resolver.setServers(PUBLIC_DNS);
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    const unanswered = (result: PromiseSettledResult<string[]>) => result.status === 'rejected' && ['ETIMEOUT', 'ECONNREFUSED', 'EREFUSED'].includes((result.reason as { code?: string }).code ?? '');
    if (unanswered(v4) && unanswered(v6)) return null;
    return [
      ...(v4.status === 'fulfilled' ? v4.value.map(address => ({ address, family: 4 as const })) : []),
      ...(v6.status === 'fulfilled' ? v6.value.map(address => ({ address, family: 6 as const })) : []),
    ];
  },

  routeSource: family => new Promise(resolve => {
    // Connecting a UDP socket only picks the route and the source address: nothing is sent.
    const socket = dgram.createSocket(family === 'ipv6' ? 'udp6' : 'udp4');
    socket.once('error', () => {
      socket.close();
      resolve(null);
    });
    socket.connect(443, family === 'ipv6' ? '2606:4700:4700::1111' : '1.1.1.1', () => {
      const { address } = socket.address();
      socket.close();
      resolve(address);
    });
  }),
};
