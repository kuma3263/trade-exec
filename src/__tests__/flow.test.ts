import { describe, expect, it, vi } from 'vitest';
import type { EntryState } from '../contract';
import { converge } from '../converge';
import { d } from '../decimal';
import { log } from '../log';
import { reconcile } from '../reconcile';
import { ExecService } from '../service';
import { COSTS } from '../sizing';
import { derivedId } from '../working';
import { btcEntry, btcPosition, closed, ethPosition, orderPosts, pass, push, row, snapshot, SOURCE, texts, world } from './helpers';

/** An ETH short resting at 2,000 (the price when the engine took the call): 0.1 ETH (10 contracts), stop 2,100. */
const ethEntry = (w: ReturnType<typeof world>, over: Partial<EntryState> = {}): EntryState => ({
  key: 'd2', instId: 'ETH-USDT', direction: 'SHORT', price: '2000', size: '0.1', postOnly: true, stop: '2100', leverage: 10, placedAt: w.clock.now, expiresAt: w.clock.now + 86_400_000, risk: '1', ...over,
});

const liveExits = (w: ReturnType<typeof world>) => w.fake.orders.filter(order => order.reduceOnly && order.state === 'live').map(order => `${order.size.toString()}@${order.price?.toString()}`).sort();

describe('a trade, step by step, as the paper book shows it', () => {
  it('rests, fills, moves its stop, takes part, sets its take-profit, and closes', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    expect(await row(w)).toMatchObject({ stop: '58000', entryKey: 'd1', full: '10', refSize: '0.01' });
    expect(orderPosts(w.fake)).toEqual([expect.objectContaining({ side: 'buy', orderType: 'post_only', price: '59000', size: '10', slTriggerPrice: '58000' })]);

    // BloFin fills it, and so does the paper book: a position with a take-profit now.
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w, { tp: '61000' })] });
    expect(await row(w)).toMatchObject({ positionKey: 'd1', tp: '61000' });
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', orderType: 'post_only', price: '61000', size: '10', reduceOnly: 'true' });

    // His stop to breakeven: the new stop goes on before the old comes off.
    w.fake.setPrice('BTC-USDT', '59500');
    await push(w, { positions: [btcPosition(w, { tp: '61000', stop: '59000' })] });
    expect(texts(w)).toContain('BTC-USDT: stop at 59000');
    const paths = w.fake.posts.map(post => post.path);
    expect(paths.lastIndexOf('/api/v1/trade/order-tpsl')).toBeLessThan(paths.lastIndexOf('/api/v1/trade/cancel-tpsl'));
    expect(w.fake.tpsl.filter(stop => stop.state === 'live').map(stop => stop.sl?.toString())).toEqual(['59000']);

    // He takes half: the paper book holds 0.005 of 0.01, so a limit for 5 of 10 contracts joins the book, and the take-profit is cut to the rest first.
    await push(w, { positions: [btcPosition(w, { size: '0.005', tp: '61000', stop: '59000' })] });
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', orderType: 'post_only', price: '59500.1', size: '5', reduceOnly: 'true' });
    expect(liveExits(w)).toEqual(['5@59500.1', '5@61000']);
    // A buyer takes it at the ask: the maker fee, and the close is done at the next pass.
    w.fake.setPrice('BTC-USDT', '59500.1');
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('5');
    await pass(w);
    expect((await row(w))?.work).toBeNull();
    expect(liveExits(w)).toEqual(['5@61000']);
    expect(w.fake.unprotected()).toEqual([]);
    // The same snapshot again changes nothing.
    const before = w.fake.posts.length;
    await pass(w);
    expect(w.fake.posts.length).toBe(before);

    // The take-profit fills; the paper book closes it at its target, and what is left on the coin goes.
    w.fake.setPrice('BTC-USDT', '61000');
    expect(w.fake.held.has('BTC-USDT')).toBe(false);
    await push(w, { closed: [closed(w, 'd1', 'TARGET')] });
    expect(await row(w)).toBeUndefined();
    expect(w.fake.tpsl.some(stop => stop.state === 'live')).toBe(false);
  });

  it('sizes by the sub-account: the paper size times its equity over the paper book\'s', async () => {
    const w = world();
    w.fake.wallet = w.fake.wallet.div(2);
    await push(w, { entries: [btcEntry(w)] });
    expect(orderPosts(w.fake)[0].size).toBe('5');
  });

  it('sizes its own entry from its equity, his R, the entry and the stop: the paper book\'s size and equity change nothing', async () => {
    // The paper's 0.5 BTC of a 50 USDT book would have been 10 BTC here; the copy risks 1% of its own 1,000 instead.
    const w = world();
    await push(w, { equity: '50', entries: [btcEntry(w, { size: '0.5' })] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ size: '10', price: '59000', slTriggerPrice: '58000' });
    expect(await row(w, 'BTC-USDT')).toMatchObject({ full: '10', refSize: '0.5' });
    // His "0.3R": 3 USDT, 0.003 BTC. A risk over 1R is taken as 1R: a copy never risks more on the engine's word.
    const v = world();
    await push(v, { entries: [btcEntry(v, { risk: '0.3' })], positions: [ethPosition(v, { risk: '4' })] });
    expect(orderPosts(v.fake).map(post => `${post.instId} ${post.size}`).sort()).toEqual(['BTC-USDT 3', 'ETH-USDT 10']);
  });

  it('counts the fees and the stop\'s slippage in the risk: the maker fee on a post-only entry, the taker\'s on any other', async () => {
    const w = world();
    w.ctx.costs = COSTS;
    // A post-only long at 59,000, stop 58,000: its stop fills at 57,971 (0.05% past), so a coin loses 1,029, plus the
    // maker fee at the entry (11.80) and the taker fee at the stop (34.78): 1,075.58. 10 USDT buys 0.0092 BTC.
    await push(w, { entries: [btcEntry(w)] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ size: '9.2', orderType: 'post_only' });
    // A plain limit can take, so it is sized with the taker fee at the entry too (35.40): 1,099.18 a coin, 0.0090 BTC.
    const v = world();
    v.ctx.costs = COSTS;
    await push(v, { entries: [btcEntry(v, { postOnly: false })] });
    expect(orderPosts(v.fake)[0]).toMatchObject({ size: '9', orderType: 'limit' });
    // A short of ETH at the market, worked post-only from 2,000: 101.05 to the stop's fill, 0.40 and 1.26 of fees, so 9
    // contracts of 0.01 ETH (0.0974 ETH fits): a stop hit costs 9.24 USDT, under its 10.
    const u = world();
    u.ctx.costs = COSTS;
    await push(u, { positions: [ethPosition(u)] });
    expect(orderPosts(u.fake)[0]).toMatchObject({ size: '9', price: '2000.01' });
  });

  it('enters nothing new from an engine that sends no risk, and still follows what it holds', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w)] });
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    // An engine from before 2026-12-17: no risk on anything. His new ETH call is not entered; his half off BTC is taken.
    const { risk: _btc, ...half } = btcPosition(w, { size: '0.005' });
    const { risk: _eth, ...call } = ethPosition(w);
    await push(w, { positions: [half, call] });
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ instId: 'BTC-USDT', side: 'sell', size: '5', reduceOnly: 'true' });
    expect(orderPosts(w.fake).some(post => post.instId === 'ETH-USDT')).toBe(false);
    expect(w.store.events.some(event => event.level === 'error' && /ETH-USDT.*the engine sent no risk for this trade \(an engine from before 2026-12-17\), so its size can't be worked out here/.test(event.text))).toBe(true);
  });

  it('takes the trader\'s riskPercent: at 3.5 a full-size trade of his risks 3.5% of the sub-account, and his 0.5R half of that', async () => {
    const w = world();
    w.account.riskPercent = d('3.5');
    w.fake.wallet = w.fake.wallet.div(2);
    // 3.5% of 500 is 17.5 USDT, from 59,000 to the stop at 58,000: 0.0175 BTC, 17.5 contracts.
    await push(w, { entries: [btcEntry(w)] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ size: '17.5', price: '59000', slTriggerPrice: '58000' });
    expect(texts(w).some(text => /sized to risk 17\.50 USDT at its stop \(3\.5% of the sub-account's 500\.00 USDT\)/.test(text))).toBe(true);
    // His "risking 0.5R": 8.75 USDT, 0.00875 BTC, floored to BloFin's lot.
    const v = world();
    v.account.riskPercent = d('3.5');
    v.fake.wallet = v.fake.wallet.div(2);
    await push(v, { entries: [btcEntry(v, { risk: '0.5' })] });
    expect(orderPosts(v.fake)[0]).toMatchObject({ size: '8.7' });
    expect(texts(v).some(text => /sized to risk 8\.75 USDT at its stop \(3\.5% of the sub-account's 500\.00 USDT × his 0\.5R\)/.test(text))).toBe(true);
  });

  it('at another riskPercent, a chased entry never risks more than it was sized for', async () => {
    // The paper: a short of 0.1 ETH at 2,000, stop 2,100. At 2 times: 20 contracts, 2,000 × 1 USDT at the stop.
    const w = world();
    w.account.riskPercent = d('2');
    await push(w, { positions: [ethPosition(w)] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ price: '2000.01', size: '20' });
    // At 1,997.01 each contract loses 102.99 at the stop: 19 fit in the 2,000.
    w.fake.setPrice('ETH-USDT', '1997');
    await pass(w);
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ price: '1997.01', size: '19', slTriggerPrice: '2100' });
    expect(w.store.events.some(event => /19 of the 20 contracts, as more at 1997\.01 would risk past the risk it was sized for/.test(event.text))).toBe(true);
  });

  it('fits an entry its riskPercent makes too big to the sub-account\'s margin room, and refuses one where not even the smallest fits', async () => {
    // 0.1 ETH × 10 = 1 ETH (100 contracts) at 2x: about 1,000 USDT of margin, over half the sub-account's 1,000.
    const w = world();
    w.account.riskPercent = d('10');
    await push(w, { positions: [ethPosition(w, { leverage: 2 })] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ price: '2000.01', size: '49' });
    expect(texts(w).some(text => /shrunk from 100 contracts to fit 50% of the sub-account's 1000\.00 USDT \(maxMarginShare\), so it risks less than it was sized for/.test(text))).toBe(true);

    // What is available binds when it is less: a BTC entry resting at 59,000 holds 196.67 USDT of it.
    const u = world();
    u.account.riskPercent = d('10');
    u.ctx.limits.maxMarginShare = d('1');
    await push(u, { entries: [btcEntry(u)] });
    expect(orderPosts(u.fake)[0]).toMatchObject({ size: '100', price: '59000' });
    await push(u, { entries: [btcEntry(u)], positions: [ethPosition(u, { leverage: 2 })] });
    expect(orderPosts(u.fake).at(-1)).toMatchObject({ side: 'sell', size: '80' });
    expect(texts(u).some(text => /shrunk from 100 contracts to fit the 803\.33 USDT available in the sub-account/.test(text))).toBe(true);

    // 15 USDT: half of it is 7.5, and one contract needs 10.02.
    const v = world();
    v.account.riskPercent = d('10');
    v.fake.wallet = d(15);
    await push(v, { positions: [ethPosition(v, { leverage: 2 })] });
    expect(orderPosts(v.fake)).toEqual([]);
    expect(texts(v).at(-1)).toMatch(/its margin and fee, 10\.02 USDT, are more than 50% of the sub-account's 15\.00 USDT \(maxMarginShare\), and even the smallest entry \(1 contract, 10\.02 USDT\) doesn't fit/);
  });

  it('refuses an entry too small for BloFin, one opened too long ago, and one past its stop', async () => {
    // 5 USDT: 1% of it, from 59,000 to 58,000, is 0.00005 BTC, half BloFin's smallest order.
    const t = world();
    t.fake.wallet = d(5);
    await push(t, { entries: [btcEntry(t)] });
    expect(texts(t).at(-1)).toMatch(/too small for the exchange: risking 0\.05 USDT at its stop \(1% of the sub-account's 5\.00 USDT\) buys 0\.00005 BTC, under its minimum of 0\.0001/);
    expect(orderPosts(t.fake)).toEqual([]);
    const w = world();
    await push(w, { positions: [btcPosition(w, { key: 'd2', openedAt: w.clock.now - 301_000 })] });
    expect(texts(w).at(-1)).toMatch(/not sent after 300 s/);
    w.fake.setPrice('BTC-USDT', '57900');
    await push(w, { positions: [btcPosition(w, { key: 'd3' })] });
    expect(w.store.events.at(-1)).toMatchObject({ level: 'error', text: expect.stringMatching(/refused.*already past the stop/) });
    expect(orderPosts(w.fake)).toEqual([]);
  });

  it('keeps a post-only entry off the other side of the book', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w, { price: '60500' })] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ orderType: 'post_only', price: '59999.9' });
    expect(w.fake.orders[0].state).toBe('live');
  });

  it('prices a post-only entry from the order book, not from a ticker that lags it', async () => {
    const w = world();
    // The book has moved up to 2,001; BloFin's ticker still says 1,999 (it lags its book now and then).
    w.fake.setPrice('ETH-USDT', '2001');
    w.fake.staleTicker.set('ETH-USDT', d('1999'));
    await push(w, { entries: [ethEntry(w)] });
    // At the book's ask, not the ticker's 1,999.01 (which crosses the book: cancelled on arrival).
    expect(orderPosts(w.fake)).toEqual([expect.objectContaining({ side: 'sell', orderType: 'post_only', price: '2001.01', slTriggerPrice: '2100' })]);
    expect(w.fake.orders[0].state).toBe('live');
  });

  it('an entry the exchange cancels for crossing the book is entered at the book instead, and followed once the paper book fills', async () => {
    const w = world();
    const warn = vi.spyOn(log, 'warn');
    // The book moves up while the order is on its way: the post-only sell at 2,000.01 would now take
    // liquidity, so BloFin cancels it (cancel_by_post_only_depth), as it did to ryukxbt's two demo
    // entries on 2026-12-11.
    w.fake.onOrder = () => {
      w.fake.onOrder = null;
      w.fake.setPrice('ETH-USDT', '2000.5');
    };
    await push(w, { entries: [ethEntry(w)] });
    expect(w.fake.orders[0]).toMatchObject({ orderType: 'post_only', state: 'canceled' });
    // Not dropped: worked at the book, a post-only sell at the new ask with its stop.
    expect(orderPosts(w.fake)[1]).toMatchObject({ side: 'sell', orderType: 'post_only', price: '2000.51', size: '10', slTriggerPrice: '2100' });
    expect(w.fake.orders[1].state).toBe('live');
    expect(await row(w, 'ETH-USDT')).toMatchObject({ entryKey: 'd2', work: expect.objectContaining({ kind: 'ENTRY' }) });
    const crossed = w.store.events.find(event => /cancelled the post-only entry at 2000\.01/.test(event.text));
    expect(crossed).toMatchObject({ level: 'warn' });
    expect(crossed!.text).toMatch(/entering at the book instead/);
    // Written to the log too, not only kept in memory.
    expect(warn).toHaveBeenCalledWith(crossed!.text, expect.objectContaining({ trader: 'raizel', kind: 'ORDER' }));
    warn.mockRestore();

    // The paper book fills its own entry while this one is still worked: followed, not dropped.
    await push(w, { positions: [ethPosition(w)] });
    expect(await row(w, 'ETH-USDT')).toMatchObject({ positionKey: 'd2', entryKey: 'd2', work: expect.objectContaining({ kind: 'ENTRY' }) });
    expect(w.fake.orders[1].state).toBe('live');
    // A buyer takes the ask: held, with its stop, and the work is done.
    w.fake.setPrice('ETH-USDT', '2000.51');
    expect(w.fake.held.get('ETH-USDT')?.contracts.toString()).toBe('-10');
    await pass(w);
    expect(await row(w, 'ETH-USDT')).toMatchObject({ work: null, positionKey: 'd2', stop: '2100' });
    expect(w.fake.unprotected()).toEqual([]);
    expect(w.store.events.filter(event => event.level === 'error')).toEqual([]);
  });

  it('a post-only entry the exchange does not list yet is not taken for a crossed one', async () => {
    const w = world();
    // BloFin demo lists a new order about a second late (2026-12-11): the first looks see nothing.
    w.fake.onOrder = () => {
      w.fake.onOrder = null;
      w.fake.listLag = 4;
    };
    await push(w, { entries: [ethEntry(w)] });
    expect(orderPosts(w.fake)).toHaveLength(1);
    expect(w.fake.orders[0]).toMatchObject({ orderType: 'post_only', state: 'live' });
    expect(texts(w).some(text => /cancelled the post-only entry/.test(text))).toBe(false);
    expect(await row(w, 'ETH-USDT')).toMatchObject({ entryKey: 'd2', work: null });
    // The reconciler leaves it resting: it is the entry the engine asked for.
    await pass(w);
    expect(w.fake.orders[0].state).toBe('live');
    expect(texts(w).some(text => /did not ask for/.test(text))).toBe(false);
    // Never listed at all within the looks: still taken as placed, and the reconciler finds it.
    const v = world();
    v.fake.onOrder = () => {
      v.fake.onOrder = null;
      v.fake.listLag = 100;
    };
    await push(v, { entries: [ethEntry(v)] });
    expect(texts(v).some(text => /cancelled the post-only entry/.test(text))).toBe(false);
    v.fake.listLag = 0;
    await pass(v);
    expect(v.fake.orders[0].state).toBe('live');
    expect(texts(v).some(text => /did not ask for/.test(text))).toBe(false);
  });

  it('a worked entry between its orders is not taken for a lost one when the snapshot still shows the entry', async () => {
    const w = world();
    w.fake.onOrder = () => {
      w.fake.onOrder = null;
      w.fake.setPrice('ETH-USDT', '2000.5');
    };
    await push(w, { entries: [ethEntry(w)] });
    // BloFin cancels the worked sell too (the book moved through it), and the book then eases to
    // 1,999.5. Until the reconciler places the next one, nothing of ours rests on the coin.
    w.fake.orders[1].state = 'canceled';
    w.fake.setPrice('ETH-USDT', '1999.5');
    await push(w, { entries: [ethEntry(w)] });
    expect(texts(w).some(text => /gone from the exchange/.test(text))).toBe(false);
    expect(await row(w, 'ETH-USDT')).toMatchObject({ entryKey: 'd2', work: expect.objectContaining({ kind: 'ENTRY' }) });
    // The next pass moves it to the book again.
    await pass(w);
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', orderType: 'post_only', price: '1999.51', slTriggerPrice: '2100' });
    expect(w.fake.orders.at(-1)?.state).toBe('live');
  });

  it('takes each snapshot once: the same one again, or an older one, changes nothing', async () => {
    const w = world();
    const first = snapshot(w, { raizel: { entries: [btcEntry(w)] } });
    expect((await w.service.receive(first)).taken).toBe(true);
    await w.service.idle();
    expect((await w.service.receive(first)).taken).toBe(false);
    const older = { ...snapshot(w, { raizel: {} }), seq: first.seq - 1 };
    expect((await w.service.receive(older)).taken).toBe(false);
    await w.service.idle();
    expect(orderPosts(w.fake)).toHaveLength(1);
    expect(w.fake.orders[0].state).toBe('live');
  });

  it('never sends an order twice when BloFin\'s answer was lost, and places one that never arrived', async () => {
    const w = world();
    w.fake.failNext('/api/v1/trade/order', { kind: 'lose-answer' });
    await push(w, { entries: [btcEntry(w)] });
    await pass(w);
    expect(w.fake.orders).toHaveLength(1);
    expect((await row(w))?.entryId).toBe(w.fake.orders[0].clientOrderId);

    const v = world();
    v.fake.failNext('/api/v1/trade/order', { kind: 'timeout' });
    await push(v, { entries: [btcEntry(v)] });
    expect(v.fake.orders).toHaveLength(0);
    await pass(v);
    expect(v.fake.orders).toHaveLength(1);
    expect(v.fake.orders[0]).toMatchObject({ state: 'live', clientOrderId: derivedId(SOURCE, 'raizel', 'd1', 'limit') });
  });

  it('an entry the paper book cancelled is cancelled, and what of it filled on BloFin alone is closed', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    await push(w, {});
    expect(w.fake.orders[0].state).toBe('canceled');
    expect(await row(w)).toBeUndefined();

    await push(w, { entries: [btcEntry(w, { key: 'd2' })] });
    w.fake.setPrice('BTC-USDT', '58950');
    expect(w.fake.held.has('BTC-USDT')).toBe(true);
    await push(w, {});
    expect(texts(w).at(-1)).toMatch(/never filled this entry/);
    // It joins the book for 30 s, then crosses the spread; the stop stays until it is flat.
    expect(w.fake.unprotected()).toEqual([]);
    await pass(w, 31_000);
    expect(w.fake.held.has('BTC-USDT')).toBe(false);
    await pass(w);
    expect(w.fake.tpsl.some(stop => stop.state === 'live')).toBe(false);
    expect(await row(w)).toBeUndefined();
  });

  it('a stop moved past the price closes at once, with a limit across the spread', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w, { stop: '59000' })] });
    expect(texts(w).some(text => /already past the new stop/.test(text))).toBe(true);
    // At most 0.3% under the bid of 58,899.9: it fills now, and never worse than that.
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', orderType: 'limit', price: '58723.2', size: '10', reduceOnly: 'true' });
    expect(w.fake.held.has('BTC-USDT')).toBe(false);
  });

  it('a close by his stop or a liquidation crosses the spread at once; any other close joins the book first', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w)] });
    await push(w, { closed: [closed(w, 'd1', 'STOP')] });
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ orderType: 'limit', reduceOnly: 'true', size: '10' });
    expect(w.fake.held.has('BTC-USDT')).toBe(false);
  });

  it('a close that joins the book follows it, then crosses the spread after 30 s', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w)] });
    await push(w, { closed: [closed(w, 'd1', 'MESSAGE')] });
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ orderType: 'post_only', price: '58900.1', size: '10', reduceOnly: 'true' });
    // The price falls away from it: at the next pass it is moved to the new ask.
    w.fake.setPrice('BTC-USDT', '58850');
    await pass(w);
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ orderType: 'post_only', price: '58850.1' });
    expect(w.fake.orders.filter(order => order.reduceOnly && order.state === 'live')).toHaveLength(1);
    expect(w.fake.held.has('BTC-USDT')).toBe(true);
    await pass(w, 21_000);
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ orderType: 'limit', reduceOnly: 'true' });
    expect(w.fake.held.has('BTC-USDT')).toBe(false);
  });

  it('a second part taken while the first is still being closed lowers what that close keeps', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w, { tp: '61000' })] });
    await push(w, { positions: [btcPosition(w, { tp: '61000', size: '0.005' })] });
    await push(w, { positions: [btcPosition(w, { tp: '61000', size: '0.0025' })] });
    const live = w.fake.orders.filter(order => order.reduceOnly && order.state === 'live');
    expect(live.map(order => `${order.size.toString()}@${order.price?.toString()}`).sort()).toEqual(['2.5@61000', '7.5@58900.1']);
    expect(live.find(order => order.size.eq(7.5))?.clientOrderId).toBe(derivedId(SOURCE, 'raizel', 'd1', 'part', '0.0025'));
  });

  it('a part whose answer BloFin lost is closed once', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w)] });
    w.fake.failNext('/api/v1/trade/order', { kind: 'lose-answer' });
    await push(w, { positions: [btcPosition(w, { size: '0.005' })] });
    await pass(w);
    await pass(w);
    expect(w.fake.orders.filter(order => order.reduceOnly && order.state === 'live').map(order => order.size.toString())).toEqual(['5']);
  });

  it('an entry at the market is a post-only limit at the book, moved with it until it fills', async () => {
    const w = world();
    await push(w, { positions: [ethPosition(w)] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ side: 'sell', orderType: 'post_only', price: '2000.01', size: '10', slTriggerPrice: '2100' });
    w.fake.setPrice('ETH-USDT', '1999');
    await pass(w);
    // A short at 1,999.01 is further from its stop than the engine's 2,000: 9 contracts keep it within the 10 USDT it was sized for.
    expect(orderPosts(w.fake)[1]).toMatchObject({ orderType: 'post_only', price: '1999.01', size: '9', slTriggerPrice: '2100' });
    expect(w.fake.orders[0].state).toBe('canceled');
    w.fake.setPrice('ETH-USDT', '1999.01');
    expect(w.fake.held.get('ETH-USDT')?.contracts.toString()).toBe('-9');
    await pass(w);
    expect(await row(w, 'ETH-USDT')).toMatchObject({ work: null, entryId: null, stop: '2100', positionKey: 'd2', full: '9' });
    expect(texts(w).some(text => /entry done: filled/.test(text))).toBe(true);
    expect(w.fake.unprotected()).toEqual([]);
  });

  it('puts the take-profit on in the pass that sees the entry fill, not the next one', async () => {
    const w = world();
    // The one-r-and-out book: a short at 2,000, stop 2,100, all out at 1R (1,900).
    await push(w, { positions: [ethPosition(w, { tp: '1900' })] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ side: 'sell', orderType: 'post_only', price: '2000.01', slTriggerPrice: '2100' });
    w.fake.setPrice('ETH-USDT', '2000.01');
    expect(w.fake.held.get('ETH-USDT')?.contracts.toString()).toBe('-10');
    // One pass: the entry is done and the take-profit rests for all 10 contracts.
    await pass(w);
    expect(await row(w, 'ETH-USDT')).toMatchObject({ work: null, tp: '1900' });
    expect(liveExits(w)).toEqual(['10@1900']);
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'buy', orderType: 'post_only', price: '1900', size: '10', reduceOnly: 'true' });
    expect(texts(w).some(text => /take-profit at 1900/.test(text))).toBe(true);
    // The next pass keeps it: nothing new is sent.
    const sent = orderPosts(w.fake).length;
    await pass(w);
    expect(orderPosts(w.fake).length).toBe(sent);
    expect(liveExits(w)).toEqual(['10@1900']);
  });

  it('a chased entry never risks more than it was sized for: a worse price buys fewer contracts, a better one no more than at the engine\'s', async () => {
    // The paper: a short of 0.1 ETH (10 contracts here) at 2,000, stop 2,100: it loses 10 × 100 at its stop.
    const w = world();
    const risk = (contracts: string, price: string) => Number(contracts) * (2100 - Number(price));
    // At 2,000.01 (better than the paper's 2,000 for a short): the paper's 10, not more.
    await push(w, { positions: [ethPosition(w)] });
    expect(orderPosts(w.fake)[0]).toMatchObject({ price: '2000.01', size: '10' });
    // The book falls to 1,997: at 1,997.01 only 9 fit within 1R (10 would lose 1,029.9).
    w.fake.setPrice('ETH-USDT', '1997');
    await pass(w);
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', orderType: 'post_only', price: '1997.01', size: '9', slTriggerPrice: '2100' });
    expect(w.store.events.some(event => /9 of the 10 contracts, as more at 1997\.01 would risk past the risk it was sized for/.test(event.text))).toBe(true);
    w.fake.setPrice('ETH-USDT', '1997.01');
    expect(w.fake.held.get('ETH-USDT')?.contracts.toString()).toBe('-9');
    expect(risk('9', '1997.01')).toBeLessThanOrEqual(risk('10', '2000'));
    // The last contract would take it past 1R: the entry ends with 9, and the coin stands for 9.
    await pass(w);
    expect(await row(w, 'ETH-USDT')).toMatchObject({ work: null, full: '9', positionKey: 'd2' });
    expect(texts(w).some(text => /entry done: filled: 9 contracts held; more at [\d.]+ would risk past the risk it was sized for/.test(text))).toBe(true);
    expect(w.fake.orders.filter(order => order.state === 'live' && !order.reduceOnly)).toEqual([]);

    // The smallest entry (1 contract: his 0.1R, 1 USDT from 2,000 to 2,100): at a worse price it waits rather than risk
    // more, and enters when the price comes back.
    const v = world();
    await push(v, { positions: [ethPosition(v, { size: '0.01', entered: '0.01', risk: '0.1' })] });
    expect(orderPosts(v.fake)[0]).toMatchObject({ price: '2000.01', size: '1' });
    v.fake.setPrice('ETH-USDT', '1999');
    await pass(v);
    expect(v.fake.orders.filter(order => order.state === 'live')).toEqual([]);
    expect(texts(v).some(text => /waiting: even the smallest entry at 1999\.01 would risk past the risk it was sized for/.test(text))).toBe(true);
    expect((await row(v, 'ETH-USDT'))?.work).toMatchObject({ kind: 'ENTRY', clientOrderId: null });
    v.fake.setPrice('ETH-USDT', '2000');
    await pass(v);
    expect(orderPosts(v.fake).at(-1)).toMatchObject({ price: '2000.01', size: '1' });
    expect(v.fake.orders.at(-1)?.state).toBe('live');
  });

  it('an entry at the market never crosses the spread: it is given up past 0.2% or after a minute, and not sent again', async () => {
    const w = world();
    await push(w, { positions: [ethPosition(w)] });
    w.fake.setPrice('ETH-USDT', '1990');
    await pass(w);
    expect(w.fake.orders.every(order => order.state === 'canceled')).toBe(true);
    expect(await row(w, 'ETH-USDT')).toBeUndefined();
    expect(w.store.events.find(event => /given up/.test(event.text))).toMatchObject({ level: 'error' });
    const sent = orderPosts(w.fake).length;
    await pass(w);
    expect(orderPosts(w.fake).length).toBe(sent);

    await push(w, { positions: [ethPosition(w, { key: 'd3', entry: '1990' })] });
    for (let i = 0; i < 7; i++) await pass(w);
    expect(w.store.events.filter(event => /given up/.test(event.text)).at(-1)?.text).toMatch(/did not fill as a limit within 60 s/);
    expect(w.fake.orders.filter(order => order.state === 'live')).toEqual([]);
    expect(orderPosts(w.fake).every(body => body.orderType === 'post_only')).toBe(true);
  });

  it('moves the stop of an entry still resting', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    await push(w, { entries: [btcEntry(w, { stop: '58200' })] });
    expect(texts(w).at(-1)).toMatch(/resting entry's stop to 58200/);
    expect(w.fake.orders[0].sl?.toString()).toBe('58200');
  });

  it("an entry that fills here before the paper book's gets its take-profit on the pass that sees the fill, then the paper position's", async () => {
    const w = world();
    // The one-r-and-out book: his BTC long resting at 59,000, stop 58,000, all out at 1R (60,000) once it fills.
    await push(w, { entries: [btcEntry(w, { tp: '60000' })] });
    expect(await row(w)).toMatchObject({ entryKey: 'd1', tp: '60000' });
    expect(orderPosts(w.fake)).toEqual([expect.objectContaining({ side: 'buy', orderType: 'post_only', price: '59000', size: '10', slTriggerPrice: '58000' })]);
    expect(liveExits(w)).toEqual([]);
    // It fills here; the paper book's has not (the snapshot still shows the entry), as on ryukxbt's demo copy on 14 Dec.
    w.fake.setPrice('BTC-USDT', '58900');
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    await pass(w);
    expect(liveExits(w)).toEqual(['10@60000']);
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', orderType: 'post_only', price: '60000', size: '10', reduceOnly: 'true' });
    expect(w.fake.unprotected()).toEqual([]);
    const sent = orderPosts(w.fake).length;
    await pass(w);
    expect(orderPosts(w.fake).length).toBe(sent);
    // The paper book fills at its next bar, a little lower: its take-profit replaces the planned one.
    await push(w, { positions: [btcPosition(w, { entry: '58990', tp: '59980' })] });
    expect(await row(w)).toMatchObject({ positionKey: 'd1', tp: '59980' });
    expect(liveExits(w)).toEqual(['10@59980']);
    expect(w.store.events.filter(event => event.level === 'error')).toEqual([]);
  });

  it('an entry filled in part here gets a take-profit for what it holds, never more, grown as the rest fills', async () => {
    const w = world();
    w.fake.fillAtMost = d('4');
    await push(w, { entries: [btcEntry(w, { tp: '60000' })] });
    w.fake.setPrice('BTC-USDT', '58900');
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('4');
    await pass(w);
    expect(liveExits(w)).toEqual(['4@60000']);
    expect(w.fake.orders[0].state).toBe('partially_filled');
    w.fake.fillAtMost = null;
    w.fake.setPrice('BTC-USDT', '58800');
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    await pass(w);
    expect(liveExits(w)).toEqual(['10@60000']);
    expect(w.fake.unprotected()).toEqual([]);
  });

  it("follows a resting entry's changed take-profit, and with none from the engine waits for the paper position's", async () => {
    const w = world();
    // An engine from before 2026-12-15 sends no take-profit with an entry: none until the paper position's.
    await push(w, { entries: [btcEntry(w)] });
    expect(await row(w)).toMatchObject({ tp: null });
    w.fake.setPrice('BTC-USDT', '58900');
    await pass(w);
    expect(liveExits(w)).toEqual([]);
    expect(w.fake.unprotected()).toEqual([]);
    // Then one comes: on at once, for what is held.
    await push(w, { entries: [btcEntry(w, { tp: '60000' })] });
    expect(liveExits(w)).toEqual(['10@60000']);
    // His stop moves before the paper book fills, and the 1R take-profit with it.
    await push(w, { entries: [btcEntry(w, { stop: '58500', tp: '59500' })] });
    expect(liveExits(w)).toEqual(['10@59500']);
    expect(w.fake.tpsl.filter(stop => stop.state === 'live').map(stop => stop.sl?.toString())).toEqual(['58500']);
  });

  it("takes the paper position's take-profit while its own limit still rests, and puts it on when that fills", async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w, { tp: '60000' })] });
    // The paper book fills first; its take-profit differs from the planned one.
    await push(w, { positions: [btcPosition(w, { tp: '60100' })] });
    expect(await row(w)).toMatchObject({ positionKey: 'd1', tp: '60100' });
    expect(liveExits(w)).toEqual([]);
    w.fake.setPrice('BTC-USDT', '58900');
    await pass(w);
    expect(liveExits(w)).toEqual(['10@60100']);
    expect(w.fake.unprotected()).toEqual([]);
  });

  it('a close takes everything off the coin: the position and its exits', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w, { tp: '61000' })] });
    await push(w, { closed: [closed(w, 'd1', 'MESSAGE')] });
    // The take-profit is gone at once; the close rests at the ask, the stop still on.
    expect(w.fake.orders.filter(order => order.state === 'live').map(order => order.price?.toString())).toEqual(['58900.1']);
    expect(w.fake.unprotected()).toEqual([]);
    await pass(w, 31_000);
    await pass(w);
    expect(w.fake.held.size).toBe(0);
    expect(w.fake.orders.filter(order => order.state === 'live')).toEqual([]);
    expect(w.fake.tpsl.filter(stop => stop.state === 'live')).toEqual([]);
  });

  it('a position BloFin\'s own stop closed first stays closed', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w)] });
    w.fake.setPrice('BTC-USDT', '57900');
    expect(w.fake.held.has('BTC-USDT')).toBe(false);
    const sent = orderPosts(w.fake).length;
    await pass(w);
    await pass(w);
    expect(texts(w).some(text => /the exchange closed this position before the paper book did/.test(text))).toBe(true);
    expect(await row(w)).toBeUndefined();
    expect(orderPosts(w.fake).length).toBe(sent);
  });

  it('never adds to a position: an add in the paper book is a warning, and what is held stands for the paper size after it', async () => {
    const w = world();
    await push(w, { positions: [ethPosition(w)] });
    w.fake.setPrice('ETH-USDT', '2000.01');
    await pass(w);
    expect(w.fake.held.get('ETH-USDT')?.contracts.toString()).toBe('-10');
    const sent = orderPosts(w.fake).length;
    // The paper book adds 0.05 ETH: nothing is sent, and the copy keeps its 10 contracts.
    w.clock.now += 60_000;
    await push(w, { positions: [ethPosition(w, { size: '0.15', entered: '0.15', enteredAt: w.clock.now })] });
    await pass(w);
    expect(orderPosts(w.fake).length).toBe(sent);
    expect(w.fake.held.get('ETH-USDT')?.contracts.toString()).toBe('-10');
    expect(await row(w, 'ETH-USDT')).toMatchObject({ work: null, full: '10', refSize: '0.15', entered: '0.15' });
    expect(w.store.events.find(event => /added 0\.05 to this position; a copy never adds, so it keeps the 10 contracts it holds/.test(event.text))).toMatchObject({ level: 'warn' });
    // He then takes a third off (0.10 of 0.15 kept): the same share here, 10 × 0.10 ÷ 0.15 = 6.67, so 6 kept and 4 closed.
    await push(w, { positions: [ethPosition(w, { size: '0.1', entered: '0.15', enteredAt: w.clock.now })] });
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'buy', reduceOnly: 'true', size: '4' });
  });

  it('an entry the engine sized a little smaller when it placed it is no part taken: nothing is closed when the paper book fills', async () => {
    const w = world();
    // His BTC long as planned when the call was taken: 0.01 BTC (10 contracts) resting at 59,000.
    await push(w, { entries: [btcEntry(w)] });
    // It fills here first, as ryukxbt's demo entries did on 13–14 Dec.
    w.fake.setPrice('BTC-USDT', '58900');
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    await pass(w);
    const sent = orderPosts(w.fake).length;
    // The engine placed its own entry at its next bar's open and sized it there: 0.0099 BTC. Measured
    // against the planned 0.01, 9.9 contracts were kept and 0.1 closed as a part he never took.
    await push(w, { positions: [btcPosition(w, { size: '0.0099', entered: '0.0099' })] });
    await pass(w);
    expect(orderPosts(w.fake).length).toBe(sent);
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    expect(await row(w)).toMatchObject({ positionKey: 'd1', full: '10', refSize: '0.0099', entered: '0.0099', work: null });
    expect(texts(w).some(text => /part closed in the paper book/.test(text))).toBe(false);
    // He takes half (0.00495 of 0.0099): half here, 5 of the 10 contracts.
    await push(w, { positions: [btcPosition(w, { size: '0.00495', entered: '0.0099' })] });
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', reduceOnly: 'true', size: '5' });
  });

  it('one the engine sized larger is no add either, and his later parts are the same share of what it entered', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    // The paper book fills first, at 0.0125 BTC: this copy's 10 contracts, still resting, stand for that.
    await push(w, { positions: [btcPosition(w, { size: '0.0125', entered: '0.0125' })] });
    expect(await row(w)).toMatchObject({ positionKey: 'd1', full: '10', refSize: '0.0125', entered: '0.0125' });
    w.fake.setPrice('BTC-USDT', '58900');
    await pass(w);
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    // He takes half (0.00625 of 0.0125): 5 of the 10 contracts here (against the planned 0.01, 6.2 would be kept).
    await push(w, { positions: [btcPosition(w, { size: '0.00625', entered: '0.0125' })] });
    expect(orderPosts(w.fake).at(-1)).toMatchObject({ side: 'sell', reduceOnly: 'true', size: '5' });
    expect(texts(w).some(text => /never adds/.test(text))).toBe(false);
    expect(w.store.events.filter(event => event.level === 'error')).toEqual([]);
  });

  it('leaves a trader the snapshot does not name alone, and moves nothing before the first snapshot after a restart', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w)] });
    await w.service.receive(snapshot(w, { someone: {} }));
    await w.service.idle();
    await pass(w);
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');

    // A restart: the same state file and BloFin, no snapshot yet.
    const restarted = new ExecService(new Map([['raizel', w.account]]), w.ctx, { mode: 'dry', name: 'test', exchange: 'blofin', staleMs: 90_000 });
    w.clock.now += 10_000;
    await restarted.passAll();
    expect(w.fake.held.get('BTC-USDT')?.contracts.toString()).toBe('10');
    expect(w.fake.unprotected()).toEqual([]);
  });

  it('places no new entry from a stale snapshot, but still closes', async () => {
    const w = world();
    await w.service.halt('raizel', 'a test');
    await push(w, { entries: [btcEntry(w)] });
    await w.service.resume('raizel');
    await pass(w, 100_000);
    expect(orderPosts(w.fake)).toEqual([]);
    await push(w, { entries: [btcEntry(w)] });
    expect(orderPosts(w.fake)).toHaveLength(1);

    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w)] });
    await push(w, { closed: [closed(w, 'd1', 'STOP')] });
    expect(w.fake.held.has('BTC-USDT')).toBe(false);
  });

  it('a position the engine does not know halts new entries on that sub-account', async () => {
    const w = world();
    await push(w, { entries: [btcEntry(w)] });
    w.fake.setPrice('BTC-USDT', '58900');
    await push(w, { positions: [btcPosition(w)] });
    await w.store.clearDesired('raizel', 'BTC-USDT');
    await reconcile(w.account, w.ctx);
    expect(await w.store.halted('raizel')).toMatch(/doesn't know/);
    await push(w, { positions: [btcPosition(w)], entries: [btcEntry(w, { key: 'd5', instId: 'ETH-USDT', price: '1900', stop: '1800', size: '0.1', leverage: 10 })] });
    expect(orderPosts(w.fake).filter(body => body.instId === 'ETH-USDT')).toEqual([]);
  });

  it('reports fills and positions in the event feed, and errors in its answer', async () => {
    const w = world();
    await reconcile(w.account, w.ctx);
    await push(w, { entries: [btcEntry(w)] });
    w.clock.now += 60_000;
    w.fake.setPrice('BTC-USDT', '58900');
    await reconcile(w.account, w.ctx);
    const kinds = w.store.events.map(event => event.kind);
    expect(kinds).toContain('FILL');
    expect(w.store.events.find(event => event.kind === 'POSITION')?.text).toMatch(/opened LONG 10 contracts/);

    // An ETH short whose stop the price is already past: refused, and the engine hears of it.
    await push(w, { positions: [btcPosition(w), ethPosition(w, { stop: '1900' })] });
    const answer = await push(w, { positions: [btcPosition(w)] });
    expect(answer.errors.map(error => error.text).join(' ')).toMatch(/refused/);
    expect(answer.accounts).toEqual([expect.objectContaining({ trader: 'raizel', ready: true, positions: 1, equity: expect.stringMatching(/^\d+(\.\d+)?$/) })]);
    // 12 Dec: every event goes to the engine too (its trade-exec channel), not only the errors.
    expect(answer.events?.filter(event => event.level === 'error').map(event => event.text)).toEqual(answer.errors.map(error => error.text));
  });

  it('a key refused for its IP is one error in the answers, however many passes and snapshots run', async () => {
    // 11 Dec: BloFin refused ryukxbt's demo key (152406, the IP not on its list); every pass and every
    // snapshot said so again, and the engine posted each one to its health channel, four every 30 s.
    // 12 Dec: said once, it read like a failed read, and the copy sat stopped for a day: it says now
    // that nothing more is sent until a restart, and answers "not ready".
    const w = world();
    expect((await push(w, {})).accounts).toEqual([expect.objectContaining({ trader: 'raizel', ready: true })]);
    w.fake.failNext('/api/v1/account/positions', { kind: 'code', code: '152406', msg: "Your IP is not included in your API key's IP whitelist. Request IP: 192.0.2.7" });
    const answers = [];
    for (let i = 0; i < 4; i += 1) {
      await pass(w);
      await pass(w);
      answers.push(await push(w, {}));
    }
    const said = answers.flatMap(answer => answer.errors.map(error => error.text)).filter(text => /152406/.test(text) && !text.startsWith('reconcile failed'));
    expect(said).toEqual([expect.stringMatching(/^the exchange refused raizel's key, so nothing more is sent for him until trade-exec is restarted: .*Request IP: 192\.0\.2\.7/)]);
    expect(answers.at(-1)?.accounts).toEqual([expect.objectContaining({ trader: 'raizel', ready: false })]);
    expect(w.account.notReady).toMatch(/until trade-exec is restarted/);
  });

  it('a converge error is said again when it changes, and its end once', async () => {
    const w = world();
    const input = { book: { equity: '1000', positions: [], entries: [], closed: [] }, source: SOURCE, fresh: true };
    const failRead = (msg: string) => w.fake.failNext('/api/v1/account/positions', { kind: 'code', code: '1', msg });
    const errors = () => w.store.events.filter(event => event.level === 'error').map(event => event.text);
    for (let i = 0; i < 3; i += 1) {
      failRead('down for maintenance');
      await converge(w.account, w.ctx, input);
    }
    expect(errors()).toHaveLength(1);
    failRead('something else');
    await converge(w.account, w.ctx, input);
    expect(errors()).toHaveLength(2);
    await converge(w.account, w.ctx, input);
    await converge(w.account, w.ctx, input);
    expect(w.store.events.filter(event => event.text === 'the sub-account can be read again')).toHaveLength(1);
    failRead('down for maintenance');
    await converge(w.account, w.ctx, input);
    expect(errors()).toHaveLength(3);
  });
});
