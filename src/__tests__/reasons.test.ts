/** The reason code on every warning and error: what each failure is called, and that a failure's end is said. */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Busy, ExchangeError, KeyRejected, Uncertain } from '../exchange/errors';
import { reasonOf, REASONS } from '../reasons';
import { reconcile } from '../reconcile';
import { btcEntry, btcPosition, ethPosition, pass, push, world } from './helpers';

const BALANCE = '/api/v1/account/balance';
const POSITIONS = '/api/v1/account/positions';

describe('reason codes', () => {
  it('names what the exchange or the connection did', () => {
    const cases: [unknown, string][] = [
      [new Busy('blofin', '/x', 'network', 'TypeError, 3 times'), 'NET'],
      [new Uncertain('blofin', '/x', 'network', 'TypeError: look it up before sending it again'), 'NET'],
      [new Busy('blofin', '/x', 'network', 'TimeoutError, 3 times'), 'TIMEOUT'],
      [new Busy('blofin', '/x', '429', 'answered 429 3 times', 429), 'RATE_LIMIT'],
      [new Busy('blofin', '/x', '502', 'answered 502 3 times', 502), 'EXCH_DOWN'],
      // 24 Dec: BloFin's demo said it inside a 200 answer.
      [new ExchangeError('blofin', BALANCE, '500', 'Server internal error', 200), 'EXCH_DOWN'],
      [new Busy('blofin', '/x', '403', 'refused by the firewall', 403), 'IP_BLOCKED'],
      [new KeyRejected('blofin', '/x', '152406', 'Your IP is not included', 200), 'KEY_REFUSED'],
      [new Uncertain('blofin', '/x', '200', 'an answer of an unknown shape', 200), 'UNSURE'],
      [new ExchangeError('blofin', '/x', '102002', 'too many decimals', 200), 'REFUSED'],
      [new TypeError('x is not a function'), 'INTERNAL'],
    ];
    for (const [error, code] of cases) expect([String(error), reasonOf(error)]).toEqual([String(error), code]);
  });

  it('says a failed check once with its code, and once that the checks go through again', async () => {
    const w = world();
    await reconcile(w.account, w.ctx);
    w.fake.failNext(POSITIONS, { kind: 'code', code: '500', msg: 'Server internal error' });
    await reconcile(w.account, w.ctx);
    await reconcile(w.account, w.ctx);
    await reconcile(w.account, w.ctx);
    expect(w.store.events.filter(event => event.kind === 'ERROR').map(event => [event.level, event.code, event.text])).toEqual([
      ['error', 'EXCH_DOWN', expect.stringMatching(/^reconcile failed: blofin .*500 Server internal error/)],
      ['info', 'OK', 'the checks of the sub-account go through again'],
    ]);
    const { events } = w.store.takeReport();
    expect(events.filter(event => event.kind === 'ERROR').map(event => event.code)).toEqual(['EXCH_DOWN', 'OK']);
  });

  it('gives every warning and error a code, and no code to the rest but an end', async () => {
    const w = world();
    // Past its stop, too old, an entry the engine did not ask for, a halt.
    await push(w, { positions: [ethPosition(w, { stop: '1900' })] });
    await push(w, { positions: [ethPosition(w, { key: 'd3', enteredAt: w.clock.now - 3_600_000, openedAt: w.clock.now - 3_600_000 })] });
    await push(w, { entries: [btcEntry(w)] });
    await w.client.placeOrder({ instId: 'ETH-USDT', side: 'buy', type: 'post_only', price: '1900', size: '1', reduceOnly: false, clientOrderId: 'f'.repeat(32), stop: '1800' });
    await pass(w);
    await push(w, { positions: [btcPosition(w)] });
    await w.service.halt('raizel', 'a test');
    await push(w, { positions: [ethPosition(w, { key: 'd4' })] });
    await pass(w);
    const loud = w.store.events.filter(event => event.level !== 'info');
    expect(loud.length).toBeGreaterThan(3);
    expect(loud.filter(event => !event.code).map(event => event.text)).toEqual([]);
    expect(loud.map(event => event.code)).toEqual(expect.arrayContaining(['PAST_STOP', 'TOO_LATE', 'UNKNOWN_ORDER', 'HALTED']));
    expect(w.store.events.filter(event => event.level === 'info' && event.code !== null && event.code !== 'OK').map(event => event.text)).toEqual([]);
  });

  it('lists every code in the README', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    const listed = [...readme.matchAll(/^\| `([A-Z_]+)` \| (.+) \|$/gm)].map(match => [match[1], match[2]]);
    expect(listed).toEqual(Object.entries(REASONS));
  });
});
