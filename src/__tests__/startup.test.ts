import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { newAccount, type Account } from '../account';
import { publicKeyOf } from '../auth';
import { buildAccounts } from '../build';
import { configFromEnv, loadConfig, loadSettings, MAX_RISK_PERCENT } from '../config';
import { d } from '../decimal';
import { ConfigError, MAX_TRADERS, REPO_ROOT } from '../env';
import { Instruments } from '../exchange/instruments';
import { connectAccount } from '../exchange/registry';
import { blofin } from '../exchanges/blofin';
import { FakeBlofin } from '../exchanges/blofin/fake';
import { notFollowedBefore, preflight, refuseUnlessReady, requestBudget } from '../preflight';
import { KEYS } from './helpers';

const NOW = Date.UTC(2026, 11, 9, 12);
const noWait = async () => undefined;

function over(fakes: Record<string, FakeBlofin>): Map<string, Account> {
  const accounts = new Map<string, Account>();
  for (const [trader, fake] of Object.entries(fakes)) {
    const { client, quiet } = connectAccount(blofin, 'live', KEYS, { fetcher: fake.fetch, unlimited: true, sleep: noWait });
    accounts.set(trader, newAccount(trader, 'one-r-and-out', client, quiet, new Instruments(() => client.instruments())));
  }
  return accounts;
}

const run = (fakes: Record<string, FakeBlofin>, mode: 'demo' | 'live' = 'live') => preflight(over(fakes), blofin, mode, { now: () => NOW, wait: noWait });

