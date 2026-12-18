import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../env';
import { keyVarNames } from '../exchange/registry';
import { blofin } from '../exchanges/blofin';
import { bybit } from '../exchanges/bybit';
import { keyLines, renderKeys } from '../keys';

const readme = readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
const envExample = readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');

/** README's "The traders and their keys" table: each trader and the names in his row. */
function readmeTable(): Map<string, string[]> {
  const section = readme.split('\n## The traders and their keys\n')[1]?.split('\n## ')[0] ?? '';
  const rows = new Map<string, string[]>();
  for (const line of section.split('\n')) {
    const match = /^\| `([a-z0-9-]+)` \|(.*)\|$/.exec(line);
    if (match) rows.set(match[1]!, [...match[2]!.matchAll(/`([A-Z0-9_]+)`/g)].map(found => found[1]!));
  }
  return rows;
}

/** The variable names .env.example lists, in order. */
const exampleNames = (): string[] => envExample.split('\n').filter(line => /^[A-Z0-9_]+=$/.test(line)).map(line => line.slice(0, -1));

describe('which key goes with which trader', () => {
  it('lists every followed trader in the README with the names the copy reads, and the same lines in .env.example', () => {
    const table = readmeTable();
    expect(table.size).toBeGreaterThanOrEqual(10);
    const listed = new Set(exampleNames());
    for (const [trader, names] of table) {
      const wanted = [...keyVarNames(blofin, 'demo', trader), ...keyVarNames(blofin, 'live', trader)];
      expect(names, trader).toEqual(wanted);
      for (const name of wanted) expect(listed.has(name), `${name} in .env.example`).toBe(true);
    }
    // And .env.example names no BloFin trader the README doesn't.
    const inExample = new Set(exampleNames().filter(name => name.startsWith('BLOFIN_')).map(name => /^BLOFIN_(?:DEMO|LIVE)_(.+)_API_/.exec(name)![1]));
    expect([...inExample].sort()).toEqual([...table.keys()].map(trader => trader.toUpperCase().replace(/[^A-Z0-9]/g, '_')).sort());
  });

  it('says which lines are set and which are not, and never prints a value', () => {
    const env = { BLOFIN_DEMO_TRADER_PHANTOM_API_KEY: 'k-value-1', BLOFIN_DEMO_TRADER_PHANTOM_API_SECRET: '  ', BLOFIN_DEMO_TRADER_PHANTOM_API_PASSPHRASE: 'p-value-2' };
    const rows = keyLines(blofin, 'demo', [{ name: 'trader-phantom', note: 'copy-him' }, { name: 'raizel' }], env);
    expect(rows[0]!.lines).toEqual([
      { name: 'BLOFIN_DEMO_TRADER_PHANTOM_API_KEY', set: true },
      { name: 'BLOFIN_DEMO_TRADER_PHANTOM_API_SECRET', set: false },
      { name: 'BLOFIN_DEMO_TRADER_PHANTOM_API_PASSPHRASE', set: true },
    ]);
    const text = renderKeys(blofin, 'demo', rows);
    expect(text).toContain('trader-phantom (copy-him):');
    expect(text).toMatch(/BLOFIN_DEMO_TRADER_PHANTOM_API_SECRET\s+NOT SET/);
    expect(text).toContain('4 not set.');
    expect(text).toContain('\nBLOFIN_DEMO_RAIZEL_API_PASSPHRASE=');
    for (const secret of ['k-value-1', 'p-value-2']) expect(text).not.toContain(secret);
  });

  it('names each exchange\'s own lines: Bybit has no passphrase', () => {
    const rows = keyLines(bybit, 'live', [{ name: 'ryukxbt' }], { BYBIT_LIVE_RYUKXBT_API_KEY: 'x', BYBIT_LIVE_RYUKXBT_API_SECRET: 'y' });
    expect(rows[0]!.lines.map(line => line.name)).toEqual(['BYBIT_LIVE_RYUKXBT_API_KEY', 'BYBIT_LIVE_RYUKXBT_API_SECRET']);
    expect(renderKeys(bybit, 'live', rows)).toContain('Every line is set.');
  });
});
