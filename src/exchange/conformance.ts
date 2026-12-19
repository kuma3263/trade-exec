/**
 * The exchange suite (the conformance check): proves an exchange client keeps every promise in
 * `types.ts`, and does what the service needs of it, by trading the smallest size on one sub-account,
 * then putting everything back. It runs
 *
 * - in the tests, against each client and its fake exchange (`exchange.test.ts`, `exchange-bybit.test.ts`);
 * - by hand, `pnpm conformance -- --trader <name> --yes`, against the exchange itself with that
 *   trader's key, on its demo (`"mode": "demo"` in the config). A client of any exchange but BloFin
 *   must pass it on this machine before the service runs on that exchange (`proofs.ts`). On live
 *   (`--live`) it costs a few taker fees on the smallest size.
 *
 * Each step is one promise. The instrument must be flat on the sub-account first (no position, no
 * order, no stop); whatever a step leaves behind is cancelled or closed at the end, failed or not.
 *
 * Besides the promises, it holds the client to what the BloFin client was found to need on BloFin's
 * demo beside the service (December 2026): a post-only entry the book moved through is accepted and
 * then cancelled, and the order shows as cancelled within the looks the service gives it (else the
 * service can't work the entry at the book, and loses it); the best bid is the book's now (BloFin's
 * ticker lagged its book); a refused key is `KeyRejected` and nothing more is sent with it; the stop-loss
 * an entry leaves on its position runs at the market when the price gets there; fills come newest
 * first with ids of their own.
 *
 * On an exchange whose entries are fill-or-kill (`Exchange.fillOrKillEntries`: MEXC, whose attached
 * stop protects an order only once all of it has filled), no entry rests, so the steps of a resting
 * entry (it rests, its stop moves, it cancels, a post-only one that would take, one at the bid) are
 * replaced by one: a fill-or-kill entry that can't fill is cancelled with nothing filled, and found by
 * our id. The guard must also refuse a post-only entry there, and the entries that fill are
 * fill-or-kill (`suiteSteps(true)`).
 *
 * What it can't prove: a partly filled entry's protection. No exchange lets a test make a partial fill
 * at will, so a client must get it right from its exchange's documentation, and the reconciler puts a
 * stop on any position it finds without one (AGENTS.md, the stop-loss rule, layer 7).
 *
 * With `fills: false` it stops before anything can fill: the steps up to the cancel (an entry 20%
 * under the price, with its stop-loss, moved and cancelled), then the clean-up. That is `pnpm
 * verify`, the key test of every trader's sub-account: no fee, nothing held.
 */

import { randomBytes } from 'node:crypto';
import { ceilTo, type Dec, d, floorTo, plain } from '../decimal';
import { POST_ONLY_LOOK_MS, POST_ONLY_LOOKS } from '../executor';
import { sleep, toErrorMessage } from '../util';
import { DuplicateClientId, ExchangeError, isRefusal, KeyRejected } from './errors';
import { UnprotectedOrderError } from './guard';
import type { Exchange, FillInfo, InstrumentInfo, OrderInfo, Side } from './types';

/** What `markSuiteFills` needs of the copy's state file (`Store`). */
export interface FillMarks {
  fillsAfter(trader: string): Promise<number>;
  addFills(trader: string, fills: FillInfo[], after: number): Promise<unknown>;
}

export interface StepResult {
  step: string;
  ok: boolean;
  detail: string;
}

/**
 * Raise it when the suite asks more of a client: a proof from an older suite no longer lets the
 * service run on that exchange (`proofs.ts`). 2: the made-up key, the post-only that would take, the
 * bid, the stop that runs, the order of fills (2026-12-17).
 */
export const SUITE_VERSION = 2;

/** Every step of the full suite, by name: a pass is every one of them run, and ok. */
export const STEPS = {
  publicData: 'public data: the instrument and its price',
  key: 'the key and the sub-account',
  madeUpKey: 'a made-up key is refused as KeyRejected, and nothing more is sent with it',
  guard: 'the guard refuses an order with no stop-loss, and a market order, before any request',
  rests: 'a post-only entry rests with its stop-loss, listed and found by our id',
  stopMoves: 'the entry\'s stop-loss moves, and is never removed',
  duplicate: 'a clientOrderId already used is refused as a duplicate',
  cancel: 'cancel: cancelled, then gone; the order shows as cancelled',
  wouldTake: 'a post-only entry that would take is cancelled by the exchange, and shows as cancelled at once',
  atTheBid: 'the best bid is the book\'s: a post-only buy there rests',
  fills: 'a limit across the spread fills, and its stop-loss protects the position at once',
  newStop: 'a new stop goes on, then the old one comes off; a second cancel is gone',
  takeProfit: 'a reduce-only take-profit rests, and cancels',
  close: 'a reduce-only limit across the spread closes the position; both fills are listed',
  stopGoes: 'with no position left, its stop-loss goes too',
  stopRuns: 'the entry\'s stop-loss runs at the market when the price reaches it',
  fillsOrder: 'fills come newest first, each with its own id',
  reduceOnly: 'a reduce-only order with no position opens nothing',
  cleanUp: 'clean up',
} as const;

