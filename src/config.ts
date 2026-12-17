/**
 * The settings: one JSON file, `config.json` in the repo (or `--config <path>`), checked here before
 * anything starts. `config.example.json` shows every field. Nothing in it is a secret: the exchange
 * keys are in .env (`env.ts`), and .env holds nothing else.
 *
 * - `traders`: the traders this copy follows, each with the strategy his sub-account copies, at
 *   most 32, each one the engine follows. Every one needs his own sub-account and its key in .env,
 *   or the copy does not start (`preflight.ts`). Strategies (`STRATEGIES`): `one-r-and-out` (all
 *   out at 1R) or `copy-him` (copy the trader exactly). And `riskPercent` (required, no default,
 *   above 0 and at most `MAX_RISK_PERCENT`): the copy sizes each trade itself (`sizing.ts`) so that
 *   a full-size trade of his (his 1R) risks this % of his sub-account's equity at its stop, and his
 *   share of it when he types one: at 3, his "risking 0.5R" risks 1.5% (the owner's asks of
 *   2026-12-17, which replaced the day's `riskMultiple`, a multiple of a fixed 1%).
 * - `mode`: `dry` (a fake exchange in this process, the exchange's public prices, no key; the
 *   default), `demo` (the exchange's demo or testnet) or `live` (real money; also needs the `--live`
 *   flag on the command line).
 * - `exchange`: the exchange (`src/exchange/registry.ts`), `blofin` by default.
 * - `enginePublicKey`: the engine's Ed25519 public key (base64), which every snapshot must be signed
 *   with. Not a secret: the engine's owner sends it.
 * - `name`: this copy's name in its answers and the engine's alerts (default: the host name).
 * - `publicUrl`: the HTTPS address the engine reaches this copy at (`https://alice-pc.tail1234.ts.net`),
 *   or null. Only `pnpm ready` reads it: it checks the address from outside, and prints the
 *   `name=address` line to send the engine's owner.
 * - `stateFile`: the small JSON file this copy keeps (`store.ts`); default
 *   ~/.local/state/trade-exec/<exchange>-<mode>.json, or memory only in dry mode. A relative path is
 *   from the config file's folder.
 * - `ipFamily`: `ipv6` (the default, the owner's choice of 2026-12-12) or `ipv4`, the address every
 *   connection to the exchange leaves from (`net.ts`): the one each key must be bound to.
 * - `sourceAddress`: the one address of that family every connection leaves from (`net.ts`), or null
 *   (the default) for whichever the machine picks. On a home network, the machine's stable address, so
 *   a router that hands out a new one doesn't get the keys refused (2026-12-15).
 * - `host`, `port`, and the timing and limits of the orders (README, "Settings").
 *
 * Every problem is named at once, as a ConfigError (exit 78: systemd does not restart it).
 */

import type { KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import * as z from 'zod/v4';
import { publicKeyFrom } from './auth';
import { STRATEGIES, traderName, type StrategyName } from './contract';
import { d, plain, type Dec } from './decimal';
import { ConfigError, leftoverVariables, MAX_TRADERS, REPO_ROOT } from './env';
import { EXCHANGES } from './exchange/registry';
import { IP_FAMILIES, type IpFamily } from './net';

/** Where the settings are unless `--config` says otherwise. */
export const DEFAULT_CONFIG = path.join(REPO_ROOT, 'config.json');

const strategyList = Object.entries(STRATEGIES).map(([name, what]) => `${name} (${what})`).join(' or ');

const seconds = (min: number, max: number, fallback: number) => z.number().int().min(min).max(max).default(fallback);
const share = (min: number, max: number, fallback: number) => z.number().min(min).max(max).default(fallback);

/** ", risking 3% a full-size trade" after a trader's strategy. */
export const riskText = (percent: Dec): string => `, risking ${plain(percent)}% a full-size trade`;

/** The most `riskPercent` takes: 30% of the sub-account's equity at the stop of one full-size trade (the owner's choice, 2026-12-17). */
export const MAX_RISK_PERCENT = 30;

// `riskPercent` is required: optional here only so a missing one is named in words below, not as zod's type error.
const traderSchema = z.object({ name: z.string(), strategy: z.string(), riskPercent: z.number().optional() }).strict();

const configSchema = z.object({
  traders: z.array(traderSchema, { error: 'not set: the traders this copy follows, each with his strategy ([{ "name": "raizel", "strategy": "one-r-and-out" }])' }),
  mode: z.enum(['dry', 'demo', 'live']).default('dry'),
  exchange: z.string().trim().default('blofin'),
  enginePublicKey: z.string({ error: 'not set: the engine\'s Ed25519 public key, from the engine\'s owner (`npm run exec:keygen` in localLambdas prints it)' }),
  name: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/, 'letters, digits, ".", "_" and "-", at most 40').optional(),
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(8797),
  publicUrl: z.string().trim().nullable().default(null),
  stateFile: z.string().nullable().default(null),
  ipFamily: z.enum(IP_FAMILIES).default('ipv6'),
  sourceAddress: z.string().trim().nullable().default(null),
  reconcileSeconds: seconds(3, 300, 10),
  snapshotStaleSeconds: seconds(30, 3600, 90),
  maxEntryAgeSeconds: seconds(10, 3600, 300),
  maxMarginShare: z.number().gt(0).max(1).default(0.5),
  closeJoinSeconds: seconds(0, 600, 30),
  crossCap: share(0.0001, 0.05, 0.003),
  entryChaseSeconds: seconds(0, 3600, 60),
  entryChaseMax: share(0.0001, 0.05, 0.002),
  dryEquity: z.number().positive().default(1000),
}).strict();

