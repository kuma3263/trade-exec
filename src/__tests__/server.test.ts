import { describe, expect, it, vi } from 'vitest';
import { execHeaders, newKeyPair, privateKeyFrom, publicKeyFrom } from '../auth';
import { snapshotAnswerSchema } from '../contract';
import { log } from '../log';
import { createApp } from '../server';
import { btcEntry, orderPosts, row, snapshot, world } from './helpers';

const engine = newKeyPair();
const signer = privateKeyFrom(engine.privateKey);
const publicKey = publicKeyFrom(engine.publicKey);
const stranger = privateKeyFrom(newKeyPair().privateKey);

function call(app: ReturnType<typeof createApp>, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, headers?: Record<string, string>) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return app.request(`http://exec.test${path}`, {
    method, body: method === 'GET' ? undefined : text,
    headers: { 'Content-Type': 'application/json', ...(headers ?? execHeaders(signer, method, path, text)) },
  });
}

describe('the API the engine calls', () => {
  it('takes a signed snapshot and answers at once with how each sub-account is', async () => {
    const w = world();
    const app = createApp(w.service, publicKey, () => w.clock.now);
    const body = snapshot(w, { raizel: { entries: [btcEntry(w)] } });
    const response = await call(app, 'PUT', '/v1/snapshot', body, execHeaders(signer, 'PUT', '/v1/snapshot', JSON.stringify(body), w.clock.now));
    expect(response.status).toBe(200);
    const answer = snapshotAnswerSchema.parse(await response.json());
    expect(answer).toMatchObject({ name: 'test', taken: true, seq: body.seq });
    await w.service.idle();
    expect(orderPosts(w.fake)).toHaveLength(1);
  });

  it("reads a resting entry's take-profit from an engine since 2026-12-15, and a snapshot without it from an older one", async () => {
    for (const tp of ['60000', null, undefined]) {
      const w = world();
      const app = createApp(w.service, publicKey, () => w.clock.now);
      const body = snapshot(w, { raizel: { entries: [btcEntry(w, tp === undefined ? {} : { tp })] } });
      const response = await call(app, 'PUT', '/v1/snapshot', body, execHeaders(signer, 'PUT', '/v1/snapshot', JSON.stringify(body), w.clock.now));
      expect(response.status).toBe(200);
      await w.service.idle();
      expect(await row(w)).toMatchObject({ entryKey: 'd1', tp: tp ?? null });
    }
  });

  it('refuses an unsigned request, one signed by another key or for another body, and a stale one, and changes nothing', async () => {
    const w = world();
    const app = createApp(w.service, publicKey, () => w.clock.now);
    const body = snapshot(w, { raizel: { entries: [btcEntry(w)] } });
    const text = JSON.stringify(body);
    expect((await call(app, 'PUT', '/v1/snapshot', body, {})).status).toBe(401);
    expect((await call(app, 'PUT', '/v1/snapshot', body, execHeaders(stranger, 'PUT', '/v1/snapshot', text, w.clock.now))).status).toBe(401);
    expect((await call(app, 'PUT', '/v1/snapshot', body, execHeaders(signer, 'PUT', '/v1/snapshot', '{}', w.clock.now))).status).toBe(401);
    expect((await call(app, 'PUT', '/v1/snapshot', body, execHeaders(signer, 'PUT', '/v1/snapshot', text, w.clock.now - 60_000))).status).toBe(401);
    // Signed for another path.
    expect((await call(app, 'PUT', '/v1/snapshot', body, execHeaders(signer, 'PUT', '/v1/halt', text, w.clock.now))).status).toBe(401);
    await w.service.idle();
    expect(w.fake.posts).toEqual([]);
    expect(w.store.lastSeq()).toBe(0);
  });

  it('refuses something that is not a snapshot', async () => {
    const w = world();
    const app = createApp(w.service, publicKey, () => w.clock.now);
    const bad = { ...snapshot(w, {}), v: 1 };
    const response = await call(app, 'PUT', '/v1/snapshot', bad, execHeaders(signer, 'PUT', '/v1/snapshot', JSON.stringify(bad), w.clock.now));
    expect(response.status).toBe(400);
  });

  it('cuts off a body over 1 MiB before the signature is checked, with a Content-Length or streamed without one', async () => {
    const w = world();
    const app = createApp(w.service, publicKey, () => w.clock.now);
    const stated = await app.request('http://exec.test/v1/snapshot', { method: 'PUT', body: 'x'.repeat(1_048_577), headers: { 'Content-Type': 'application/json' } });
    expect(stated.status).toBe(413);
    // 64 chunks of 64 KiB (4 MiB), no Content-Length: refused, and not read to the end.
    let pulled = 0;
    const chunk = new TextEncoder().encode('x'.repeat(65_536));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 64) controller.close();
        else {
          pulled += 1;
          controller.enqueue(chunk);
        }
      },
    });
    const streamed = await app.request('http://exec.test/v1/snapshot', { method: 'PUT', body, duplex: 'half', headers: { 'Content-Type': 'application/json' } } as RequestInit);
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(64);
    const small = snapshot(w, {});
    expect((await call(app, 'PUT', '/v1/snapshot', small, execHeaders(signer, 'PUT', '/v1/snapshot', JSON.stringify(small), w.clock.now))).status).toBe(200);
  });

  it('answers every refused request, and logs one a minute with how many it did not', async () => {
    const w = world();
    const app = createApp(w.service, publicKey, () => w.clock.now);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 5; i += 1) expect((await call(app, 'GET', '/v1/status', undefined, {})).status).toBe(401);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][1]).toEqual({ path: '/v1/status', why: expect.any(String) });
      w.clock.now += 60_000;
      expect((await call(app, 'GET', '/v1/status', undefined, {})).status).toBe(401);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1][1]).toMatchObject({ notLoggedSinceLast: 4 });
    } finally {
      warn.mockRestore();
    }
  });

  it('serves its status and its event feed from a point on', async () => {
    const w = world();
    const app = createApp(w.service, publicKey, () => w.clock.now);
    const body = snapshot(w, { raizel: { entries: [btcEntry(w)] } });
    await call(app, 'PUT', '/v1/snapshot', body, execHeaders(signer, 'PUT', '/v1/snapshot', JSON.stringify(body), w.clock.now));
    await w.service.idle();
    const status = await (await call(app, 'GET', '/v1/status', undefined, execHeaders(signer, 'GET', '/v1/status', '', w.clock.now))).json();
    expect(status).toMatchObject({ name: 'test', seq: body.seq, source: body.source, snapshotAgeSeconds: 0 });
    const first = await (await call(app, 'GET', '/v1/events?after=0', undefined, execHeaders(signer, 'GET', '/v1/events?after=0', '', w.clock.now))).json() as { events: { kind: string }[]; next: number };
    expect(first.events.map(event => event.kind)).toContain('ORDER');
    const path = `/v1/events?after=${first.next}`;
    const rest = await (await call(app, 'GET', path, undefined, execHeaders(signer, 'GET', path, '', w.clock.now))).json() as { events: unknown[]; next: number };
    expect(rest).toEqual({ events: [], next: first.next });
  });

  it('halts new entries on command, and lets them again', async () => {
    const w = world();
    const app = createApp(w.service, publicKey, () => w.clock.now);
    const halt = { reason: 'testing' };
    expect((await call(app, 'POST', '/v1/halt', halt, execHeaders(signer, 'POST', '/v1/halt', JSON.stringify(halt), w.clock.now))).status).toBe(200);
    const body = snapshot(w, { raizel: { entries: [btcEntry(w)] } });
    await call(app, 'PUT', '/v1/snapshot', body, execHeaders(signer, 'PUT', '/v1/snapshot', JSON.stringify(body), w.clock.now));
    await w.service.idle();
    expect(orderPosts(w.fake)).toEqual([]);
    await call(app, 'POST', '/v1/resume', {}, execHeaders(signer, 'POST', '/v1/resume', '{}', w.clock.now));
    const again = snapshot(w, { raizel: { entries: [btcEntry(w)] } });
    await call(app, 'PUT', '/v1/snapshot', again, execHeaders(signer, 'PUT', '/v1/snapshot', JSON.stringify(again), w.clock.now));
    await w.service.idle();
    expect(orderPosts(w.fake)).toHaveLength(1);
  });
});
