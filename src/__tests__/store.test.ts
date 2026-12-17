import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPORTED_EVENTS, Store } from '../store';

const dirs: string[] = [];
const tempFile = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'trade-exec-'));
  dirs.push(dir);
  return path.join(dir, 'state.json');
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the state file', () => {
  it('keeps what neither BloFin nor the engine knows across a restart', async () => {
    const file = tempFile();
    const store = new Store(file);
    await store.setDesired('raizel', { instId: 'BTC-USDT', direction: 'LONG', stop: '58000', tp: null, positionKey: 'd1', entryKey: null, entryId: null, full: '10', refSize: '0.01', entered: '0.01', work: null, updatedAt: 1 });
    store.markSeen('raizel', 'd1');
    store.setSnapshot('acc-1', 42);
    await store.setHalted('ryukxbt', 'a test');
    await store.event({ trader: null, kind: 'SNAPSHOT', level: 'info', text: 'memory only' }, 1);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const again = new Store(file);
    expect((await again.desired('raizel')).get('BTC-USDT')).toMatchObject({ full: '10', refSize: '0.01', positionKey: 'd1' });
    expect(again.seen('raizel', 'd1')).toBe(true);
    expect(again.seen('raizel', 'd2')).toBe(false);
    expect([again.source(), again.lastSeq()]).toEqual(['acc-1', 42]);
    expect(await again.halted('ryukxbt')).toBe('a test');
    expect(again.events).toEqual([]);
  });

  it('lets one copy use a state file at a time, and takes over the lock of one that died', () => {
    const file = tempFile();
    const first = new Store(file);
    first.lock();
    expect(readFileSync(`${file}.lock`, 'utf8')).toBe(String(process.pid));
    expect(() => new Store(file).lock()).toThrow(/another copy of trade-exec/);
    first.unlock();
    // A lock left by a process that is gone.
    writeFileSync(`${file}.lock`, '999999999');
    const second = new Store(file);
    expect(() => second.lock()).not.toThrow();
    second.unlock();
  });

  it('gives each event to the engine once, errors also on their own for an older engine', async () => {
    const store = new Store(null);
    await store.event({ trader: 'raizel', kind: 'ERROR', level: 'error', text: 'one' }, 1);
    await store.event({ trader: 'raizel', kind: 'ORDER', level: 'info', text: 'fine' }, 2);
    expect(store.takeReport()).toEqual({
      errors: [{ at: 1, trader: 'raizel', text: 'one' }],
      events: [{ at: 1, trader: 'raizel', kind: 'ERROR', level: 'error', text: 'one' }, { at: 2, trader: 'raizel', kind: 'ORDER', level: 'info', text: 'fine' }],
    });
    expect(store.takeReport()).toEqual({ errors: [], events: [] });
  });

  it('keeps an answer to the newest events, saying how many were left out', async () => {
    const store = new Store(null);
    for (let i = 1; i <= REPORTED_EVENTS + 10; i += 1) await store.event({ trader: 'raizel', kind: 'ORDER', level: 'info', text: `order ${i}` }, i);
    const { events } = store.takeReport();
    expect(events).toHaveLength(REPORTED_EVENTS);
    expect(events[0]).toMatchObject({ level: 'warn', text: '11 earlier events left out of this answer (GET /v1/events on the copy has them)' });
    expect(events[1].text).toBe('order 12');
    expect(events.at(-1)?.text).toBe(`order ${REPORTED_EVENTS + 10}`);
  });
});