/** The step on an exchange whose entries are fill-or-kill, in place of the resting entry's. */
export const FILL_OR_KILL_STEP = 'a fill-or-kill entry that can\'t fill is cancelled with nothing filled, and found by our id';

/** Every step a full pass runs: on an exchange whose entries are fill-or-kill, no resting entry's. */
export function suiteSteps(fillOrKill = false): string[] {
  if (!fillOrKill) return Object.values(STEPS);
  const resting: string[] = [STEPS.rests, STEPS.stopMoves, STEPS.cancel, STEPS.wouldTake, STEPS.atTheBid];
  return Object.values(STEPS).flatMap(name => (name === STEPS.rests ? [FILL_OR_KILL_STEP] : resting.includes(name) ? [] : [name]));
}

/** Whether `results` are a full pass of the suite (`suiteSteps`): every step run, and every one ok. */
export const suitePassed = (results: StepResult[], fillOrKill = false): boolean => suiteSteps(fillOrKill).every(name => results.some(result => result.step === name && result.ok));

export interface ConformanceOptions {
  /** A USDT perpetual the exchange lists, flat on this sub-account: BTC-USDT by default. */
  instId?: string;
  /** How long to wait for an order that crosses the spread to fill, and for a list to show a change. */
  settleMs?: number;
  wait?: (ms: number) => Promise<void>;
  /** Called with each step's result as it is known. */
  report?: (result: StepResult) => void;
  /** False: only the steps where nothing can fill, then the clean-up (`pnpm verify`). Default true. */
  fills?: boolean;
  /**
   * A client of this exchange connected with a made-up key, for the step that it is refused as
   * `KeyRejected`. Left out, that step is not run, and the run is not a full pass.
   */
  stranger?: Exchange;
  /** How long "the stop runs" waits for the price to reach the stop: 8 minutes by default. */
  triggerWaitMs?: number;
  /** How often it looks meanwhile: every 5 s by default. */
  pollMs?: number;
  /** For the tests, whose fake price moves only when told: called while waiting for the price to reach `stop`. */
  moveMarket?: (instId: string, stop: string) => void | Promise<void>;
}

const newId = (): string => randomBytes(16).toString('hex');

class StepFailed extends Error {}

const errorText = (error: unknown): string => (error instanceof ExchangeError ? `${error.constructor.name} ${error.code} ${error.detail}` : toErrorMessage(error));

