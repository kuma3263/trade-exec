/**
 * What this machine has proven, in one small JSON file beside the state files
 * (`~/.local/state/trade-exec/proofs.json`, mode 600): which exchange clients passed the exchange
 * suite here (`pnpm conformance`), and each trader's last key test (`pnpm verify`). Nothing in it is
 * secret: an account id only by its last four characters, never a key.
 *
 * Only BloFin's client has traded beside the engine: the owner's copy has run it on BloFin's demo
 * since 2026-12-10, and two weeks of that refined it (its factory says `trusted`). Every other client
 * has been run only against its fake, which is what we understood of the exchange from its documents.
 * So the service refuses to run on any other exchange, demo or live, until this machine holds a full
 * pass of the current suite (`SUITE_VERSION`) by this exact client code (`clientFingerprint`) on that
 * exchange itself (`provenProblem`). A change to the client's files needs a new pass.
 *
 * It stops a copy trading through a client nobody has tried on its exchange; it is no lock against
 * a person who edits the file or the code.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as z from 'zod/v4';
import { ConfigError, REPO_ROOT } from './env';
import { SUITE_VERSION } from './exchange/conformance';
import type { ExchangeFactory, Venue } from './exchange/types';

/** Where the proofs are kept: one file for the machine, whatever `stateFile` says. */
export const PROOFS_FILE = path.join(homedir(), '.local/state/trade-exec/proofs.json');

const EXCHANGES_DIR = path.join(REPO_ROOT, 'src/exchanges');

const suiteProof = z.object({
  exchange: z.string(),
  venue: z.enum(['demo', 'live']),
  suite: z.number().int(),
  fingerprint: z.string(),
  at: z.number(),
  trader: z.string(),
  account: z.string().nullable(),
  instId: z.string(),
});
export type SuiteProof = z.infer<typeof suiteProof>;

const keyTest = z.object({ at: z.number(), ok: z.boolean(), account: z.string().nullable(), detail: z.string() });
export type KeyTest = z.infer<typeof keyTest>;

const proofsSchema = z.object({
  /** By exchange name: its client's last full pass. */
  suites: z.record(z.string(), suiteProof).default({}),
  /** By `<exchange>-<mode>`, then trader: his sub-account's last key test. */
  keyTests: z.record(z.string(), z.record(z.string(), keyTest)).default({}),
});
export type Proofs = z.infer<typeof proofsSchema>;

/** The proofs kept, or none: a file that is missing or not what it should be proves nothing. */
export function readProofs(file: string = PROOFS_FILE): Proofs {
  if (!existsSync(file)) return { suites: {}, keyTests: {} };
  try {
    return proofsSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return { suites: {}, keyTests: {} };
  }
}

function writeProofs(file: string, proofs: Proofs): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(proofs, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
  chmodSync(file, 0o600);
}

/**
 * The exchange client's own code, as one hash: every file of `src/exchanges/<name>/` but its fake.
 * The rest of the service is the same for every exchange, and BloFin's two weeks stand for it.
 */
export function clientFingerprint(exchange: string, dir: string = EXCHANGES_DIR): string {
  const folder = path.join(dir, exchange);
  const hash = createHash('sha256');
  for (const name of readdirSync(folder).filter(file => file.endsWith('.ts') && file !== 'fake.ts').sort()) {
    hash.update(`${name}\0`).update(readFileSync(path.join(folder, name))).update('\0');
  }
  return hash.digest('hex');
}

export function recordSuite(proof: Omit<SuiteProof, 'suite' | 'fingerprint'>, file: string = PROOFS_FILE, fingerprint: string = clientFingerprint(proof.exchange)): SuiteProof {
  const proofs = readProofs(file);
  const kept: SuiteProof = { ...proof, suite: SUITE_VERSION, fingerprint };
  proofs.suites[proof.exchange] = kept;
  writeProofs(file, proofs);
  return kept;
}

export function recordKeyTests(exchange: string, mode: Venue, tests: Record<string, KeyTest>, file: string = PROOFS_FILE): void {
  const proofs = readProofs(file);
  proofs.keyTests[`${exchange}-${mode}`] = { ...(proofs.keyTests[`${exchange}-${mode}`] ?? {}), ...tests };
  writeProofs(file, proofs);
}

export function keyTestsFor(exchange: string, mode: Venue, file: string = PROOFS_FILE): Record<string, KeyTest> {
  return readProofs(file).keyTests[`${exchange}-${mode}`] ?? {};
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/** What to run for a pass, in the words of every message that asks for one: on demo, or on live where the exchange has none (MEXC). */
export function suiteCommand(factory: ExchangeFactory): string {
  return factory.hasDemo
    ? 'with "mode": "demo" in config.json and the service stopped, run pnpm conformance -- --trader <one of your traders> --yes (about 10 minutes on the smallest size, demo money; README, "Exchanges")'
    : `${factory.label} has no demo, so the suite runs on live: with "mode": "live" in config.json and the service stopped, run pnpm conformance -- --trader <one of your traders> --yes --live (about 10 minutes on the smallest size, a few taker fees in REAL MONEY; README, "Exchanges")`;
}

/**
 * Why the service may not run on this exchange yet, or null: a trusted client, dry mode (nothing
 * is sent), or a full pass of the current suite by this client's code, on demo or live.
 */
export function provenProblem(factory: ExchangeFactory, mode: 'dry' | Venue, file: string = PROOFS_FILE, fingerprint?: string): string | null {
  if (factory.trusted || mode === 'dry') return null;
  const proof = readProofs(file).suites[factory.name];
  const why = `${factory.label}'s client has only been run against a fake of ${factory.label}, not beside the engine as BloFin's has`;
  if (!proof) return `${why}: before the service trades on ${factory.label}, demo or live, it must pass the exchange suite on ${factory.label} itself, on this machine: ${suiteCommand(factory)}`;
  if (proof.suite < SUITE_VERSION) return `${factory.label}'s client passed an older exchange suite (version ${proof.suite}, ${day(proof.at)}); this one asks more (version ${SUITE_VERSION}): ${suiteCommand(factory)}`;
  if (proof.fingerprint !== (fingerprint ?? clientFingerprint(factory.name))) return `${factory.label}'s client has changed since it passed the exchange suite (${day(proof.at)}): ${suiteCommand(factory)}`;
  return null;
}

/**
 * The start's gate (`pnpm start`; `pnpm check` lists the same words beside the keys' problems): a ConfigError (exit 78, which systemd does not
 * restart: a person must run the suite) while the service may not run on this exchange; in dry mode,
 * where nothing is sent, the same words as a warning for later.
 */
export function refuseUnproven(factory: ExchangeFactory, mode: 'dry' | Venue, file: string = PROOFS_FILE, fingerprint?: string): string | null {
  const problem = provenProblem(factory, mode, file, fingerprint);
  if (problem) throw new ConfigError(problem);
  return mode === 'dry' ? provenProblem(factory, 'demo', file, fingerprint) : null;
}

/** "passed the exchange suite on demo, 2026-12-17 14:02 UTC (raizel's sub-account …1234)", for `pnpm ready`. */
export function proofText(proof: SuiteProof): string {
  return `passed the exchange suite on ${proof.venue}, ${day(proof.at)} (${proof.trader}'s sub-account${proof.account ? ` ${proof.account}` : ''}, ${proof.instId})`;
}

export { day as utcText };
