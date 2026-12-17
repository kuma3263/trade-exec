/**
 * The secrets: only the exchange keys, in the repo's .env (or the environment), read by name. An
 * error names the variable that is missing, never a value. Every other setting is in the JSON
 * config (`config.ts`, `config.example.json`).
 *
 * Per trader and mode, that sub-account's own key, named by the exchange
 * (`<PREFIX>_<MODE>_<TRADER>_API_<PART>`: BLOFIN_LIVE_TRADER_PHANTOM_API_KEY, _API_SECRET,
 * _API_PASSPHRASE; MODE is LIVE or DEMO, TRADER upper-cased with other characters as `_`). Made on
 * the exchange while logged in to that sub-account: Read and Trade only, never Transfer or Withdraw,
 * bound to this machine's IP. `.env.example` lists them.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';

/** The exit code of a setting or a sub-account that is wrong: no restart helps (systemd's RestartPreventExitStatus). */
export const EX_CONFIG = 78;

/** Something only a person can fix: the copy stops with EX_CONFIG. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** The most traders one copy follows. */
export const MAX_TRADERS = 32;

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadEnvFile(): void {
  config({ path: path.join(REPO_ROOT, '.env'), quiet: true });
}

/**
 * Variables that were settings before they moved to the JSON config, or the engine's own secret:
 * named so a person moves them, never read. Only names, never a value.
 */
export function leftoverVariables(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(env).filter(name => name.startsWith('EXEC_') && env[name] !== undefined).sort();
}
