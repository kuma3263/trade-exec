/**
 * Exact decimals for prices, sizes and money: decimal.js (the library Prisma's Decimal is), cloned
 * at 40 digits, the same as the engine's.
 */

import Decimal from 'decimal.js';

export const Dec = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Dec = Decimal;

export const d = (value: string | number | Dec): Dec => new Dec(value);
export const ZERO = d(0);

/** Down to a whole number of steps: a size is never rounded up. */
export const floorTo = (value: Dec, step: Dec): Dec => value.div(step).floor().mul(step);
export const ceilTo = (value: Dec, step: Dec): Dec => value.div(step).ceil().mul(step);
export const roundTo = (value: Dec, step: Dec): Dec => value.div(step).round().mul(step);

/** A price or size as BloFin takes it: plain digits, no exponent, no trailing zeros. */
export const plain = (value: Dec): string => {
  const text = value.toFixed();
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
};
