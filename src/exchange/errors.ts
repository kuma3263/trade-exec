/**
 * What an exchange client throws, by kind, so the rest of the service never reads an exchange's own
 * codes. A client maps its exchange's answers onto these; its own code and message stay on the error
 * for the event feed (never a key, never a whole answer).
 */

/** The exchange refused the request; `code` and the message are its own. */
export class ExchangeError extends Error {
  constructor(
    readonly exchange: string,
    readonly action: string,
    readonly code: string,
    /** The exchange's own words, alone. */
    readonly detail: string,
    readonly status: number | null = null
  ) {
    super(`${exchange} ${action}: ${code} ${detail}`.trim());
    this.name = new.target.name;
  }
}

/** The key was refused (wrong, expired, or not bound to this IP): nothing more is sent with it until restart. */
export class KeyRejected extends ExchangeError {}

/** A write that may or may not have reached the exchange: look the order up by its id before sending it again. */
export class Uncertain extends ExchangeError {}

/** Our clientOrderId was already used: the order (or stop) was placed on an earlier try. */
export class DuplicateClientId extends ExchangeError {}

/** Refused for a reason that passes by itself: too many requests, the clock, the exchange busy or unreachable. */
export class Busy extends ExchangeError {}

/** Tried again by itself on the next pass: reported as a warning, not an error. */
export const passes = (error: unknown): boolean => error instanceof Uncertain || error instanceof Busy;

/** The exchange said no to this order for a reason of its own (size, margin, price...): an outcome, not a failure. */
export const isRefusal = (error: unknown): error is ExchangeError =>
  error instanceof ExchangeError && !(error instanceof KeyRejected) && !(error instanceof Uncertain) && !(error instanceof Busy) && !(error instanceof DuplicateClientId);
