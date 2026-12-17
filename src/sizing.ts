/**
 * A copy's own size for an entry (the owner's rule of 2026-12-17: "this service should calculate its own position size
 * given its own params and the entries, stops, tps from the engine"). The engine sends the trade: its entry (or its
 * price, for an entry at the market), its stop, and the trader's risk in R (`risk` in the snapshot). The size is worked
 * out here, from the sub-account's own equity and this copy's own settings, never from the paper book's size or
 * equity: the size whose stop hit costs the trader's `riskPercent` of the equity × his R, all in (the move to the
 * stop's fill, the entry's fee and the stop's).
 */

import type { Direction } from './contract';
import { d, type Dec } from './decimal';

/** What a stop hit is sized to cost besides the price's move: the fees, and how far past its price the stop fills. */
export interface Costs {
  maker: Dec;
  taker: Dec;
  /** How far past its price a stop on this coin fills at the market, as a share of the price. */
  slippage(coin: string): Dec;
}

/**
 * The costs every entry is sized with. The fees are the exchanges' for a new account, the highest of them (BloFin's,
 * Bitget's and KuCoin's 0.02% maker and 0.06% taker; Bybit's taker is 0.055%), so a lower fee tier only makes a trade
 * risk a little less. A stop runs at the market, so it pays the taker fee and is taken to fill 0.05% past its price on
 * BTC and ETH and 0.15% on any other coin (the engine's own allowance).
 */
export const COSTS: Costs = {
  maker: d('0.0002'),
  taker: d('0.0006'),
  slippage: coin => d(coin === 'BTC' || coin === 'ETH' ? '0.0005' : '0.0015'),
};

/** No fees and no slippage: a full-size trade risks exactly `riskPercent` of the equity from its entry to its stop. The tests' default, so their sizes stay round. */
export const NO_COSTS: Costs = { maker: d(0), taker: d(0), slippage: () => d(0) };

export interface RiskSize {
  /** What its stop may cost, in USDT: equity × riskPercent ÷ 100 × his R. */
  budget: Dec;
  /** What one coin of it loses at the stop, all in. */
  perCoin: Dec;
  /** Its size in the coin, before the exchange's lot. */
  coins: Dec;
}

export function riskSize(args: {
  equity: Dec;
  /** The % of the equity a full-size trade of his risks (the config's `riskPercent`). */
  riskPercent: Dec;
  /** His risk in R (the snapshot's `risk`), 1 at most. */
  risk: Dec;
  direction: Direction;
  coin: string;
  /** Where it enters: his limit's price, or the engine's price for an entry at the market. */
  price: Dec;
  stop: Dec;
  /** A post-only order can only add liquidity, so it pays the maker fee; any other the taker's, as it may take. */
  maker: boolean;
  costs: Costs;
}): RiskSize {
  const { price, stop, costs } = args;
  const budget = args.equity.mul(args.riskPercent).div(100).mul(args.risk);
  const slip = costs.slippage(args.coin);
  const stopFill = args.direction === 'LONG' ? stop.mul(d(1).minus(slip)) : stop.mul(d(1).plus(slip));
  const perCoin = price.minus(stopFill).abs().plus(price.mul(args.maker ? costs.maker : costs.taker)).plus(stopFill.mul(costs.taker));
  return { budget, perCoin, coins: budget.div(perCoin) };
}
