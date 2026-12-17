/**
 * The HTTP API the engine calls, as it would reach each copy on AWS or a home machine (over TLS in
 * front of it). Every `/v1` route must be signed with the engine's private key (`auth.ts`); this
 * copy holds only the public key. `/health` says only whether the copy is up.
 *
 *   PUT  /v1/snapshot        the engine's books now → `SnapshotAnswer` (200), answered at once
 *   GET  /v1/status          each sub-account: its strategy, ready, halted, last reconcile; the snapshot's age
 *   GET  /v1/positions       each sub-account's strategy, positions with their stops, and resting entries
 *   GET  /v1/events?after=N  what this copy did since N (memory only, the last 1,000)
 *   POST /v1/halt            { trader?, reason }: no new entries (exits still run)
 *   POST /v1/resume          { trader? }
 *
 * On the open internet anyone can reach it, so before any signature is checked: a body over `MAX_BODY`
 * is cut off as it streams in (`bodyLimit`: with a Content-Length or without one), and a refused request
 * is answered 401 but logged at most once a minute, with how many were not (scanners would fill the
 * journal).
 */

import type { KeyObject } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as z from 'zod/v4';
import { checkExec, SIGNATURE_HEADER, TIMESTAMP_HEADER } from './auth';
import { snapshotSchema } from './contract';
import { log } from './log';
import type { ExecService } from './service';

/** A snapshot of 20 traders with every position and entry they could hold fits well inside this. */
const MAX_BODY = 1_048_576;

/** A refused request is logged at most this often; the ones between are counted in the next line. */
const REFUSED_LOG_MS = 60_000;

export function createApp(service: ExecService, publicKey: KeyObject, now: () => number = Date.now): Hono<{ Variables: { raw: string } }> {
  const app = new Hono<{ Variables: { raw: string } }>();

  app.get('/health', async c => {
    const accounts = await service.status();
    const stale = accounts.filter(account => account.lastReconcileAt === null || now() - account.lastReconcileAt > 120_000);
    const age = service.snapshotAge();
    return c.json({ ok: stale.length === 0, mode: service.mode, name: service.name, accounts: accounts.length, stale: stale.length, snapshotAgeSeconds: age === null ? null : Math.round(age / 1000) }, stale.length ? 503 : 200);
  });

  app.use('/v1/*', bodyLimit({ maxSize: MAX_BODY, onError: c => c.json({ error: 'too large' }, 413) }));
  let refusedLoggedAt = Number.NEGATIVE_INFINITY;
  let refusedNotLogged = 0;
  app.use('/v1/*', async (c, next) => {
    const raw = c.req.method === 'GET' ? '' : await c.req.text();
    if (raw.length > MAX_BODY) return c.json({ error: 'too large' }, 413);
    const url = new URL(c.req.url);
    const problem = checkExec(publicKey, c.req.method, `${url.pathname}${url.search}`, raw, c.req.header(TIMESTAMP_HEADER), c.req.header(SIGNATURE_HEADER), now());
    if (problem) {
      if (now() - refusedLoggedAt >= REFUSED_LOG_MS) {
        log.warn('request refused', { path: url.pathname, why: problem, ...(refusedNotLogged ? { notLoggedSinceLast: refusedNotLogged } : {}) });
        refusedLoggedAt = now();
        refusedNotLogged = 0;
      } else refusedNotLogged += 1;
      return c.json({ error: problem }, 401);
    }
    c.set('raw', raw);
    await next();
  });

  app.put('/v1/snapshot', async c => {
    let body: unknown;
    try {
      body = JSON.parse(c.get('raw'));
    } catch {
      return c.json({ error: 'not JSON' }, 400);
    }
    const parsed = snapshotSchema.safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 5).map(issue => `${issue.path.join('.')}: ${issue.message}`);
      log.error('a snapshot this copy can\'t read', { issues });
      return c.json({ error: 'not a snapshot', issues }, 400);
    }
    return c.json(await service.receive(parsed.data));
  });

  app.get('/v1/status', async c => {
    const age = service.snapshotAge();
    return c.json({ name: service.name, mode: service.mode, exchange: service.exchange, seq: service.ctx.store.lastSeq(), source: service.ctx.store.source(), snapshotAgeSeconds: age === null ? null : Math.round(age / 1000), accounts: await service.status() });
  });

  app.get('/v1/positions', async c => c.json({ name: service.name, mode: service.mode, exchange: service.exchange, accounts: await service.holdings() }));

  app.get('/v1/events', c => {
    const after = c.req.query('after') ?? '0';
    if (!/^\d{1,15}$/.test(after)) return c.json({ error: 'after: a whole number' }, 400);
    const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') ?? 200) || 200));
    const events = service.ctx.store.eventsAfter(Number(after), limit);
    return c.json({ events, next: events.length ? events[events.length - 1].seq : Number(after) });
  });

  const haltBody = z.object({ trader: z.string().max(40).optional(), reason: z.string().min(1).max(300) });
  app.post('/v1/halt', async c => {
    const parsed = haltBody.safeParse(JSON.parse(c.get('raw') || '{}'));
    if (!parsed.success) return c.json({ error: 'needs a reason' }, 400);
    await service.halt(parsed.data.trader ?? null, parsed.data.reason);
    return c.json({ ok: true });
  });

  app.post('/v1/resume', async c => {
    const parsed = z.object({ trader: z.string().max(40).optional() }).safeParse(JSON.parse(c.get('raw') || '{}'));
    if (!parsed.success) return c.json({ error: 'bad body' }, 400);
    await service.resume(parsed.data.trader ?? null);
    return c.json({ ok: true });
  });

  app.onError((error, c) => {
    log.error('request failed', { path: c.req.path, error });
    return c.json({ error: 'failed' }, 500);
  });

  return app;
}
