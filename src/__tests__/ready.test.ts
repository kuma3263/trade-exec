import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { describe, expect, it } from 'vitest';
import { publicKeyOf } from '../auth';
import { loadSettings, type Settings } from '../config';
import { blofin } from '../exchanges/blofin';
import { bybit } from '../exchanges/bybit';
import type { PreflightResult } from '../preflight';
import { readProofs, recordSuite } from '../proofs';
import {
  addressChecks, type Check, engineChecks, engineLine, type Got, type Health, keyChecks, localChecks, machineChecks, parseIpAddr, type Probe,
  publicChecks, realProbe, render, type Resolved, settingsChecks,
} from '../ready';
import { createApp } from '../server';
import { world } from './helpers';

const ENGINE_KEY = publicKeyOf(generateKeyPairSync('ed25519').privateKey);

const settingsOf = (over: Record<string, unknown> = {}): Settings => loadSettings({
  name: 'alice', mode: 'demo', enginePublicKey: ENGINE_KEY, traders: [{ name: 'raizel', strategy: 'one-r-and-out', riskPercent: 1 }, { name: 'ryukxbt', strategy: 'copy-him', riskPercent: 1 }], ...over,
}, { env: {} });

/** The world outside, as each test says it is: commands by their whole line, pages by `<family>:<url>` (or the url alone). */
function probe(world: { commands?: Record<string, { code: number | null; stdout: string }>; pages?: Record<string, Got>; dns?: Record<string, Resolved[] | null>; source?: string | null } = {}): Probe & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    run: async (command, args) => world.commands?.[[command, ...args].join(' ')] ?? { code: null, stdout: '' },
    get: async (url, to) => {
      asked.push(to ? `${to.family}:${url}` : url);
      return world.pages?.[to ? `${to.family}:${url}` : url] ?? world.pages?.[url] ?? { error: 'connection refused' };
    },
    resolvePublic: async host => world.dns?.[host] ?? [],
    routeSource: async () => world.source ?? null,
  };
}

const health = (over: Partial<Health> = {}): Got => ({ status: 200, body: { ok: true, mode: 'demo', name: 'alice', accounts: 2, stale: 0, snapshotAgeSeconds: null, ...over } });
const refusedUnsigned: Got = { status: 401, body: { error: 'not signed' } };
const levels = (checks: Check[]) => checks.map(check => check.level);
const texts = (checks: Check[]) => checks.map(check => check.text).join('\n');

/** `ip -j -6 addr show scope global` on a home machine: the router's DHCPv6 /128, the stable /64, a temporary one (documentation addresses). */
const HOME_V6 = JSON.stringify([{
  ifname: 'wlan0',
  addr_info: [
    { family: 'inet6', local: '2001:db8:1:2::1f0', prefixlen: 128, scope: 'global', dynamic: true, noprefixroute: true, valid_life_time: 107846, preferred_life_time: 107846 },
    { family: 'inet6', local: '2001:db8:1:2:a1b2:c3d4:e5f6:a7b8', prefixlen: 64, scope: 'global', dynamic: true, noprefixroute: true, valid_life_time: 172800, preferred_life_time: 172800 },
    { family: 'inet6', local: '2001:db8:1:2:9999:8888:7777:6666', prefixlen: 64, scope: 'global', temporary: true, dynamic: true, valid_life_time: 86400, preferred_life_time: 14400 },
    {},
  ],
}]);
const ipv6 = (json: string) => ({ 'ip -j -6 addr show scope global': { code: 0, stdout: json } });