/** The old .env names of what is in the config now, for the message that asks to move them. */
const MOVED: Record<string, string> = {
  EXEC_TRADERS: 'traders', EXEC_STRATEGY: 'traders[].strategy', EXEC_MODE: 'mode', EXEC_EXCHANGE: 'exchange',
  EXEC_ENGINE_PUBLIC_KEY: 'enginePublicKey', EXEC_NAME: 'name', EXEC_HOST: 'host', EXEC_PORT: 'port', EXEC_STATE_FILE: 'stateFile',
  EXEC_RECONCILE_SECONDS: 'reconcileSeconds', EXEC_SNAPSHOT_STALE_SECONDS: 'snapshotStaleSeconds', EXEC_MAX_ENTRY_AGE_SECONDS: 'maxEntryAgeSeconds',
  EXEC_MAX_MARGIN_SHARE: 'maxMarginShare', EXEC_CLOSE_JOIN_SECONDS: 'closeJoinSeconds', EXEC_CROSS_CAP: 'crossCap',
  EXEC_ENTRY_CHASE_SECONDS: 'entryChaseSeconds', EXEC_ENTRY_CHASE_MAX: 'entryChaseMax', EXEC_DRY_EQUITY: 'dryEquity',
};

export interface TraderSetting {
  name: string;
  /** The engine's book his sub-account copies. */
  strategy: StrategyName;
  /** The % of his sub-account's equity a full-size trade of his (his 1R) risks at its stop (`sizing.ts`). */
  riskPercent: Dec;
}

export interface Settings {
  /** The file read, or null for settings given in code (the tests). */
  file: string | null;
  mode: 'dry' | 'demo' | 'live';
  exchange: string;
  traders: TraderSetting[];
  publicKey: KeyObject;
  host: string;
  port: number;
  reconcileMs: number;
  maxEntryAgeMs: number;
  maxMarginShare: Dec;
  closeJoinMs: number;
  entryChaseMs: number;
  entryChaseMax: Dec;
  crossCap: Dec;
  dryEquity: string;
  snapshotStaleMs: number;
  name: string;
  /** The HTTPS address the engine reaches this copy at, for `pnpm ready` only (the service never reads it). */
  publicUrl: string | null;
  /** Null: memory only (dry mode without `stateFile`). */
  stateFile: string | null;
  /** The address family every connection leaves by (`net.ts`). */
  ipFamily: IpFamily;
  /** The one address of that family every connection leaves from (`net.ts`), or null for any. */
  sourceAddress: string | null;
}

export const traderNames = (settings: Pick<Settings, 'traders'>): string[] => settings.traders.map(trader => trader.name);

