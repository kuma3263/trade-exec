import { describe, expect, it } from 'vitest';
import { execHeaders, newKeyPair, privateKeyFrom, publicKeyFrom } from '../auth';
import { snapshotAnswerSchema } from '../contract';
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
