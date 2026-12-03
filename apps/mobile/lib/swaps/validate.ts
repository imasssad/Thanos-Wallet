// Copied from packages/sdk-core/src/swaps/validate.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * Strict validation of a swap provider's response.
 *
 * The rule: a response the wallet cannot read in full is an error, never a
 * partially-trusted object. Two cases this is written for:
 *
 *  - **A shape we did not expect.** Our clients used to accept anything that
 *    merely had the right field names, and defaulted the rest. A quote with
 *    a missing or unreadable `toAmount` would flow into the UI and be
 *    compared against a real one.
 *
 *  - **An error delivered inside a 2xx body.** Ignite documents application
 *    errors as `{ error, code }` and sends some of them with a 200 — a
 *    rejected order comes back as `accepted: false` with a `rejectCode`, and
 *    `CUSTODY_HOLD` means the account is frozen pending reconciliation. A
 *    status-code-only check reads those as success, which is the worst
 *    possible reading: the user is told their swap worked.
 */

import { isDecimalString, isPositiveAmount } from './amount';

/** A provider replied, but not with something we are willing to act on. */
export class SwapResponseInvalid extends Error {
  /** The provider's own error code, when it sent one (e.g. CUSTODY_HOLD). */
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'SwapResponseInvalid';
    this.code = code;
  }
}

function asRecord(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new SwapResponseInvalid('Response was not a JSON object');
  }
  return body as Record<string, unknown>;
}

/**
 * Refuse an error envelope carried inside a successful HTTP response.
 *
 * Checked before any field is read, so a body that is *both* an error and
 * shaped like a quote is still refused.
 */
export function assertNoErrorEnvelope(body: unknown): void {
  const o = asRecord(body);

  // `{ error, code }` — the documented error envelope.
  const code = typeof o.code === 'string' ? o.code : undefined;
  const error = typeof o.error === 'string' ? o.error : undefined;
  if (error || (code && code !== 'OK')) {
    throw new SwapResponseInvalid(error || `Provider returned ${code}`, code);
  }

  // A rejected order: HTTP 200 with accepted:false and a reject code.
  if (o.accepted === false || o.status === 'rejected') {
    const reject = typeof o.rejectCode === 'string' ? o.rejectCode : undefined;
    const reason = typeof o.rejectReason === 'string' ? o.rejectReason : undefined;
    throw new SwapResponseInvalid(reason || `Provider rejected the request${reject ? ` (${reject})` : ''}`, reject);
  }
}

export interface ValidatedQuote {
  quoteId:   string;
  fromAmount: string;
  toAmount:  string;
}

/**
 * Validate the fields the wallet actually acts on: the id it will quote back,
 * and the two amounts it shows and compares. Anything missing, mistyped or
 * non-positive is an error.
 *
 * Deliberately does NOT coerce. A number where a decimal string belongs is a
 * contract mismatch, and silently accepting it would reintroduce the float
 * path this change exists to remove.
 */
export function validateQuote(body: unknown, provider: string): ValidatedQuote {
  assertNoErrorEnvelope(body);
  const o = asRecord(body);

  const quoteId = o.quoteId;
  if (typeof quoteId !== 'string' || quoteId.trim() === '') {
    throw new SwapResponseInvalid(`${provider}: quote is missing quoteId`);
  }
  for (const field of ['fromAmount', 'toAmount'] as const) {
    if (!isDecimalString(o[field])) {
      throw new SwapResponseInvalid(`${provider}: ${field} is not a decimal string`);
    }
  }
  if (!isPositiveAmount(o.toAmount)) {
    throw new SwapResponseInvalid(`${provider}: quote pays out ${String(o.toAmount)}`);
  }
  return {
    quoteId:    quoteId.trim(),
    fromAmount: (o.fromAmount as string).trim(),
    toAmount:   (o.toAmount as string).trim(),
  };
}

/** The quote fields every Swap screen reads. */
export interface ValidatedIgniteQuote extends ValidatedQuote {
  from:        string;
  to:          string;
  rate:        number;
  feeFrom:     string;
  expiresAt:   number;
  priceImpact?: number;
}

/**
 * Validate an Ignite quote in full — every field the UI goes on to display
 * or compare. A partially-readable quote is refused outright rather than
 * defaulted, because each default is a number shown to someone deciding
 * whether to trade.
 *
 * `rate` is a display ratio, not an amount: it is read as a number, and the
 * amounts it is derived from stay decimal strings.
 */
export function validateIgniteQuote(body: unknown, provider = 'Ignite'): ValidatedIgniteQuote {
  const base = validateQuote(body, provider);          // also refuses error envelopes
  const o = body as Record<string, unknown>;

  for (const field of ['from', 'to'] as const) {
    if (typeof o[field] !== 'string' || (o[field] as string).trim() === '') {
      throw new SwapResponseInvalid(`${provider}: quote is missing ${field}`);
    }
  }
  if (!isDecimalString(o.feeFrom)) {
    throw new SwapResponseInvalid(`${provider}: feeFrom is not a decimal string`);
  }
  if (typeof o.rate !== 'number' || !Number.isFinite(o.rate) || o.rate <= 0) {
    throw new SwapResponseInvalid(`${provider}: rate is not a positive number`);
  }
  if (typeof o.expiresAt !== 'number' || !Number.isFinite(o.expiresAt) || o.expiresAt <= 0) {
    throw new SwapResponseInvalid(`${provider}: expiresAt is not a timestamp`);
  }
  if (o.priceImpact !== undefined && (typeof o.priceImpact !== 'number' || !Number.isFinite(o.priceImpact))) {
    throw new SwapResponseInvalid(`${provider}: priceImpact is not a number`);
  }
  return {
    ...base,
    from:      (o.from as string).trim(),
    to:        (o.to as string).trim(),
    rate:      o.rate,
    feeFrom:   (o.feeFrom as string).trim(),
    expiresAt: o.expiresAt,
    ...(o.priceImpact !== undefined ? { priceImpact: o.priceImpact as number } : {}),
  };
}