/** The config file as JSON, or a ConfigError that says what to do. */
export function readConfig(file: string = DEFAULT_CONFIG): unknown {
  if (!existsSync(file)) throw new ConfigError(`no settings: ${file} does not exist. Copy config.example.json to config.json and fill it in (README, "Settings")`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ConfigError(`${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Reads `config.json` (or `file`) and checks it, with .env already loaded: every problem at once. */
export const loadConfig = (file: string = DEFAULT_CONFIG, env: NodeJS.ProcessEnv = process.env): Settings => loadSettings(readConfig(file), { file, env });

/** Checks the settings: every problem at once, as a ConfigError. */
export function loadSettings(raw: unknown, { file = null, env = process.env }: { file?: string | null; env?: NodeJS.ProcessEnv } = {}): Settings {
  const parsed = configSchema.safeParse(raw);
  const problems = parsed.success ? [] : parsed.error.issues.map(issue => `${issue.path.length ? issue.path.join('.') : 'the config'}: ${issue.message}`);

  const left = leftoverVariables(env);
  if (left.includes('EXEC_SIGNING_KEY')) problems.push('EXEC_SIGNING_KEY is set in .env or the environment: it is the engine\'s private key and belongs only in localLambdas\' .env. Delete it here');
  const moved = left.filter(name => name !== 'EXEC_SIGNING_KEY');
  if (moved.length) {
    problems.push(`.env or the environment still sets ${moved.join(', ')}: .env holds only the exchange keys now. Put ${moved.length === 1 ? 'it' : 'each'} in the config instead (${moved.map(name => MOVED[name] ? `"${MOVED[name]}"` : `${name}: no such setting`).join(', ')}; \`pnpm config-from-env\` writes a config.json from them) and delete ${moved.length === 1 ? 'it' : 'them'} from .env`);
  }

  const traders: TraderSetting[] = [];
  if (parsed.success) {
    const list = parsed.data.traders;
    if (!list.length) problems.push('traders: names no trader: the traders this copy follows, each with his own sub-account and strategy');
    if (list.length > MAX_TRADERS) problems.push(`traders: ${list.length} traders, at most ${MAX_TRADERS} in one copy`);
    list.forEach((trader, i) => {
      const name = trader.name.trim();
      const where = `traders[${i}]${name ? ` (${name})` : ''}`;
      if (!traderName.safeParse(name).success) problems.push(`${where}: "${trader.name}" is not a trader name (lower case as the engine writes it: letters, digits, - and _)`);
      if (!(trader.strategy in STRATEGIES)) problems.push(`${where}: strategy "${trader.strategy}" must be ${strategyList}`);
      const percent = trader.riskPercent;
      const what = `the % of his sub-account a full-size trade of his risks at its stop (1 risks 1%; his "0.5R" then risks 0.5%)`;
      if (percent === undefined) problems.push(`${where}: riskPercent is missing: ${what}`);
      else if (!(percent > 0 && percent <= MAX_RISK_PERCENT)) problems.push(`${where}: riskPercent ${percent} must be above 0 and at most ${MAX_RISK_PERCENT}: ${what}`);
      traders.push({ name, strategy: trader.strategy as StrategyName, riskPercent: d(String(percent ?? 1)) });
    });
    const names = traders.map(trader => trader.name);
    const twice = [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];
    if (twice.length) problems.push(`traders: ${twice.join(', ')} named twice (one sub-account follows one strategy)`);
  }

  let publicKey: KeyObject | null = null;
  if (parsed.success) {
    try {
      publicKey = publicKeyFrom(parsed.data.enginePublicKey);
    } catch (error) {
      problems.push(`enginePublicKey: ${parsed.data.enginePublicKey.trim() ? `not an Ed25519 public key (${error instanceof Error ? error.message : String(error)})` : 'empty: the engine\'s owner sends it (`npm run exec:keygen` in localLambdas prints it)'}`);
    }
  }

  const source = parsed.success ? parsed.data.sourceAddress || null : null;
  if (parsed.success && source) {
    const version = net.isIP(source);
    const wanted = parsed.data.ipFamily === 'ipv6' ? 6 : 4;
    if (!version) problems.push(`sourceAddress: "${source}" is not an IP address`);
    else if (version !== wanted) problems.push(`sourceAddress: ${source} is an IPv${version} address, but ipFamily is ${parsed.data.ipFamily}`);
    else if (source.includes('%') || /^fe80:/i.test(source)) problems.push(`sourceAddress: ${source} is a link-local address, which can't reach the exchange: use the machine's global one`);
  }

  const exchange = parsed.success ? parsed.data.exchange : 'blofin';
  if (!(exchange in EXCHANGES)) problems.push(`exchange: no exchange "${exchange}" (there is ${Object.keys(EXCHANGES).join(', ')}; AGENTS.md says how to add one)`);
  else if (parsed.success && parsed.data.mode === 'demo' && !EXCHANGES[exchange].hasDemo) problems.push(`mode: ${EXCHANGES[exchange].label} has no demo environment`);

  if (!parsed.success || problems.length || !publicKey) throw new ConfigError(`bad settings${file ? ` in ${file}` : ''}:\n  - ${problems.join('\n  - ')}`);
  const s = parsed.data;
  return {
    file, mode: s.mode, exchange, traders, publicKey, host: s.host, port: s.port,
    reconcileMs: s.reconcileSeconds * 1000, maxEntryAgeMs: s.maxEntryAgeSeconds * 1000, maxMarginShare: d(String(s.maxMarginShare)),
    closeJoinMs: s.closeJoinSeconds * 1000, entryChaseMs: s.entryChaseSeconds * 1000, entryChaseMax: d(String(s.entryChaseMax)), crossCap: d(String(s.crossCap)),
    dryEquity: String(s.dryEquity), snapshotStaleMs: s.snapshotStaleSeconds * 1000,
    name: s.name ?? hostname().split('.')[0].replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40),
    publicUrl: s.publicUrl || null,
    stateFile: stateFileOf(s.stateFile, s.mode, exchange, file),
    ipFamily: s.ipFamily,
    sourceAddress: source,
  };
}

