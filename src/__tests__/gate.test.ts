import { describe, expect, it } from 'vitest';
import { RateGate } from '../exchange/gate';

function clock() {
  const state = { now: 0 };
  // Time moves on a later tick, after the requests already let through have run.
  return { state, now: () => state.now, wait: (ms: number) => new Promise<void>(resolve => setTimeout(() => { state.now += ms; resolve(); }, 0)) };
}

describe('the rate gate', () => {
  it('lets a burst through at once, then one per interval', async () => {
    const c = clock();
    const gate = new RateGate(150, 4, c.now, c.wait);
    const times: number[] = [];
    await Promise.all(Array.from({ length: 6 }, () => gate.pass().then(() => times.push(c.state.now))));
    expect(times).toEqual([0, 0, 0, 0, 150, 300]);
  });

  it('keeps half the bucket for snapshots: the reconciler waits, an order for a snapshot does not', async () => {
    const c = clock();
    const gate = new RateGate(100, 4, c.now, c.wait);
    const order: string[] = [];
    const low = [1, 2, 3, 4].map(n => gate.pass(true).then(() => order.push(`low${n}`)));
    const high = gate.pass(false).then(() => order.push('intent'));
    await Promise.all([...low, high]);
    // Of 4 tokens, low may take only while 3 are left: two go, then the intent, then the rest as tokens come back.
    expect(order.indexOf('intent')).toBeLessThanOrEqual(2);
    expect(order).toHaveLength(5);
  });

  it('never goes faster than BloFin\'s 500 a minute over a minute', async () => {
    const c = clock();
    const gate = new RateGate(150, 20, c.now, c.wait);
    let inMinute = 0;
    while (c.state.now < 60_000) {
      await gate.pass();
      if (c.state.now < 60_000) inMinute += 1;
    }
    expect(inMinute).toBeLessThanOrEqual(420);
  });
});