const ENGINE_KEY = publicKeyOf(generateKeyPairSync('ed25519').privateKey);
const base = {
  enginePublicKey: ENGINE_KEY,
  traders: [{ name: 'raizel', strategy: 'one-r-and-out', riskPercent: 1 }, { name: 'ryukxbt', strategy: 'copy-him', riskPercent: 1 }],
};
/** Checks settings with no leftover variables in the environment. */
const check = (raw: unknown, env: NodeJS.ProcessEnv = {}) => loadSettings(raw, { env });
const problemsOf = (raw: unknown, env: NodeJS.ProcessEnv = {}): string => {
  try {
    check(raw, env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('the settings were taken');
};

describe('the settings, from the JSON config', () => {
  it('gives each trader his own strategy, and fills in the rest', () => {
    const settings = check(base);
    expect(settings).toMatchObject({
      mode: 'dry', exchange: 'blofin', host: '127.0.0.1', port: 8797, reconcileMs: 10_000, stateFile: null,
      traders: [{ name: 'raizel', strategy: 'one-r-and-out', riskPercent: d(1) }, { name: 'ryukxbt', strategy: 'copy-him', riskPercent: d(1) }],
    });
    expect(settings.publicKey.asymmetricKeyType).toBe('ed25519');
    expect(settings.maxMarginShare.toString()).toBe('0.5');
    expect(settings.entryChaseMax.toString()).toBe('0.002');
  });

  it('takes a risk per trade for each trader, required, and refuses one that is no risk or past 30%', () => {
    const traders = (list: unknown[]) => ({ ...base, traders: list });
    const read = check(traders([{ name: 'raizel', strategy: 'one-r-and-out', riskPercent: 3 }, { name: 'ryukxbt', strategy: 'copy-him', riskPercent: 0.5 }])).traders;
    expect(read.map(row => [row.name, row.riskPercent.toString()])).toEqual([['raizel', '3'], ['ryukxbt', '0.5']]);
    expect(MAX_RISK_PERCENT).toBe(30);
    expect(check(traders([{ name: 'raizel', strategy: 'copy-him', riskPercent: 30 }])).traders[0].riskPercent.toString()).toBe('30');
    expect(problemsOf(traders([{ name: 'raizel', strategy: 'copy-him' }]))).toMatch(/traders\[0\] \(raizel\): riskPercent is missing: the % of his sub-account a full-size trade of his risks at its stop/);
    for (const bad of [0, -1, 30.5, 300]) {
      expect(problemsOf(traders([{ name: 'raizel', strategy: 'copy-him', riskPercent: bad }]))).toMatch(new RegExp(`traders\\[0\\] \\(raizel\\): riskPercent ${bad} must be above 0 and at most 30`));
    }
    expect(problemsOf(traders([{ name: 'raizel', strategy: 'copy-him', riskPercent: '3' }]))).toMatch(/riskPercent/);
    // The multiple it replaced, and a misspelling, are refused by name.
    expect(problemsOf(traders([{ name: 'raizel', strategy: 'copy-him', riskPercent: 1, riskMultiple: 3 }]))).toMatch(/riskMultiple/);
    expect(problemsOf(traders([{ name: 'raizel', strategy: 'copy-him', risk: 3.5 }]))).toMatch(/risk/);
  });

  it('connects over IPv6 unless the config says IPv4, and takes nothing else', () => {
    expect(check(base).ipFamily).toBe('ipv6');
    expect(check({ ...base, ipFamily: 'ipv4' }).ipFamily).toBe('ipv4');
    expect(problemsOf({ ...base, ipFamily: 'any' })).toMatch(/ipFamily/);
    expect(problemsOf({ ...base, ipFamily: 4 })).toMatch(/ipFamily/);
  });

  it('leaves from one address of that family when the config names it, and refuses one that can\'t be', () => {
    expect(check(base).sourceAddress).toBeNull();
    expect(check({ ...base, sourceAddress: '' }).sourceAddress).toBeNull();
    expect(check({ ...base, sourceAddress: ' 2001:db8:4d2:72f0:1111:2222:3333:4444 ' }).sourceAddress).toBe('2001:db8:4d2:72f0:1111:2222:3333:4444');
    expect(check({ ...base, ipFamily: 'ipv4', sourceAddress: '10.0.0.251' }).sourceAddress).toBe('10.0.0.251');
    expect(problemsOf({ ...base, sourceAddress: '10.0.0.251' })).toMatch(/sourceAddress: 10\.0\.0\.251 is an IPv4 address, but ipFamily is ipv6/);
    expect(problemsOf({ ...base, sourceAddress: 'home' })).toMatch(/sourceAddress: "home" is not an IP address/);
    expect(problemsOf({ ...base, sourceAddress: 'fe80::1%wlan0' })).toMatch(/sourceAddress: fe80::1%wlan0 is a link-local address/);
    expect(problemsOf({ ...base, sourceAddress: 6 })).toMatch(/sourceAddress/);
  });

  it('needs a strategy for every trader, one of the two the engine sends', () => {
    expect(problemsOf({ ...base, traders: [{ name: 'raizel' }] })).toMatch(/traders\.0\.strategy/);
    expect(problemsOf({ ...base, traders: [{ name: 'raizel', strategy: 'ladder', riskPercent: 1 }] })).toMatch(/traders\[0\] \(raizel\): strategy "ladder" must be one-r-and-out \(all out at 1R\) or copy-him \(copy the trader exactly\)/);
  });

  it('checks the traders: at least one, each a name the engine writes, none twice, at most 32', () => {
    expect(problemsOf({ ...base, traders: [] })).toMatch(/traders: names no trader/);
    expect(problemsOf({ enginePublicKey: ENGINE_KEY })).toMatch(/traders: not set/);
    expect(problemsOf({ ...base, traders: [{ name: 'Ryuk XBT', strategy: 'copy-him', riskPercent: 1 }] })).toMatch(/"Ryuk XBT" is not a trader name/);
    expect(problemsOf({ ...base, traders: [{ name: 'raizel', strategy: 'copy-him', riskPercent: 1 }, { name: 'raizel', strategy: 'one-r-and-out', riskPercent: 1 }] })).toMatch(/raizel named twice \(one sub-account follows one strategy\)/);
    const many = Array.from({ length: MAX_TRADERS + 1 }, (_, i) => ({ name: `t${i}`, strategy: 'copy-him', riskPercent: 1 }));
    expect(problemsOf({ ...base, traders: many })).toMatch(/33 traders, at most 32/);
  });

  it('refuses a misspelt setting and a missing or wrong engine key', () => {
    expect(problemsOf({ ...base, reconcileSecond: 12 })).toMatch(/Unrecognized key.*reconcileSecond/);
    expect(problemsOf({ traders: base.traders })).toMatch(/enginePublicKey: not set/);
    expect(problemsOf({ ...base, enginePublicKey: 'bm90IGEga2V5' })).toMatch(/enginePublicKey: not an Ed25519 public key/);
  });

  it('names every problem at once, as a setting a person must fix', () => {
    const text = problemsOf({ ...base, exchange: 'mexc', mode: 'paper', reconcileSeconds: 1, traders: [{ name: 'raizel', strategy: 'copy-him', riskPercent: 1 }, { name: 'raizel', strategy: 'copy-him', riskPercent: 1 }] });
    for (const part of [/mode/, /reconcileSeconds/]) expect(text).toMatch(part);
    const text2 = problemsOf({ ...base, exchange: 'mexc', traders: [{ name: 'raizel', strategy: 'copy-him', riskPercent: 1 }, { name: 'raizel', strategy: 'copy-him', riskPercent: 1 }] });
    for (const part of [/no exchange "mexc" \(there is blofin/, /raizel named twice/]) expect(text2).toMatch(part);
  });

  it('keeps .env for the keys alone: a setting left there is named, never its value, and the engine\'s private key is refused', () => {
    const text = problemsOf(base, { EXEC_MODE: 'live', EXEC_TRADERS: 'raizel', EXEC_SIGNING_KEY: 'private-value', BLOFIN_LIVE_RAIZEL_API_KEY: 'k' });
    expect(text).toMatch(/\.env or the environment still sets EXEC_MODE, EXEC_TRADERS: \.env holds only the exchange keys now\. Put each in the config instead \("mode", "traders"; `pnpm config-from-env` writes a config\.json from them\)/);
    expect(text).toMatch(/EXEC_SIGNING_KEY is set in \.env or the environment: it is the engine's private key/);
    expect(text).not.toMatch(/live'|private-value|BLOFIN/);
  });

  it('moves an older copy\'s .env settings into a config, every trader on its one strategy, and never reads a key', () => {
    const env = {
      EXEC_MODE: 'demo', EXEC_STRATEGY: 'copy-him', EXEC_TRADERS: 'raizel, ryukxbt', EXEC_ENGINE_PUBLIC_KEY: ENGINE_KEY, EXEC_NAME: '',
      EXEC_PORT: '8797', EXEC_CROSS_CAP: '0.003', EXEC_STATE_FILE: '', BLOFIN_DEMO_RAIZEL_API_KEY: 'k-raizel',
    };
    const { config, used } = configFromEnv(env);
    expect(used).toEqual(['EXEC_CROSS_CAP', 'EXEC_ENGINE_PUBLIC_KEY', 'EXEC_MODE', 'EXEC_NAME', 'EXEC_PORT', 'EXEC_STATE_FILE', 'EXEC_STRATEGY', 'EXEC_TRADERS']);
    expect(config).toEqual({
      mode: 'demo', enginePublicKey: ENGINE_KEY, port: 8797, crossCap: 0.003, stateFile: null,
      traders: [{ name: 'raizel', strategy: 'copy-him', riskPercent: 1 }, { name: 'ryukxbt', strategy: 'copy-him', riskPercent: 1 }],
    });
    expect(JSON.stringify(config)).not.toMatch(/k-raizel/);
    expect(check(config).traders).toEqual([{ name: 'raizel', strategy: 'copy-him', riskPercent: d(1) }, { name: 'ryukxbt', strategy: 'copy-him', riskPercent: d(1) }]);
    expect(problemsOf(configFromEnv({ EXEC_TRADERS: 'raizel' }).config)).toMatch(/traders\[0\] \(raizel\): strategy "" must be/);
  });

  it('keeps each exchange and mode in its own state file, and reads a relative one from the config\'s folder', () => {
    expect(check({ ...base, mode: 'live' }).stateFile).toMatch(/trade-exec\/blofin-live\.json$/);
    expect(check({ ...base, mode: 'dry' }).stateFile).toBeNull();
    const folder = mkdtempSync(path.join(tmpdir(), 'trade-exec-config-'));
    const file = path.join(folder, 'config.json');
    writeFileSync(file, JSON.stringify({ ...base, stateFile: 'state/copy.json' }));
    expect(loadConfig(file, {}).stateFile).toBe(path.join(folder, 'state/copy.json'));
  });

  it('says what to do when the file is missing or not JSON', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'trade-exec-config-'));
    expect(() => loadConfig(path.join(folder, 'config.json'), {})).toThrow(/does not exist\. Copy config\.example\.json to config\.json/);
    writeFileSync(path.join(folder, 'bad.json'), '{ "traders": [ }');
    expect(() => loadConfig(path.join(folder, 'bad.json'), {})).toThrow(/bad\.json is not JSON/);
  });

  it('takes config.example.json as it is (the engine\'s public key filled in), and says so when the key is empty', () => {
    const file = path.join(REPO_ROOT, 'config.example.json');
    const settings = loadConfig(file, {});
    expect(settings.mode).toBe('dry');
    expect(settings.traders.map(trader => trader.strategy)).toEqual(['one-r-and-out', 'copy-him']);
    expect(problemsOf({ ...JSON.parse(readFileSync(file, 'utf8')), enginePublicKey: '' })).toMatch(/enginePublicKey: empty: the engine's owner sends it/);
  });
});

describe('every trader needs his own sub-account before the copy starts', () => {
  it('names every key variable that is missing, for every trader, and never a value', async () => {
    const settings = check({ ...base, mode: 'live', traders: [...base.traders, { name: 'trader-phantom', strategy: 'copy-him', riskPercent: 1 }] });
    const env = {
      BLOFIN_LIVE_RAIZEL_API_KEY: 'k-raizel', BLOFIN_LIVE_RAIZEL_API_SECRET: 's-raizel', BLOFIN_LIVE_RAIZEL_API_PASSPHRASE: 'p-raizel',
      BLOFIN_LIVE_RYUKXBT_API_KEY: 'k-ryuk',
    };
    const error = await buildAccounts(settings, env).catch(caught => caught);
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toMatch(/ryukxbt: BLOFIN_LIVE_RYUKXBT_API_SECRET, BLOFIN_LIVE_RYUKXBT_API_PASSPHRASE/);
    expect(error.message).toMatch(/trader-phantom: BLOFIN_LIVE_TRADER_PHANTOM_API_KEY, BLOFIN_LIVE_TRADER_PHANTOM_API_SECRET, BLOFIN_LIVE_TRADER_PHANTOM_API_PASSPHRASE/);
    expect(error.message).not.toMatch(/raizel:/);
    expect(error.message).not.toMatch(/k-raizel|k-ryuk|s-raizel/);
  });

  it('starts when every sub-account is right', async () => {
    const result = await run({ raizel: new FakeBlofin(), ryukxbt: new FakeBlofin() });
    expect(result.findings).toEqual([]);
    expect([...result.equity]).toEqual([['raizel', '1000'], ['ryukxbt', '1000']]);
    expect(() => refuseUnlessReady(result)).not.toThrow();
  });

  it('refuses a read-only key, the main account\'s key, a shared sub-account, a key bound to no IP, an expired key and the wrong modes, all at once', async () => {
    const readOnly = Object.assign(new FakeBlofin(), { readOnly: 1 });
    const main = Object.assign(new FakeBlofin(), { parentUid: '0' });
    const shared = new FakeBlofin();
    const sameAgain = Object.assign(new FakeBlofin(), { uid: shared.uid });
    const anywhere = Object.assign(new FakeBlofin(), { ips: [] });
    const expired = Object.assign(new FakeBlofin(), { expireTime: String(NOW - 1_000) });
    const hedged = Object.assign(new FakeBlofin(), { positionModeValue: 'long_short_mode', marginModeValue: 'cross' });
    const result = await run({ raizel: readOnly, ryukxbt: main, shinnigami: shared, paladin: sameAgain, 'nurse-neil': anywhere, cbs: expired, 'trader-gauls': hedged });
    const error = (() => {
      try {
        refuseUnlessReady(result);
      } catch (caught) {
        return caught as Error;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(ConfigError);
    const text = error!.message;
    expect(text).toMatch(/not started: 6 problems/);
    expect(text).toMatch(/raizel's key is read-only/);
    expect(text).toMatch(/ryukxbt's key belongs to the main account/);
    expect(text).toMatch(new RegExp(`shinnigami and paladin use the same sub-account \\(…${shared.uid.slice(-4)}\\)`));
    expect(text).not.toMatch(new RegExp(shared.uid));
    expect(text).toMatch(/nurse-neil's key is bound to no IP address/);
    expect(text).toMatch(/cbs's key expired on 2026-12-09/);
    expect(text).toMatch(/trader-gauls's sub-account is not one-way with isolated margin \(position mode long_short_mode, margin mode cross\): run pnpm setup-accounts/);
  });

  it('takes a demo main account\'s key on demo only, with a warning, and still one trader per account', async () => {
    const main = Object.assign(new FakeBlofin(), { parentUid: '0' });
    const demo = await run({ ryukxbt: main }, 'demo');
    expect(demo.findings).toEqual([{ trader: 'ryukxbt', level: 'warn', text: "ryukxbt's demo key belongs to the demo main account: taken on demo only, for this one trader (a live key must be his own sub-account's)" }]);
    expect(() => refuseUnlessReady(demo)).not.toThrow();

    const live = await run({ ryukxbt: Object.assign(new FakeBlofin(), { parentUid: '0' }) }, 'live');
    expect(() => refuseUnlessReady(live)).toThrow(/ryukxbt's key belongs to the main account/);

    const sameMain = Object.assign(new FakeBlofin(), { parentUid: '0', uid: main.uid });
    const shared = await run({ ryukxbt: main, raizel: sameMain }, 'demo');
    expect(() => refuseUnlessReady(shared)).toThrow(new RegExp(`ryukxbt and raizel use the same main account \\(…${main.uid.slice(-4)}\\): each trader needs an account of his own`));
  });

  it('refuses a key the exchange refuses, naming what it could be', async () => {
    const refused = new FakeBlofin();
    refused.failNext('/api/v1/user/query-apikey', { kind: 'code', code: '152401', msg: 'invalid api key' });
    const result = await run({ raizel: refused, ryukxbt: new FakeBlofin() });
    expect(() => refuseUnlessReady(result)).toThrow(/BloFin refused raizel's key \(152401 invalid api key\): a wrong key, secret or passphrase, an expired key, or a key not bound to the address this copy connects from \("sourceAddress" in config.json, or with none set, an address of its "ipFamily"\)/);
  });

  it('names the address the exchange saw when that was why', async () => {
    const refused = new FakeBlofin();
    refused.failNext('/api/v1/user/query-apikey', { kind: 'code', code: '152406', msg: "Your IP is not included in your API key's IP whitelist. Request IP: 192.0.2.7" });
    const result = await run({ raizel: refused, ryukxbt: new FakeBlofin() });
    expect(() => refuseUnlessReady(result)).toThrow(/\(152406 Your IP is not included in your API key's IP whitelist\. Request IP: 192\.0\.2\.7\)/);
  });

  it('only warns of what a person may mean: a demo key with no IP, a key expiring this week, an empty sub-account', async () => {
    const demo = Object.assign(new FakeBlofin(), { ips: [] });
    const soon = Object.assign(new FakeBlofin(), { expireTime: String(NOW + 3 * 86_400_000) });
    const empty = new FakeBlofin();
    empty.wallet = empty.wallet.mul(0);
    const result = await run({ raizel: demo, ryukxbt: soon, shinnigami: empty }, 'demo');
    expect(result.findings.map(finding => finding.level)).toEqual(['warn', 'warn', 'warn']);
    expect(result.findings.map(finding => finding.text).join(' | ')).toMatch(/raizel's demo key is bound to no IP.*ryukxbt's key expires on 2026-12-12.*shinnigami's sub-account has no USDT/);
    expect(() => refuseUnlessReady(result)).not.toThrow();
  });

  it('tries again when the exchange does not answer, then fails without blaming the settings', async () => {
    const flaky = new FakeBlofin();
    flaky.failNext('/api/v1/user/query-apikey', { kind: 'status', status: 503 });
    const recovered = await run({ raizel: flaky });
    expect(() => refuseUnlessReady(recovered)).not.toThrow();

    const down = new FakeBlofin();
    for (let i = 0; i < 12; i++) down.failNext('/api/v1/user/query-apikey', { kind: 'status', status: 503 });
    const result = await run({ raizel: down });
    expect(result.unreachable).toMatch(/BloFin could not be reached for raizel/);
    const error = (() => {
      try {
        refuseUnlessReady(result);
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ConfigError);
  });

  it('warns when the traders\' requests would pass the exchange\'s limit from one IP address', () => {
    expect(requestBudget(5, 10_000, blofin)).toBeNull();
    expect(requestBudget(12, 10_000, blofin)).toMatch(/12 sub-accounts at a pass every 10 s need about 432 requests a minute, and BloFin allows 500 a minute from one IP address: set "reconcileSeconds" in the config to at least 15/);
    expect(requestBudget(12, 15_000, blofin)).toBeNull();
  });

  it('warns of a trader the engine did not follow in the last snapshot this copy took, without refusing the start', () => {
    expect(notFollowedBefore(['raizel', 'nurse-niel'], null)).toEqual([]);
    const findings = notFollowedBefore(['raizel', 'nurse-niel'], { traders: ['raizel', 'nurse-neil'], at: NOW });
    expect(findings).toEqual([{
      trader: 'nurse-niel', level: 'warn',
      text: "the engine did not follow nurse-niel in the last snapshot this copy took (2026-12-09 12:00 UTC), which followed raizel, nurse-neil: a trader's name is as the engine writes it, and nothing new of his comes while the engine doesn't follow him",
    }]);
  });
});