/**
 * A config from the settings an older copy kept in .env (`pnpm config-from-env`): each `EXEC_…`
 * setting set there, under its field, `EXEC_STRATEGY` as every trader's strategy and a `riskPercent`
 * of 1 (about what an older copy risked: the paper's 1%, scaled to its sub-account). Never a key:
 * only the names in `MOVED` are read. Returns the config and the variables it took.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): { config: Record<string, unknown>; used: string[] } {
  const value = (name: string) => env[name]?.trim() || undefined;
  const number = (name: string) => {
    const text = value(name);
    return text === undefined ? undefined : Number.isFinite(Number(text)) ? Number(text) : text;
  };
  const strategy = value('EXEC_STRATEGY') ?? '';
  const config: Record<string, unknown> = {
    name: value('EXEC_NAME'),
    mode: value('EXEC_MODE'),
    exchange: value('EXEC_EXCHANGE'),
    enginePublicKey: value('EXEC_ENGINE_PUBLIC_KEY') ?? '',
    traders: (value('EXEC_TRADERS') ?? '').split(',').map(name => name.trim()).filter(Boolean).map(name => ({ name, strategy, riskPercent: 1 })),
    host: value('EXEC_HOST'),
    port: number('EXEC_PORT'),
    stateFile: value('EXEC_STATE_FILE') ?? null,
    reconcileSeconds: number('EXEC_RECONCILE_SECONDS'),
    snapshotStaleSeconds: number('EXEC_SNAPSHOT_STALE_SECONDS'),
    maxEntryAgeSeconds: number('EXEC_MAX_ENTRY_AGE_SECONDS'),
    maxMarginShare: number('EXEC_MAX_MARGIN_SHARE'),
    closeJoinSeconds: number('EXEC_CLOSE_JOIN_SECONDS'),
    crossCap: number('EXEC_CROSS_CAP'),
    entryChaseSeconds: number('EXEC_ENTRY_CHASE_SECONDS'),
    entryChaseMax: number('EXEC_ENTRY_CHASE_MAX'),
    dryEquity: number('EXEC_DRY_EQUITY'),
  };
  for (const [field, set] of Object.entries(config)) if (set === undefined) delete config[field];
  return { config, used: Object.keys(MOVED).filter(name => env[name] !== undefined).sort() };
}

function stateFileOf(setting: string | null, mode: Settings['mode'], exchange: string, file: string | null): string | null {
  const given = setting?.trim();
  if (!given) return mode === 'dry' ? null : path.join(homedir(), '.local/state/trade-exec', `${exchange}-${mode}.json`);
  const expanded = given.startsWith('~/') ? path.join(homedir(), given.slice(2)) : given;
  return path.resolve(file ? path.dirname(file) : process.cwd(), expanded);
}