describe('the line for the engine', () => {
  it('is written to the engine\'s own rules, and says what it would refuse', () => {
    expect(engineLine('alice', 'https://alice-pc.tail1234.ts.net/')).toMatchObject({ line: 'alice=https://alice-pc.tail1234.ts.net' });
    expect(engineLine('alice', 'http://127.0.0.1:8797')).toMatchObject({ line: 'alice=http://127.0.0.1:8797' });
    expect(engineLine('alice', 'http://alice-pc.example.com')).toMatchObject({ problem: expect.stringMatching(/must be https/) });
    expect(engineLine('alice', 'https://a.example.com/x,y')).toMatchObject({ problem: expect.stringMatching(/comma/) });
    expect(engineLine('alice', 'https://a.example.com?x=1')).toMatchObject({ problem: expect.stringMatching(/no login, query or fragment/) });
    expect(engineLine('alice', 'https://bob:pw@a.example.com')).toMatchObject({ problem: expect.stringMatching(/no login/) });
    expect(engineLine('alice pc', 'https://a.example.com')).toMatchObject({ problem: expect.stringMatching(/not one the engine takes/) });
    expect(engineLine('alice', 'a.example.com')).toMatchObject({ problem: expect.stringMatching(/not an address/) });
  });
});

describe('the address the exchange sees', () => {
  it('reads every flag of `ip -j`', () => {
    expect(parseIpAddr(HOME_V6, 'ipv6')).toEqual([
      { address: '2001:db8:1:2::1f0', prefix: 128, temporary: false, deprecated: false },
      { address: '2001:db8:1:2:a1b2:c3d4:e5f6:a7b8', prefix: 64, temporary: false, deprecated: false },
      { address: '2001:db8:1:2:9999:8888:7777:6666', prefix: 64, temporary: true, deprecated: false },
    ]);
  });

  it('passes the stable address when sourceAddress names it, written any way', async () => {
    const checks = await addressChecks(settingsOf({ sourceAddress: '2001:db8:1:2:a1b2:c3d4:e5f6:a7b8' }), probe({ commands: ipv6(HOME_V6) }));
    expect(levels(checks)).toEqual(['ok']);
    expect(texts(checks)).toMatch(/sourceAddress.*stable address \(\/64, not temporary\)/);
    const long = await addressChecks(settingsOf({ sourceAddress: '2001:0db8:0001:0002:a1b2:c3d4:e5f6:a7b8' }), probe({ commands: ipv6(HOME_V6) }));
    expect(levels(long)).toEqual(['ok']);
  });

  it('fails a temporary or missing sourceAddress, and warns of a DHCPv6 one, naming the stable address', async () => {
    const temporary = await addressChecks(settingsOf({ sourceAddress: '2001:db8:1:2:9999:8888:7777:6666' }), probe({ commands: ipv6(HOME_V6) }));
    expect(levels(temporary)).toEqual(['fail']);
    expect(texts(temporary)).toMatch(/temporary address.*"sourceAddress": "2001:db8:1:2:a1b2:c3d4:e5f6:a7b8"/);
    const gone = await addressChecks(settingsOf({ sourceAddress: '2001:db8:9:9::1' }), probe({ commands: ipv6(HOME_V6) }));
    expect(levels(gone)).toEqual(['fail']);
    expect(texts(gone)).toMatch(/is not on this machine/);
    const dhcp = await addressChecks(settingsOf({ sourceAddress: '2001:db8:1:2::1f0' }), probe({ commands: ipv6(HOME_V6) }));
    expect(levels(dhcp)).toEqual(['warn']);
    expect(texts(dhcp)).toMatch(/DHCPv6.*the stable one is 2001:db8:1:2:a1b2:c3d4:e5f6:a7b8/);
  });

  it('fails a machine with several IPv6 addresses and no sourceAddress on demo, and only warns in dry mode', async () => {
    const demo = await addressChecks(settingsOf(), probe({ commands: ipv6(HOME_V6), source: '2001:db8:1:2::1f0' }));
    expect(levels(demo)).toEqual(['fail']);
    expect(texts(demo)).toMatch(/3 IPv6 addresses.*whichever Linux picks.*"sourceAddress": "2001:db8:1:2:a1b2:c3d4:e5f6:a7b8"/);
    const dry = await addressChecks(settingsOf({ mode: 'dry' }), probe({ commands: ipv6(HOME_V6), source: '2001:db8:1:2::1f0' }));
    expect(levels(dry)).toEqual(['warn']);
    const temporary = await addressChecks(settingsOf(), probe({ commands: ipv6(HOME_V6), source: '2001:db8:1:2:9999:8888:7777:6666' }));
    expect(texts(temporary)).toMatch(/a temporary address replaced every day or so/);
  });

  it('passes a cloud server\'s one address, a /128 included', async () => {
    const one = JSON.stringify([{ ifname: 'ens5', addr_info: [{ family: 'inet6', local: '2001:db8:aa::10', prefixlen: 128, scope: 'global', dynamic: true, valid_life_time: 450, preferred_life_time: 140 }] }]);
    const checks = await addressChecks(settingsOf(), probe({ commands: ipv6(one), source: '2001:db8:aa::10' }));
    expect(levels(checks)).toEqual(['warn']);
    expect(texts(checks)).toMatch(/On a cloud server a \/128 is normal/);
    const slaac = JSON.stringify([{ ifname: 'eth0', addr_info: [{ family: 'inet6', local: '2001:db8:aa::20', prefixlen: 64, scope: 'global', valid_life_time: 4294967295, preferred_life_time: 4294967295 }] }]);
    expect(levels(await addressChecks(settingsOf(), probe({ commands: ipv6(slaac), source: '2001:db8:aa::20' })))).toEqual(['ok']);
  });

  it('says what an IPv4 address means for the keys', async () => {
    const v4 = (source: string) => addressChecks(settingsOf({ ipFamily: 'ipv4' }), probe({ source }));
    expect(texts(await v4('192.168.1.20'))).toMatch(/a private address: the exchange sees your router's/);
    expect(levels(await v4('100.72.1.5'))).toEqual(['warn']);
    expect(texts(await v4('100.72.1.5'))).toMatch(/carrier-grade NAT/);
    expect(levels(await v4('203.0.113.7'))).toEqual(['ok']);
  });

  it('fails a Tailscale exit node, and a machine with no route', async () => {
    const exit = await addressChecks(settingsOf({ sourceAddress: '2001:db8:1:2:a1b2:c3d4:e5f6:a7b8' }), probe({ commands: { ...ipv6(HOME_V6), 'tailscale status --json': { code: 0, stdout: JSON.stringify({ ExitNodeStatus: { ID: 'n1', Online: true } }) } } }));
    expect(levels(exit)).toEqual(['fail', 'ok']);
    expect(texts(exit)).toMatch(/exit node/);
    const none = await addressChecks(settingsOf(), probe({ source: null }));
    expect(texts(none)).toMatch(/no IPv6 route to the internet: set "ipFamily": "ipv4"/);
  });
});

describe('this machine', () => {
  const user = 'alice';
  const running = {
    'timedatectl show --property=NTPSynchronized --value': { code: 0, stdout: 'yes\n' },
    'systemctl --user is-active trade-exec': { code: 0, stdout: 'active\n' },
    'systemctl --user is-enabled trade-exec': { code: 0, stdout: 'enabled\n' },
    'loginctl show-user alice --property=Linger --value': { code: 0, stdout: 'yes\n' },
  };

  it('passes a synced clock and a service that runs, starts at boot and outlives the login', async () => {
    expect(levels(await machineChecks(probe({ commands: running }), user))).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('says how to fix each', async () => {
    const checks = await machineChecks(probe({
      commands: {
        'timedatectl show --property=NTPSynchronized --value': { code: 0, stdout: 'no\n' },
        'systemctl --user is-active trade-exec': { code: 3, stdout: 'inactive\n' },
        'systemctl --user is-enabled trade-exec': { code: 1, stdout: 'disabled\n' },
        'loginctl show-user alice --property=Linger --value': { code: 0, stdout: 'no\n' },
      },
    }), user);
    expect(levels(checks)).toEqual(['fail', 'fail', 'fail', 'fail']);
    expect(texts(checks)).toMatch(/set-ntp true[\s\S]*is inactive[\s\S]*systemctl --user enable trade-exec[\s\S]*enable-linger alice/);
    expect(levels(await machineChecks(probe(), user))).toEqual(['warn', 'warn']);
  });

  it('finds the copy at its own port, and tells another program or an old config from it', async () => {
    const settings = settingsOf();
    const at = 'http://127.0.0.1:8797/health';
    expect(levels((await localChecks(settings, probe({ pages: { [at]: health() } }))).checks)).toEqual(['ok']);
    expect(texts((await localChecks(settings, probe())).checks)).toMatch(/nothing answers at http:\/\/127.0.0.1:8797\/health \(connection refused\)/);
    expect(texts((await localChecks(settings, probe({ pages: { [at]: health({ mode: 'dry' }) } }))).checks)).toMatch(/restart the service after changing config.json/);
    expect(texts((await localChecks(settings, probe({ pages: { [at]: { status: 200, body: '<html>' } } }))).checks)).toMatch(/not as trade-exec does/);
    expect(texts((await localChecks(settings, probe({ pages: { [at]: health({ stale: 1 }) } }))).checks)).toMatch(/1 sub-account not checked in the last 2 minutes: if the copy just started/);
  });
});

describe('the address the engine sends to', () => {
  const url = 'https://alice-pc.tail1234.ts.net';
  const both = { [url.slice(8)]: [{ address: '203.0.113.9', family: 4 as const }, { address: '2001:db8:ff::9', family: 6 as const }] };
  const answering = { [`${url}/health`]: health(), [`${url}/v1/status`]: refusedUnsigned };

  it('reaches this copy over each family public DNS gives, and gives the line', async () => {
    const world = probe({ dns: both, pages: answering });
    const result = await publicChecks(settingsOf(), url, world);
    expect(levels(result.checks)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(result.line).toBe(`alice=${url}`);
    expect(world.asked).toEqual([`4:${url}/health`, `4:${url}/v1/status`, `6:${url}/health`, `6:${url}/v1/status`]);
  });

  it('fails an address public DNS doesn\'t have, another copy behind it, or /v1 not passed through', async () => {
    expect(texts((await publicChecks(settingsOf(), url, probe({ dns: {} }))).checks)).toMatch(/not in public DNS.*is Funnel on\?/);
    const other = await publicChecks(settingsOf(), url, probe({ dns: both, pages: { ...answering, [`${url}/health`]: health({ name: 'bob' }) } }));
    expect(texts(other.checks)).toMatch(/reaches "bob" \(demo\), not this copy/);
    const no404 = await publicChecks(settingsOf(), url, probe({ dns: both, pages: { ...answering, [`${url}/v1/status`]: { status: 404, body: '' } } }));
    expect(texts(no404.checks)).toMatch(/\/v1 is not passed to the copy/);
    expect(render([{ title: 'x', checks: no404.checks }], no404.line).text).toMatch(/Not ready: 2 things to fix/);
    expect(texts((await publicChecks(settingsOf(), null, probe())).checks)).toMatch(/set "publicUrl" in config.json/);
  });

  it('only warns when one family fails and the other works', async () => {
    const result = await publicChecks(settingsOf(), url, probe({ dns: both, pages: { [`4:${url}/health`]: health(), [`4:${url}/v1/status`]: refusedUnsigned } }));
    expect(levels(result.checks)).toEqual(['ok', 'ok', 'ok', 'warn', 'warn']);
    expect(texts(result.checks)).toMatch(/IPv6: connection refused \(the engine tries the other way too\)/);
  });

  it('gives the line with a phone check when this machine gets no answer from its own address', async () => {
    const result = await publicChecks(settingsOf(), url, probe({ dns: both }));
    expect(result.checks.filter(check => check.level === 'fail').every(check => check.unreached)).toBe(true);
    const report = render([{ title: 'The address the engine sends to', checks: result.checks }], result.line);
    expect(report.failed).toBe(4);
    expect(report.text).toMatch(/on your phone, with Wi-Fi off,\nopen https:\/\/alice-pc.tail1234.ts.net\/health. If it shows "alice"/);
    expect(report.text).toContain(`    alice=${url}`);
    // Once the engine's snapshots arrive, it plainly reaches the copy.
    const reached = await publicChecks(settingsOf(), url, probe({ dns: both }), true);
    expect(levels(reached.checks)).toEqual(['ok', 'warn', 'warn', 'warn', 'warn']);
    // A wrong answer is never put down to the router.
    const wrong = await publicChecks(settingsOf(), url, probe({ dns: both, pages: { [`${url}/health`]: health({ name: 'bob' }) } }), true);
    expect(render([{ title: 'x', checks: wrong.checks }], wrong.line).text).toMatch(/^Not ready/m);
  });

  it('takes plain http only to this machine, where no answer is a failure', async () => {
    const at = 'http://127.0.0.1:8797';
    const reached = await publicChecks(settingsOf(), at, probe({ pages: { [`${at}/health`]: health(), [`${at}/v1/status`]: refusedUnsigned } }));
    expect(levels(reached.checks)).toEqual(['info', 'ok', 'ok']);
    const nothing = await publicChecks(settingsOf(), at, probe());
    expect(nothing.checks.some(check => check.unreached)).toBe(false);
    expect(render([{ title: 'x', checks: nothing.checks }], nothing.line).text).toMatch(/^Not ready/m);
  });
});

describe('the settings, the keys and the engine', () => {
  const given = (over: Partial<Parameters<typeof settingsChecks>[2]> = {}) => {
    const proofsFile = path.join(mkdtempSync(path.join(tmpdir(), 'trade-exec-ready-')), 'proofs.json');
    return { publicKey: 'k', exampleKey: 'k', proofs: readProofs(proofsFile), proofsFile, nodeVersion: '22.11.0', ...over };
  };

  it('trusts BloFin\'s client, holds any other to a pass here, and asks for Node 22', () => {
    expect(levels(settingsChecks(settingsOf(), blofin, given()))).toEqual(['ok', 'ok', 'ok', 'ok']);
    const unproven = settingsChecks(settingsOf({ exchange: 'bybit' }), bybit, given());
    expect(levels(unproven)).toEqual(['ok', 'ok', 'fail', 'ok']);
    expect(texts(unproven)).toMatch(/pnpm conformance/);
    expect(levels(settingsChecks(settingsOf({ exchange: 'bybit', mode: 'dry' }), bybit, given()))).toEqual(['ok', 'info', 'ok', 'warn', 'ok']);
    const proven = given({ fingerprint: 'abc' });
    recordSuite({ exchange: 'bybit', venue: 'demo', at: Date.UTC(2026, 11, 17, 14, 2), trader: 'raizel', account: '…1234', instId: 'BTC-USDT' }, proven.proofsFile, 'abc');
    const passed = settingsChecks(settingsOf({ exchange: 'bybit' }), bybit, { ...proven, proofs: readProofs(proven.proofsFile) });
    expect(texts(passed)).toMatch(/Bybit's client passed the exchange suite on demo, 2026-12-17 14:02 UTC \(raizel's sub-account …1234, BTC-USDT\)/);
    expect(levels(settingsChecks(settingsOf(), blofin, given({ publicKey: 'other' })))).toContain('warn');
    expect(levels(settingsChecks(settingsOf(), blofin, given({ nodeVersion: '20.18.0' })))).toContain('fail');
  });

  it('shows each key as the exchange took it, and asks for the key test until it passed on that sub-account', () => {
    const read: PreflightResult = {
      findings: [{ trader: 'ryukxbt', level: 'error', text: 'ryukxbt\'s key is read-only' }],
      equity: new Map([['raizel', '1000.000000000000000001']]),
      accountIds: new Map([['raizel', '…1234'], ['ryukxbt', '…5678']]),
      unreachable: null,
    };
    const tests = { raizel: { at: Date.UTC(2026, 11, 17), ok: true, account: '…1234', detail: 'passed' } };
    const checks = keyChecks(settingsOf(), read, tests);
    expect(levels(checks)).toEqual(['fail', 'ok', 'ok', 'ok', 'fail']);
    expect(texts(checks)).toMatch(/raizel: the key is accepted from this address \(account …1234\), 1000.00 USDT/);
    expect(texts(checks)).toMatch(/ryukxbt: no key test on record.*pnpm verify -- --yes/);
    const moved = keyChecks(settingsOf(), read, { raizel: { ...tests.raizel, account: '…0000' } });
    expect(texts(moved)).toMatch(/passed on another account/);
    const broke = keyChecks(settingsOf(), read, { raizel: { ...tests.raizel, ok: false, detail: 'rests: Insufficient margin' } });
    expect(texts(broke)).toMatch(/the last key test failed .*Insufficient margin/);
  });

  it('tells a copy waiting for its line from one the engine stopped sending to', () => {
    const at = (age: number | null) => ({ ok: true, mode: 'demo', name: 'alice', accounts: 2, stale: 0, snapshotAgeSeconds: age });
    expect(engineChecks(settingsOf(), at(null), null)).toEqual([{ level: 'info', text: expect.stringMatching(/none comes until its owner adds your line/) }]);
    // Restarted: the state file has the snapshot taken before, so it waits for the next one, not its line.
    const restarted = engineChecks(settingsOf(), at(null), { traders: ['raizel'], at: Date.UTC(2026, 11, 17, 20, 47) });
    expect(restarted).toEqual([{ level: 'info', text: expect.stringMatching(/since this copy started \(the last one came 2026-12-17 20:47 UTC\).*run this again in a minute/) }]);
    expect(engineChecks(settingsOf(), at(12), { traders: ['raizel', 'ryukxbt', 'paladin'], at: 0 })).toEqual([
      { level: 'ok', text: 'the engine\'s last snapshot came 12 s ago' }, { level: 'ok', text: 'the engine follows all of raizel, ryukxbt' },
    ]);
    expect(levels(engineChecks(settingsOf(), at(400), { traders: ['raizel'], at: 0 }))).toEqual(['warn', 'warn']);
    expect(engineChecks(settingsOf(), null, null)).toEqual([]);
  });

  it('prints the line only when nothing failed', () => {
    const ready = render([{ title: 'a', checks: [{ level: 'ok', text: 'fine' }, { level: 'warn', text: 'look' }] }], 'alice=https://a.example.com');
    expect(ready.failed).toBe(0);
    expect(ready.text).toMatch(/Ready, with 1 warning above to read. Send this line to the engine's owner:\n\n {4}alice=https:\/\/a.example.com/);
    const not = render([{ title: 'a', checks: [{ level: 'fail', text: 'broken' }] }], 'alice=https://a.example.com');
    expect(not.text).toMatch(/Not ready: 1 thing to fix/);
    expect(not.text).not.toContain('alice=https');
  });
});

describe('the real probe', () => {
  it('reads a running copy over HTTP, connecting where it is told, and runs commands', async () => {
    const w = world();
    w.account.lastReconcileAt = w.clock.now;
    const app = createApp(w.service, generateKeyPairSync('ed25519').publicKey, () => w.clock.now);
    const server = await new Promise<ReturnType<typeof serve>>(resolve => {
      const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(started));
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const local = await realProbe.get(`http://127.0.0.1:${port}/health`);
      expect(local).toMatchObject({ status: 200, body: { name: 'test', mode: 'dry' } });
      expect(await realProbe.get(`http://127.0.0.1:${port}/v1/status`)).toEqual({ status: 401, body: { error: 'not signed' } });
      // A name nothing resolves, reached at the address given, as the public checks reach each family.
      expect(await realProbe.get(`http://copy.invalid:${port}/health`, { address: '127.0.0.1', family: 4 })).toMatchObject({ status: 200 });
      expect(await realProbe.get(`http://copy.invalid:${port}/health`)).toMatchObject({ error: expect.any(String) });
      const settings = settingsOf({ name: 'test', mode: 'dry', port });
      expect(levels((await localChecks(settings, realProbe)).checks)).toEqual(['ok']);
      const loopback = await publicChecks(settings, `http://127.0.0.1:${port}`, realProbe);
      expect(levels(loopback.checks)).toEqual(['info', 'ok', 'ok']);
      expect(loopback.line).toBe(`test=http://127.0.0.1:${port}`);
    } finally {
      server.close();
    }
    expect(await realProbe.run('true', [])).toMatchObject({ code: 0 });
    expect(await realProbe.run('false', [])).toMatchObject({ code: 1 });
    expect(await realProbe.run('no-such-command-trade-exec', [])).toMatchObject({ code: null });
  });
});
