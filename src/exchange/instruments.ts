/**
 * The exchange's contract specifications: an order's size is in contracts (BloFin's BTC-USDT: 0.001
 * BTC each, DOGE-USDT: 1,000 DOGE; 1 coin each where the exchange sizes orders in the coin), rounded
 * to the lot, never under the minimum; a price is rounded to the tick. Read from the public list,
 * again every 6 hours.
 */

import { type Dec, ZERO, d, floorTo, plain, roundTo, ceilTo } from '../decimal';
import type { InstrumentInfo } from './types';

export interface Spec {
  instId: string;
  contractValue: Dec;
  lotSize: Dec;
  minSize: Dec;
  tickSize: Dec;
  maxLeverage: number;
  /** The smallest order's value in USDT at its price, where the exchange has one (MEXC: 5). */
  minNotional?: Dec;
}

const REFRESH_MS = 6 * 3_600_000;

export class Instruments {
  private specs = new Map<string, Spec>();
  private readAt = 0;
  private reading: Promise<void> | null = null;

  constructor(
    private readonly load: () => Promise<InstrumentInfo[]>,
    private readonly now: () => number = Date.now
  ) {}

  async get(instId: string): Promise<Spec> {
    if (!this.specs.has(instId) || this.now() - this.readAt > REFRESH_MS) await this.refresh();
    const spec = this.specs.get(instId);
    if (!spec) throw new Error(`the exchange lists no ${instId} open for trading`);
    return spec;
  }

  private refresh(): Promise<void> {
    this.reading ??= (async () => {
      try {
        const rows = await this.load();
        const next = new Map<string, Spec>();
        for (const row of rows) {
          if (!row.live) continue;
          next.set(row.instId, {
            instId: row.instId, contractValue: d(row.contractValue), lotSize: d(row.lotSize), minSize: d(row.minSize), tickSize: d(row.tickSize), maxLeverage: row.maxLeverage,
            ...(row.minNotional ? { minNotional: d(row.minNotional) } : {}),
          });
        }
        if (next.size) {
          this.specs = next;
          this.readAt = this.now();
        }
      } finally {
        this.reading = null;
      }
    })();
    return this.reading;
  }
}

/** Contracts for a size in the coin: down to the lot; zero when under the exchange's minimum. */
export function contractsFor(spec: Spec, coin: Dec): Dec {
  const contracts = floorTo(coin.div(spec.contractValue), spec.lotSize);
  return contracts.lt(spec.minSize) ? ZERO : contracts;
}

export const coinOf = (spec: Spec, contracts: Dec): Dec => contracts.mul(spec.contractValue);

/**
 * The smallest order that opens a position at a price: the exchange's minimum in contracts, or more
 * where it also has a minimum value (MEXC refuses an order worth under 5 USDT, error 7008: on
 * 2026-12-17 its smallest BTC order, 1 contract of 0.0001 BTC, was 4.46 USDT).
 */
export function smallestAt(spec: Spec, price: Dec): Dec {
  if (!spec.minNotional?.gt(0) || !price.gt(0)) return spec.minSize;
  const byValue = ceilTo(spec.minNotional.div(spec.contractValue.mul(price)), spec.lotSize);
  return byValue.gt(spec.minSize) ? byValue : spec.minSize;
}

/** A price on the tick: `down`, `up` or the nearest. */
export function priceOn(spec: Spec, price: Dec, way: 'down' | 'up' | 'nearest' = 'nearest'): string {
  const value = way === 'down' ? floorTo(price, spec.tickSize) : way === 'up' ? ceilTo(price, spec.tickSize) : roundTo(price, spec.tickSize);
  return plain(value);
}