export async function runConformance(client: Exchange, options: ConformanceOptions = {}): Promise<StepResult[]> {
  const instId = options.instId ?? 'BTC-USDT';
  const settleMs = options.settleMs ?? 20_000;
  const wait = options.wait ?? sleep;
  const results: StepResult[] = [];
  const placed: string[] = [];
  /** Entries on this exchange are fill-or-kill: none rests. */
  const fillOrKill = client.fillOrKillEntries === true;
  const entryType = fillOrKill ? ('fok' as const) : ('limit' as const);
  const startedAt = Date.now();
  let spec: InstrumentInfo | null = null;

  const step = async (name: string, body: () => Promise<string>): Promise<boolean> => {
    let result: StepResult;
    try {
      result = { step: name, ok: true, detail: await body() };
    } catch (error) {
      result = { step: name, ok: false, detail: toErrorMessage(error) };
    }
    results.push(result);
    options.report?.(result);
    return result.ok;
  };
  const expect = (condition: unknown, why: string): void => {
    if (!condition) throw new StepFailed(why);
  };
  /** Polls `read` until `done` holds, up to settleMs. */
  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
    const started = Date.now();
    for (let tries = 0; ; tries++) {
      const value = await read();
      if (done(value) || Date.now() - started > settleMs || tries > 40) return value;
      await wait(Math.min(1_000, settleMs / 10));
    }
  };
  const tick = () => d(spec!.tickSize);
  const down = (price: Dec) => plain(floorTo(price, tick()));
  const up = (price: Dec) => plain(ceilTo(price, tick()));
  const book = async () => {
    const ticker = await client.ticker(instId);
    const last = d(ticker.last);
    return { last, bid: ticker.bid ? d(ticker.bid) : last, ask: ticker.ask ? d(ticker.ask) : last };
  };
  const held = async () => (await client.positions(instId))[0] ?? null;
  /** The order by our id, looked up as the service looks after placing a post-only entry (`crossedOnArrival` in executor.ts). */
  const lookUp = async (clientOrderId: string): Promise<OrderInfo | null> => {
    for (let look = 0; look < POST_ONLY_LOOKS; look++) {
      if (look) await wait(POST_ONLY_LOOK_MS);
      const found = await client.findOrder(instId, clientOrderId);
      if (found) return found;
    }
    return null;
  };
  /** Closes what the sub-account holds on the instrument with a reduce-only limit across the spread; then the stops left with it. */
  const flatten = async (): Promise<string[]> => {
    const done: string[] = [];
    const position = await held();
    if (position) {
      const { bid, ask } = await book();
      const long = d(position.contracts).gt(0);
      let refused = '';
      try {
        await client.placeOrder({ instId, side: long ? 'sell' : 'buy', type: 'limit', price: long ? down(bid.mul('0.99')) : up(ask.mul('1.01')), size: plain(d(position.contracts).abs()), reduceOnly: true, clientOrderId: newId() });
      } catch (error) {
        refused = ` (the close was refused: ${errorText(error)})`;
      }
      const after = refused ? await held() : await until(held, row => row === null);
      if (after) {
        // Not closed: it keeps a stop-loss, put on now 3% away if it has none.
        let kept = 'its stop-loss stays on';
        if (!(await client.stops(instId)).length) {
          const stop = long ? down(bid.mul('0.97')) : up(ask.mul('1.03'));
          try {
            await client.placeStop({ instId, side: long ? 'sell' : 'buy', trigger: stop, clientOrderId: newId() });
            kept = `it had no stop-loss: one put on at ${stop}`;
          } catch (error) {
            kept = `IT HAS NO STOP-LOSS, and one could not be put on (${errorText(error)})`;
          }
        }
        done.push(`COULD NOT CLOSE ${after.contracts} contracts${refused}: close them by hand; ${kept}`);
      } else done.push('closed the position');
    }
    if (!(await held())) for (const row of await client.stops(instId)) if ((await client.cancelStop(instId, row.stopId)) === 'cancelled') done.push(`cancelled stop ${row.stopId}`);
    return done;
  };
  /** The last step, failed or not: cancels what this check placed, closes what it holds, and the stops left with it. */
  const cleanUp = () => step(STEPS.cleanUp, async () => {
    const done: string[] = [];
    for (const order of await client.openOrders(instId)) {
      if (order.clientOrderId && placed.includes(order.clientOrderId) && (await client.cancelOrder(instId, order.orderId)) === 'cancelled') done.push(`cancelled order ${order.orderId}`);
    }
    done.push(...(await flatten()));
    return done.length ? done.join('; ') : 'nothing was left';
  });

  // ─── before anything is placed ──────────────────────────────────────

  if (!(await step(STEPS.publicData, async () => {
    const all = await client.instruments();
    spec = all.find(row => row.instId === instId) ?? null;
    expect(spec, `the exchange lists no ${instId} (it lists ${all.length} instruments, such as ${all.slice(0, 3).map(row => row.instId).join(', ')})`);
    expect(spec!.live, `${instId} is not open for trading`);
    for (const field of ['contractValue', 'lotSize', 'minSize', 'tickSize'] as const) expect(d(spec![field]).gt(0), `${field} is ${spec![field]}`);
    const { last, bid, ask } = await book();
    expect(last.gt(0), 'no last price');
    expect(bid.lte(ask), `the bid ${bid} is above the ask ${ask}`);
    return `${instId}: ${spec!.contractValue} a contract, lots of ${spec!.lotSize}, at least ${spec!.minSize}${spec!.minNotional ? ` and ${spec!.minNotional} USDT` : ''}, tick ${spec!.tickSize}, up to ${spec!.maxLeverage}x; last ${plain(last)}`;
  }))) return results;

  if (!(await step(STEPS.key, async () => {
    const key = await client.keyInfo();
    expect(key.canTrade, 'the key is read-only');
    const modes = await client.modes();
    expect(modes.oneWay && modes.isolated, `not one-way with isolated margin (${modes.detail}): pnpm setup-accounts -- --yes`);
    const balance = await client.balance();
    expect(d(balance.available).gt(0), `nothing available (equity ${balance.equity})`);
    const busy = [(await client.positions(instId)).length && 'a position', (await client.openOrders(instId)).length && 'orders', (await client.stops(instId)).length && 'stops'].filter(Boolean);
    expect(!busy.length, `${instId} is not flat on this sub-account (${busy.join(', ')}): use another --instrument, or a sub-account with nothing on it`);
    await client.setLeverage(instId, Math.min(5, spec!.maxLeverage));
    return `a ${key.subAccount === false ? 'MAIN ACCOUNT' : key.subAccount ? 'sub-account' : 'possibly main account'} key, bound to ${key.ipCount ?? 'an unknown number of'} IP address${key.ipCount === 1 ? '' : 'es'}; ${modes.detail}; available ${balance.available} USDT; leverage set to ${Math.min(5, spec!.maxLeverage)}x`;
  }))) return results;

  // The smallest order, or more where the exchange also takes no order worth under a minimum value
  // (MEXC: 5 USDT, which refused 1 contract of BTC, 4.46 USDT, on the first live run): worked out at 70%
  // of the bid, under the lowest price any order of the suite opens at.
  let size = spec!.minSize;
  if (spec!.minNotional && d(spec!.minNotional).gt(0)) {
    const { bid } = await book();
    const byValue = ceilTo(d(spec!.minNotional).div(d(spec!.contractValue).mul(bid.mul('0.7'))), d(spec!.lotSize));
    if (byValue.gt(d(spec!.minSize))) size = plain(byValue);
  }

  // A refused key must stop the client: the service then says so once and sends nothing more with it
  // until a restart (a key refused for its IP was said on every pass before 2026-12-11).
  if (options.stranger) {
    const stranger = options.stranger;
    await step(STEPS.madeUpKey, async () => {
      let first: KeyRejected | null = null;
      try {
        await stranger.keyInfo();
        throw new StepFailed('a made-up key was accepted');
      } catch (error) {
        if (error instanceof StepFailed) throw error;
        if (!(error instanceof KeyRejected)) throw new StepFailed(`refused, but as ${errorText(error)}, not KeyRejected: the service would go on sending with a key the exchange refuses`);
        first = error;
      }
      expect(stranger.keyRejected, 'refused, but the client\'s keyRejected is still false');
      const sent = stranger.requests;
      try {
        await stranger.balance();
        throw new StepFailed('a second call with the refused key went through');
      } catch (error) {
        if (error instanceof StepFailed) throw error;
        if (!(error instanceof KeyRejected)) throw new StepFailed(`the second call failed as ${errorText(error)}, not KeyRejected`);
      }
      expect(stranger.requests === sent, `${stranger.requests - sent} more request(s) went out with the refused key`);
      return `refused as KeyRejected (${first!.code} ${first!.detail}); nothing more was sent with it`;
    });
  }

  await step(STEPS.guard, async () => {
    const before = client.requests;
    const { bid } = await book();
    const sent = client.requests;
    for (const order of [
      { instId, side: 'buy' as Side, type: entryType as 'limit', price: down(bid.mul('0.8')), size, reduceOnly: false, clientOrderId: newId() },
      { instId, side: 'buy' as Side, type: 'market' as 'limit', price: down(bid.mul('0.8')), size, reduceOnly: false, clientOrderId: newId(), stop: down(bid.mul('0.7')) },
      // Where the stop protects only a whole fill, an entry that could fill in part is refused too.
      ...(fillOrKill ? [{ instId, side: 'buy' as Side, type: 'post_only' as const, price: down(bid.mul('0.8')), size, reduceOnly: false, clientOrderId: newId(), stop: down(bid.mul('0.7')) }] : []),
    ]) {
      try {
        await client.placeOrder(order);
        placed.push(order.clientOrderId);
        throw new StepFailed(`a ${order.type} ${order.type === 'post_only' ? 'entry' : 'order'}${order.stop ? '' : ' with no stop'} was accepted`);
      } catch (error) {
        if (!(error instanceof UnprotectedOrderError)) throw error;
      }
    }
    expect(client.requests === sent, `${client.requests - sent} request(s) went out`);
    return `refused, and nothing sent (${sent - before} request${sent - before === 1 ? '' : 's'} for the price)`;
  });

  // ─── a resting entry ────────────────────────────────────────────────

  let restingId: string | null = null;
  let restingOrder: string | null = null;
  if (fillOrKill) {
    // Nothing rests on this exchange: a fill-or-kill entry far under the price is cancelled at once.
    await step(FILL_OR_KILL_STEP, async () => {
      const { bid } = await book();
      const price = down(bid.mul('0.8'));
      const stop = down(bid.mul('0.76'));
      restingId = newId();
      placed.push(restingId);
      const { orderId } = await client.placeOrder({ instId, side: 'buy', type: 'fok', price, size, reduceOnly: false, clientOrderId: restingId, stop });
      const found = await until(() => client.findOrder(instId, restingId!), row => row !== null && row.state !== 'open');
      expect(found, 'findOrder() did not find it by its clientOrderId');
      expect(found!.orderId === orderId, `found as order ${found!.orderId}, placed as ${orderId}`);
      expect(found!.state === 'canceled' && d(found!.filled).isZero(), `found ${found!.state}, filled ${found!.filled}: a fill-or-kill limit that can't fill must be cancelled with nothing filled`);
      expect(!(await held()), 'it filled');
      expect(!(await client.openOrders(instId)).some(row => row.clientOrderId === restingId), 'it rests in openOrders()');
      return `buy ${size} at ${price}, 20% under the price, stop ${stop}: cancelled by the exchange with nothing filled, and found by our id`;
    });
  } else await step(STEPS.rests, async () => {
    const { bid } = await book();
    const price = down(bid.mul('0.8'));
    const stop = down(bid.mul('0.76'));
    restingId = newId();
    placed.push(restingId);
    restingOrder = (await client.placeOrder({ instId, side: 'buy', type: 'post_only', price, size, reduceOnly: false, clientOrderId: restingId, stop })).orderId;
    const listed = (await until(() => client.openOrders(instId), rows => rows.some(row => row.clientOrderId === restingId))).find(row => row.clientOrderId === restingId);
    expect(listed, 'not in openOrders()');
    expect(listed!.orderId === restingOrder, `listed as order ${listed!.orderId}, placed as ${restingOrder}`);
    expect(!listed!.reduceOnly && listed!.type === 'post_only', `listed as ${listed!.type}${listed!.reduceOnly ? ', reduce-only' : ''}`);
    expect(listed!.stop !== null && d(listed!.stop).eq(d(stop)), `its stop is ${listed!.stop}, not ${stop}`);
    expect(d(listed!.size).eq(d(size)) && d(listed!.filled).eq(0), `size ${listed!.size}, filled ${listed!.filled}`);
    const found = await client.findOrder(instId, restingId);
    expect(found?.orderId === restingOrder, 'findOrder() did not find it by its clientOrderId');
    return `buy ${size} at ${price}, stop ${stop}: listed, and found by id`;
  });

  if (!fillOrKill) await step(STEPS.stopMoves, async () => {
    expect(restingOrder, 'no resting entry');
    const { bid } = await book();
    const stop = down(bid.mul('0.75'));
    await client.moveEntryStop({ instId, orderId: restingOrder!, stop, requestId: newId() });
    const listed = (await until(() => client.openOrders(instId), rows => rows.some(row => row.orderId === restingOrder && row.stop !== null && d(row.stop).eq(d(stop))))).find(row => row.orderId === restingOrder);
    expect(listed?.stop && d(listed.stop).eq(d(stop)), `its stop is ${listed?.stop}, not ${stop}`);
    // The service knows its entries by our id: an exchange that gives the order a new one when its stop moves would lose it.
    expect(listed?.clientOrderId === restingId, `after the move it carries the id ${listed?.clientOrderId}, not ours (${restingId})`);
    try {
      await client.moveEntryStop({ instId, orderId: restingOrder!, stop: '0', requestId: newId() });
      throw new StepFailed('a stop of 0 (removed) was accepted');
    } catch (error) {
      if (!(error instanceof UnprotectedOrderError)) throw error;
    }
    return `moved to ${stop}; a removal was refused`;
  });

  await step(STEPS.duplicate, async () => {
    expect(restingId, 'no resting entry');
    const { bid } = await book();
    try {
      await client.placeOrder({ instId, side: 'buy', type: fillOrKill ? 'fok' : 'post_only', price: down(bid.mul('0.8')), size, reduceOnly: false, clientOrderId: restingId!, stop: down(bid.mul('0.76')) });
    } catch (error) {
      if (error instanceof DuplicateClientId) return 'DuplicateClientId';
      throw new StepFailed(`refused, but as ${errorText(error)}, not DuplicateClientId`);
    }
    throw new StepFailed('the same id was placed twice: an order lost on the way would be placed again');
  });

  if (!fillOrKill) await step(STEPS.cancel, async () => {
    expect(restingOrder, 'no resting entry');
    const first = await client.cancelOrder(instId, restingOrder!);
    expect(first === 'cancelled', `the first cancel said ${first}`);
    const second = await client.cancelOrder(instId, restingOrder!);
    expect(second === 'gone', `the second cancel said ${second}`);
    const rows = await until(() => client.openOrders(instId), list => !list.some(row => row.orderId === restingOrder));
    expect(!rows.some(row => row.orderId === restingOrder), 'still in openOrders()');
    const found = await until(() => client.findOrder(instId, restingId!), row => row?.state === 'canceled');
    expect(found?.state === 'canceled', `findOrder() shows it ${found ? found.state : 'nowhere'}`);
    return 'cancelled, gone, and found as canceled';
  });

  // ─── what may fill (not with fills: false) ──────────────────────────

  if (options.fills === false) {
    await cleanUp();
    return results;
  }

  // BloFin cancels a post-only order that would take liquidity (`cancel_by_post_only_depth`). The
  // service then works the entry at the book (`placeLimit` in converge.ts, since 2026-12-11), but only
  // when the first look at the order finds it cancelled with nothing filled (`crossedOnArrival`).
  if (!fillOrKill) await step(STEPS.wouldTake, async () => {
    const { bid, ask } = await book();
    const price = up(ask.mul('1.002'));
    const id = newId();
    placed.push(id);
    try {
      await client.placeOrder({ instId, side: 'buy', type: 'post_only', price, size, reduceOnly: false, clientOrderId: id, stop: down(bid.mul('0.97')) });
    } catch (error) {
      if (isRefusal(error)) {
        throw new StepFailed(`the exchange refused it (${error.code} ${error.detail}). The service expects it accepted and then cancelled, as BloFin does: it then works the entry at the book. Refused, an entry the book moved through is dropped as refused, and the trade is missed`);
      }
      throw error;
    }
    const found = await lookUp(id);
    const position = await held();
    expect(!position, `it filled (${position?.contracts} contracts held): a post-only order must never take liquidity`);
    expect(found, `findOrder() did not find it in ${POST_ONLY_LOOKS} looks ${POST_ONLY_LOOK_MS} ms apart, as the service looks: the service would take it for a resting entry, and miss the trade`);
    expect(found!.state === 'canceled' && d(found!.filled).isZero(), `the first look found it ${found!.state}, filled ${found!.filled}: the service only works an entry at the book when that look finds it canceled with nothing filled`);
    return `buy at ${price}, past the ask ${plain(ask)}: cancelled by the exchange, and found canceled`;
  });

  // Every post-only order is priced from the ticker's bid and ask. BloFin's ticker lagged its book
  // about one read in ten, and an order priced off it crossed and was cancelled; its client reads the
  // book. A cross can still happen when the book moves between the read and the order: three tries.
  if (!fillOrKill) await step(STEPS.atTheBid, async () => {
    const crossed: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const { bid } = await book();
      const price = down(bid);
      const id = newId();
      placed.push(id);
      const { orderId } = await client.placeOrder({ instId, side: 'buy', type: 'post_only', price, size, reduceOnly: false, clientOrderId: id, stop: down(bid.mul('0.97')) });
      const cancelled = await client.cancelOrder(instId, orderId);
      const position = await held();
      if (position) {
        await flatten();
        return `${crossed.length ? `${crossed.join('; ')}; then ` : ''}a buy at ${price} filled at once (someone sold into it): the price was the book's; closed again`;
      }
      if (cancelled === 'cancelled') return `${crossed.length ? `${crossed.join('; ')}; then ` : ''}a buy at ${price} rested, and was cancelled`;
      crossed.push(`a buy at ${price} was cancelled on arrival`);
    }
    throw new StepFailed(`${crossed.join('; ')}: three times, so the bid the client reads is not the book's best now (BloFin's ticker lagged its book; its client reads the book)`);
  });

  // ─── a position ─────────────────────────────────────────────────────

  let stopAt: string | null = null;
  const entryId = newId();
  let entryOrder: string | null = null;
  const entered = await step(STEPS.fills, async () => {
    const { ask, last } = await book();
    const price = up(ask.mul('1.002'));
    stopAt = down(last.mul('0.97'));
    placed.push(entryId);
    ({ orderId: entryOrder } = await client.placeOrder({ instId, side: 'buy', type: entryType, price, size, reduceOnly: false, clientOrderId: entryId, stop: stopAt }));
    const position = await until(held, row => row !== null && d(row.contracts).gte(d(size)));
    expect(position && d(position.contracts).eq(d(size)), `holds ${position?.contracts ?? 'nothing'} after ${settleMs / 1000} s, not ${size}`);
    const stops = await until(() => client.stops(instId), rows => rows.some(row => row.trigger !== null && d(row.trigger).eq(d(stopAt!))));
    expect(stops.some(row => row.trigger !== null && d(row.trigger).eq(d(stopAt!))), `stops() shows ${stops.map(row => row.trigger).join(', ') || 'no stop'}, not the entry's ${stopAt}: a filled entry must leave its stop-loss on the position`);
    return `bought ${size} at up to ${price}; holds ${position!.contracts} at ${position!.entryPrice}, stop ${stopAt} on the position`;
  });

  if (entered) {
    await step(STEPS.newStop, async () => {
      const before = await client.stops(instId);
      const { last } = await book();
      const trigger = down(last.mul('0.96'));
      const placedStop = await client.placeStop({ instId, side: 'sell', trigger, clientOrderId: newId() });
      const both = await until(() => client.stops(instId), rows => rows.some(row => row.trigger !== null && d(row.trigger).eq(d(trigger))));
      expect(both.some(row => row.trigger !== null && d(row.trigger).eq(d(trigger))), `stops() shows ${both.map(row => row.trigger).join(', ')}, not the new ${trigger}`);
      // An exchange that keeps one stop on a position (MEXC) moves it to the new price: that one stays.
      for (const old of before.filter(row => row.stopId !== placedStop.stopId)) {
        const first = await client.cancelStop(instId, old.stopId);
        expect(first === 'cancelled', `cancelling the old stop said ${first}`);
        const again = await client.cancelStop(instId, old.stopId);
        expect(again === 'gone', `cancelling it again said ${again}`);
      }
      const after = await until(() => client.stops(instId), rows => rows.length === 1);
      expect(after.length === 1 && after[0].trigger !== null && d(after[0].trigger).eq(d(trigger)), `left: ${after.map(row => row.trigger).join(', ')}`);
      const off = before.filter(row => row.stopId !== placedStop.stopId).length;
      return `stop ${trigger} on (${placedStop.stopId ?? 'no id given'}), ${off ? `${off} old one${off === 1 ? '' : 's'} off` : 'moved there in place'}`;
    });

    await step(STEPS.takeProfit, async () => {
      const { ask } = await book();
      const price = up(ask.mul('1.2'));
      const id = newId();
      placed.push(id);
      const { orderId } = await client.placeOrder({ instId, side: 'sell', type: 'post_only', price, size, reduceOnly: true, clientOrderId: id });
      const listed = (await until(() => client.openOrders(instId), rows => rows.some(row => row.orderId === orderId))).find(row => row.orderId === orderId);
      expect(listed?.reduceOnly, listed ? 'listed, but not reduce-only' : 'not in openOrders()');
      expect((await client.cancelOrder(instId, orderId)) === 'cancelled', 'not cancelled');
      return `sell ${size} at ${price}, reduce-only: rested and cancelled`;
    });

    await step(STEPS.close, async () => {
      const since = Date.now() - 600_000;
      const { bid } = await book();
      const id = newId();
      placed.push(id);
      const { orderId: closeOrder } = await client.placeOrder({ instId, side: 'sell', type: 'limit', price: down(bid.mul('0.998')), size, reduceOnly: true, clientOrderId: id });
      const position = await until(held, row => row === null);
      expect(position === null, `still holds ${position?.contracts}`);
      // By the exchange's order id: BloFin's fills carry no clientOrderId.
      const mine = (row: FillInfo) => row.instId === instId && (row.orderId === entryOrder || row.orderId === closeOrder);
      const fills = await until(() => client.fills(since), rows => rows.filter(mine).length >= 2);
      const ours = fills.filter(mine);
      expect(ours.some(row => row.orderId === entryOrder) && ours.some(row => row.orderId === closeOrder), `fills() lists ${ours.length} of the two orders' fills (by their order ids)`);
      expect(ours.every(row => d(row.contracts).gt(0) && d(row.price).gt(0) && row.at > 0), 'a fill with no size, price or time');
      return `flat; fills listed: ${ours.map(row => `${row.side} ${row.contracts} at ${row.price}, fee ${row.fee}`).join('; ')}`;
    });

    await step(STEPS.stopGoes, async () => {
      // Never a stop off a position still held: on MEXC's first live run (2026-12-17) the close before
      // this step failed, and this step took the stop off the 2 contracts it left.
      expect(!(await held()), 'the position is still held, so its stop-loss stays on');
      const left = await until(() => client.stops(instId), rows => rows.length === 0);
      if (!left.length) return 'the exchange cancelled it with the position';
      for (const row of left) await client.cancelStop(instId, row.stopId);
      return `the exchange left ${left.length} stop${left.length === 1 ? '' : 's'}: cancelled now (the service does this itself each pass)`;
    });

    // The one order that runs at the market. Its stop starts a little under the price; each minute
    // the price stays above it, a new stop goes on 2 ticks under the bid and the old one comes off (the
    // service's order), until the price reaches it or the time runs out.
    await step(STEPS.stopRuns, async () => {
      expect(!(await held()), 'the sub-account still holds a position from the steps before');
      const waitMs = options.triggerWaitMs ?? 480_000;
      const pollMs = options.pollMs ?? 5_000;
      const seen = new Set((await client.fills(startedAt - 600_000)).map(row => row.tradeId));
      const { ask, bid, last } = await book();
      const share = last.mul('0.0003');
      const gap = share.gt(tick().mul(3)) ? share : tick().mul(3);
      let stop = down(bid.minus(gap));
      const id = newId();
      placed.push(id);
      const { orderId: entry } = await client.placeOrder({ instId, side: 'buy', type: entryType, price: up(ask.mul('1.002')), size, reduceOnly: false, clientOrderId: id, stop });
      const opened = await until(held, row => row !== null);
      const entryFilled = async () => (await client.fills(startedAt - 600_000)).some(row => row.orderId === entry);
      expect(opened || (await entryFilled()), `the entry did not fill in ${settleMs / 1000} s`);
      let moved = 0;
      for (let poll = 1; (await held()) && poll * pollMs <= waitMs; poll++) {
        await options.moveMarket?.(instId, stop);
        await wait(pollMs);
        if (poll % Math.max(1, Math.round(60_000 / pollMs)) !== 0 || !(await held())) continue;
        const now = await book();
        const closer = down((now.last.lt(now.bid) ? now.last : now.bid).minus(tick().mul(2)));
        if (!d(closer).gt(d(stop))) continue;
        const before = await client.stops(instId);
        let kept: string | null = null;
        try {
          kept = (await client.placeStop({ instId, side: 'sell', trigger: closer, clientOrderId: newId() })).stopId;
        } catch (error) {
          if (isRefusal(error)) continue; // the price went under it meanwhile: the stop on now should run
          throw error;
        }
        for (const old of before) if (old.stopId !== kept) await client.cancelStop(instId, old.stopId);
        stop = closer;
        moved += 1;
      }
      const still = await held();
      expect(!still, `the price did not reach the stop (${stop}) in ${Math.round(waitMs / 60_000)} minutes, so it is not proven: run the suite again when ${instId} moves`);
      const fills = await until(() => client.fills(startedAt - 600_000), rows => rows.some(row => !seen.has(row.tradeId) && row.instId === instId && row.side.toLowerCase() === 'sell'));
      const closing = fills.filter(row => !seen.has(row.tradeId) && row.instId === instId && row.side.toLowerCase() === 'sell');
      expect(closing.length, 'the position is gone, but fills() shows no sell that closed it');
      const price = d(closing[0].price);
      expect(price.sub(d(stop)).abs().lte(d(stop).mul('0.01')), `it closed at ${closing[0].price}, more than 1% from the stop ${stop}`);
      for (const row of await client.stops(instId)) await client.cancelStop(instId, row.stopId);
      return `long ${size} with its stop at ${stop}${moved ? ` (brought up ${moved} time${moved === 1 ? '' : 's'})` : ''}: the price reached it, and it closed at ${closing[0].price}`;
    });

    await step(STEPS.fillsOrder, async () => {
      const rows = await client.fills(startedAt - 600_000);
      const ours = rows.filter(row => row.instId === instId);
      expect(ours.length >= 4, `fills() lists ${ours.length} fills on ${instId} since the suite began, not the 4 it made at least`);
      for (let i = 1; i < rows.length; i++) expect(rows[i - 1].at >= rows[i].at, `not newest first: a fill of ${new Date(rows[i - 1].at).toISOString()} comes before one of ${new Date(rows[i].at).toISOString()}`);
      expect(new Set(rows.map(row => row.tradeId)).size === rows.length, 'two fills share a tradeId: the service would report one of them twice, or never');
      return `${ours.length} fills on ${instId}, newest first, each tradeId its own`;
    });
  }

  await step(STEPS.reduceOnly, async () => {
    const { ask } = await book();
    const id = newId();
    placed.push(id);
    try {
      await client.placeOrder({ instId, side: 'sell', type: 'limit', price: down(ask.mul('0.99')), size, reduceOnly: true, clientOrderId: id });
    } catch (error) {
      if (error instanceof ExchangeError && !(error instanceof DuplicateClientId)) return `refused: ${error.code} ${error.detail}`;
      throw error;
    }
    const position = await until(held, row => row === null);
    const order = await client.findOrder(instId, id);
    expect(position === null, `it opened ${position?.contracts} contracts`);
    expect(!order || order.state !== 'open', 'it rests on the book');
    return 'accepted, then cancelled by the exchange: no position';
  });

  // ─── put everything back ────────────────────────────────────────────

  await cleanUp();
  return results;
}

/**
 * The suite's fills are not the copy's trades: marked in its state file as already reported, or the
 * copy's first pass after its start reports them as its own fills, to the engine's trade-exec channel
 * (it did, 8 of them, after the two runs on BloFin's demo on 2026-12-17). Only on the suite's instrument,
 * which held nothing when it began, and only once the copy counts fills (its first pass reports none of
 * the older ones). Returns what it says.
 */
export async function markSuiteFills(marks: FillMarks, client: Exchange, trader: string, instId: string, began: number): Promise<string | null> {
  try {
    if (!(await marks.fillsAfter(trader))) return null;
    const fills = (await client.fills(began)).filter(row => row.instId === instId && row.at >= began);
    if (!fills.length) return null;
    await marks.addFills(trader, fills, Math.max(...fills.map(row => row.at)));
    return `the suite's ${fills.length} fill${fills.length === 1 ? '' : 's'} on ${instId} are marked as already reported: the copy won't report them as its own when it starts`;
  } catch (error) {
    return `could not mark the suite's fills as already reported, so the copy will report them as its own when it starts: ${toErrorMessage(error)}`;
  }
}
