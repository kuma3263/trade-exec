/**
 * The short reason code on every warning and error a copy reports: what went wrong in one word, for
 * the engine's Discord line and its title ("ERROR EXCH_DOWN: reconcile failed: ..."), while the text
 * keeps the detail. Set where the thing happens, never read back out of a text. `OK` is on the event
 * that says a failure is over.
 *
 * The engine shows whatever code it is given, so one added here needs no change there. The README's
 * table lists every one (`reasons.test.ts` checks it).
 */

import { Busy, ExchangeError, KeyRejected, Uncertain } from './exchange/errors';

export const REASONS = {
  OK: 'What failed before works again',

  NET: 'This copy could not reach the exchange: its internet, Wi-Fi or DNS',
  TIMEOUT: 'The exchange did not answer in time',
  EXCH_DOWN: 'The exchange answered with a server error of its own',
  EXCH_BUSY: 'The exchange turned the request away for now (busy, or the clock)',
  RATE_LIMIT: 'Too many requests',
  IP_BLOCKED: 'The exchange refused this address (too many requests, or a place it does not serve)',
  KEY_REFUSED: 'The exchange refused the key: nothing more is sent for that trader until a restart',
  UNSURE: 'A request may or may not have gone through: it is looked up before it is sent again',
  REFUSED: "The exchange said no, for the reason in the text",
  INTERNAL: 'Something in trade-exec itself, not the exchange',

  PAST_STOP: 'The price is already past the stop',
  TOO_LATE: 'The paper trade opened too long ago to enter now',
  TOO_SMALL: "Under the exchange's smallest order",
  NO_FUNDS: 'Not enough USDT in the sub-account',
  BAD_PRICE: 'The entry has no price, or is on the wrong side of its stop',
  LEVERAGE: 'More leverage than the exchange allows on this coin',
  NO_RISK: "The engine sent no usable risk, so the size can't be worked out",
  COIN_BUSY: 'The sub-account already has a position or an entry on this coin',
  NOT_FILLED: 'The entry did not fill in time and was given up',
  PRICE_RAN: 'The price ran too far from the paper entry to chase',
  CROSSED: "The exchange cancelled a post-only entry on arrival: it goes at the book instead",
  ENTRY_GONE: 'The resting entry is gone from the exchange with nothing held',
  HALTED: 'New entries are halted',
  NOT_READY: 'The sub-account is not ready, so nothing is entered',
  NO_ADD: 'The paper trade was added to; a copy never adds',

  NO_STOP: 'A position or an entry was found with no stop',
  STOP_FIXED: 'The stop on the exchange was not the paper one, and was put right',
  UNKNOWN_POSITION: "A position the engine doesn't know: new entries are halted",
  UNKNOWN_ORDER: 'An entry the engine did not ask for was cancelled',

  NOT_FOLLOWED: 'The engine does not follow this trader',
  NO_BOOK: "The engine sent no book for this trader's strategy",
  NEW_ENGINE: 'Snapshots now come from another engine account',
  NEW_STRATEGY: "The trader's strategy was changed",
  TRIMMED: 'Too many events for one answer: the oldest were left out',
} as const;

export type ReasonCode = keyof typeof REASONS;

/** An exchange's own server errors: an HTTP status, or the same number as the code in a 200 answer (BloFin's "500 Server internal error" of 2026-12-24, MEXC's 500 to 504). */
const isServerError = (error: ExchangeError): boolean => (error.status !== null && error.status >= 500) || /^50\d$/.test(error.code);

/** Why a request to the exchange (or the code around it) failed. */
export function reasonOf(error: unknown): ReasonCode {
  if (!(error instanceof ExchangeError)) return 'INTERNAL';
  if (error instanceof KeyRejected) return 'KEY_REFUSED';
  // The clients give an unanswered request the code `network`, with the thrown error's name first in its detail.
  if (error.code === 'network') return error.detail.startsWith('TimeoutError') ? 'TIMEOUT' : 'NET';
  if (error.status === 429 || error.code === '429') return 'RATE_LIMIT';
  if (isServerError(error)) return 'EXCH_DOWN';
  if (error instanceof Uncertain) return 'UNSURE';
  if (error instanceof Busy) return error.status === 403 ? 'IP_BLOCKED' : 'EXCH_BUSY';
  return 'REFUSED';
}
