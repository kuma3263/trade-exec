import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUITE_VERSION } from '../exchange/conformance';
import { blofin } from '../exchanges/blofin';
import { bybit } from '../exchanges/bybit';
import { mexc } from '../exchanges/mexc';
import { ConfigError, EX_CONFIG } from '../env';
import { clientFingerprint, keyTestsFor, provenProblem, readProofs, recordKeyTests, recordSuite, refuseUnproven } from '../proofs';

const scratch = () => mkdtempSync(path.join(tmpdir(), 'trade-exec-proofs-'));
const pass = { exchange: 'bybit', venue: 'demo' as const, at: Date.UTC(2026, 11, 17, 14, 2), trader: 'raizel', account: '…1234', instId: 'BTC-USDT' };

describe('what this machine has proven', () => {
  it('lets BloFin\'s client run without a pass, and nothing in dry mode, but no other client on demo or live until it passes here', () => {
    const file = path.join(scratch(), 'proofs.json');
    expect(provenProblem(blofin, 'live', file)).toBeNull();
    expect(provenProblem(bybit, 'dry', file)).toBeNull();
    expect(provenProblem(bybit, 'demo', file)).toMatch(/Bybit's client has only been run against a fake of Bybit.*pnpm conformance -- --trader <one of your traders> --yes/);
    expect(provenProblem(bybit, 'live', file)).toMatch(/before the service trades on Bybit, demo or live/);
    // An exchange with no demo is told to run it on live, with --live and real money.
    expect(provenProblem(mexc, 'live', file)).toMatch(/MEXC has no demo, so the suite runs on live: .*pnpm conformance -- --trader <one of your traders> --yes --live .*REAL MONEY/);
    expect(provenProblem(mexc, 'live', file)).not.toMatch(/"mode": "demo"/);

    recordSuite(pass, file, 'abc');
    expect(provenProblem(bybit, 'demo', file, 'abc')).toBeNull();
    expect(provenProblem(bybit, 'live', file, 'abc')).toBeNull();
    // The client's code changed since: a new pass.
    expect(provenProblem(bybit, 'live', file, 'def')).toMatch(/has changed since it passed the exchange suite \(2026-12-17 14:02 UTC\)/);
  });

  it('stops the start for a person to fix (exit 78), and only warns in dry mode', () => {
    const file = path.join(scratch(), 'proofs.json');
    let thrown: unknown = null;
    try {
      refuseUnproven(bybit, 'demo', file);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect(EX_CONFIG).toBe(78);
    expect(() => refuseUnproven(bybit, 'live', file)).toThrow(/pnpm conformance/);
    expect(refuseUnproven(bybit, 'dry', file)).toMatch(/before the service trades on Bybit/);
    expect(refuseUnproven(blofin, 'live', file)).toBeNull();
    expect(refuseUnproven(blofin, 'dry', file)).toBeNull();
    recordSuite(pass, file, 'abc');
    expect(refuseUnproven(bybit, 'live', file, 'abc')).toBeNull();
    expect(refuseUnproven(bybit, 'dry', file, 'abc')).toBeNull();
  });

  it('asks for a new pass when the suite asks more than the one that was passed', () => {
    const file = path.join(scratch(), 'proofs.json');
    recordSuite(pass, file, 'abc');
    const kept = JSON.parse(readFileSync(file, 'utf8'));
    kept.suites.bybit.suite = SUITE_VERSION - 1;
    writeFileSync(file, JSON.stringify(kept));
    expect(provenProblem(bybit, 'demo', file, 'abc')).toMatch(/passed an older exchange suite \(version 1, .*\); this one asks more \(version 2\)/);
  });

  it('keeps the file to its owner, and takes a broken one for no proof at all', () => {
    const dir = scratch();
    const file = path.join(dir, 'state', 'proofs.json');
    recordSuite(pass, file, 'abc');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readProofs(file).suites.bybit).toMatchObject({ trader: 'raizel', account: '…1234', suite: SUITE_VERSION, fingerprint: 'abc' });
    writeFileSync(file, '{ not json');
    expect(readProofs(file)).toEqual({ suites: {}, keyTests: {} });
    expect(provenProblem(bybit, 'demo', file, 'abc')).toMatch(/only been run against a fake/);
  });

  it('keeps each trader\'s last key test per exchange and mode', () => {
    const file = path.join(scratch(), 'proofs.json');
    recordKeyTests('blofin', 'demo', { raizel: { at: 1, ok: true, account: '…1234', detail: 'passed' } }, file);
    recordKeyTests('blofin', 'demo', { ryukxbt: { at: 2, ok: false, account: '…5678', detail: 'the key is read-only' } }, file);
    recordKeyTests('blofin', 'live', { raizel: { at: 3, ok: true, account: '…9999', detail: 'passed' } }, file);
    expect(Object.keys(keyTestsFor('blofin', 'demo', file))).toEqual(['raizel', 'ryukxbt']);
    expect(keyTestsFor('blofin', 'live', file).raizel.account).toBe('…9999');
    expect(keyTestsFor('bybit', 'demo', file)).toEqual({});
  });

  it('fingerprints a client by its own files, never its fake', () => {
    const dir = scratch();
    mkdirSync(path.join(dir, 'acme'));
    writeFileSync(path.join(dir, 'acme', 'client.ts'), 'export const a = 1;');
    writeFileSync(path.join(dir, 'acme', 'index.ts'), 'export {};');
    writeFileSync(path.join(dir, 'acme', 'fake.ts'), 'export const fake = 1;');
    const first = clientFingerprint('acme', dir);
    writeFileSync(path.join(dir, 'acme', 'fake.ts'), 'export const fake = 2;');
    expect(clientFingerprint('acme', dir)).toBe(first);
    writeFileSync(path.join(dir, 'acme', 'client.ts'), 'export const a = 2;');
    expect(clientFingerprint('acme', dir)).not.toBe(first);
    // The real clients: each its own.
    expect(clientFingerprint('bybit')).not.toBe(clientFingerprint('blofin'));
  });
});
