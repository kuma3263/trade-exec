/**
 * `pnpm keys`: the .env lines each trader needs, by name, and whether each is set. Never a value:
 * it reads only whether a variable holds something. So a person (or the agent helping them, which
 * never opens .env) knows which key goes with which trader, and that each line is filled.
 *
 * The traders are config.json's, or the ones after `--trader a,b` (to look a trader up before adding
 * him). The mode is config.json's when demo or live, else demo; `--live` or `--demo` picks one.
 */

import { keyVarNames } from './exchange/registry';
import type { ExchangeFactory, Venue } from './exchange/types';

export interface KeyLine {
  name: string;
  set: boolean;
}

export interface TraderKeys {
  trader: string;
  /** Shown after his name: his strategy and risk, when he is in config.json. */
  note?: string;
  lines: KeyLine[];
}

/** Each trader's key names in `mode`, and whether each holds anything (never what). */
export function keyLines(factory: ExchangeFactory, mode: Venue, traders: { name: string; note?: string }[], env: NodeJS.ProcessEnv = process.env): TraderKeys[] {
  return traders.map(trader => ({
    trader: trader.name,
    note: trader.note,
    lines: keyVarNames(factory, mode, trader.name).map(name => ({ name, set: Boolean(env[name]?.trim()) })),
  }));
}

/** What `pnpm keys` prints. */
export function renderKeys(factory: ExchangeFactory, mode: Venue, rows: TraderKeys[], why?: string): string {
  const width = Math.max(0, ...rows.flatMap(row => row.lines.map(line => line.name.length)));
  const out = [
    `${factory.label} ${mode} keys, in .env: one key per trader, made while logged in to that trader's own ${mode === 'demo' ? 'demo ' : ''}sub-account, Read and Trade only, bound to this machine's address.`,
  ];
  if (why) out.push(why);
  for (const row of rows) {
    out.push('', `${row.trader}${row.note ? ` (${row.note})` : ''}:`);
    for (const line of row.lines) out.push(`  ${line.name.padEnd(width)}  ${line.set ? 'set' : 'NOT SET'}`);
  }
  const unset = rows.flatMap(row => row.lines.filter(line => !line.set));
  out.push('');
  if (!unset.length) {
    out.push(`Every line is set. ${mode === 'live' ? '' : '"pnpm check" tells whether the exchange takes each key.'}`.trim());
  } else {
    out.push(`${unset.length} not set. Open .env in a text editor on this machine and type each value after its name's "=" (add the line if .env has none; never paste a key into a chat):`);
    out.push('', ...unset.map(line => `${line.name}=`));
  }
  return out.join('\n');
}
