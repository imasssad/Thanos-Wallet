// Copied from packages/sdk-core/src/swaps/amount.ts by scripts/sync-swap-core.mjs — edit the original and re-run it.
/**
 * Exact decimal maths for swap amounts.
 *
 * Token amounts are decimal strings and must stay that way. Every Swap
 * screen used to rank providers with `Number(b.toAmount) - Number(a.toAmount)`,
 * which converts to an IEEE-754 double: integers above 2^53 lose precision
 * outright, and most 18-decimal fractions cannot be represented at all. Two
 * quotes differing in the last few wei could compare equal, or the wrong way
 * round, and the wallet would route the user to the worse one.
 *
 * Everything here works on BigInt after scaling by a fixed number of decimal
 * places, so comparisons are exact for any value either provider can send.
 */

/** A value this module refused to read. Callers treat it as a bad response,
 *  never as zero — a zero would read as "this route pays nothing". */
export class InvalidAmount extends Error {
  constructor(value: unknown, reason: string) {
    super(`Invalid amount ${JSON.stringify(value)}: ${reason}`);
    this.name = 'InvalidAmount';
  }
}

/** Plain decimal only: optional sign, digits, optional single fraction.
 *  Deliberately rejects exponent form ("1e18"), hex, spaces, thousands
 *  separators, Infinity and NaN — none of which belong in a wire amount. */
const DECIMAL = /^-?(?:\d+)(?:\.\d+)?$/;

export function isDecimalString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && DECIMAL.test(value.trim());
}

/**
 * Scale a decimal string to a BigInt with `decimals` places.
 *
 * `toScaledBigInt('1.5', 18)` → 1500000000000000000n.
 *
 * Throws `InvalidAmount` rather than returning a sentinel: an unreadable
 * amount is a broken response, and the caller has to say so.
 */
export function toScaledBigInt(value: unknown, decimals = 18): bigint {
  if (!isDecimalString(value)) throw new InvalidAmount(value, 'not a plain decimal string');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new InvalidAmount(value, `implausible decimals ${decimals}`);
  }
  const raw = value.trim();
  const negative = raw.startsWith('-');
  const [whole, fraction = ''] = (negative ? raw.slice(1) : raw).split('.');
  if (fraction.length > decimals) {
    // More precision than the scale can hold. Truncating here would silently
    // change the number, so refuse instead.
    throw new InvalidAmount(value, `more than ${decimals} decimal places`);
  }
  const scaled = BigInt(whole + fraction.padEnd(decimals, '0'));
  return negative ? -scaled : scaled;
}

/**
 * Scaled BigInt back to a plain decimal string — the inverse of
 * `toScaledBigInt`, so an amount can make the round trip without ever
 * becoming a Number.
 *
 * Trailing zeros in the fraction are dropped ("1.50" → "1.5", "2.0" → "2")
 * because they carry no value and the wire format has no fixed width.
 */
export function fromScaledBigInt(scaled: bigint, decimals = 18): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new InvalidAmount(String(scaled), `implausible decimals ${decimals}`);
  }
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals === 0 ? '' : digits.slice(digits.length - decimals).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Exact comparison of two decimal strings: -1, 0 or 1 (sort order). */
export function compareDecimalStrings(a: unknown, b: unknown, decimals = 18): -1 | 0 | 1 {
  const x = toScaledBigInt(a, decimals);
  const y = toScaledBigInt(b, decimals);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Sort comparator putting the LARGEST amount first — the better route. */
export function byLargestAmount<T>(amountOf: (item: T) => unknown, decimals = 18) {
  return (a: T, b: T): number => compareDecimalStrings(amountOf(b), amountOf(a), decimals);
}

/** True when the amount is a readable decimal strictly greater than zero.
 *  A quote offering zero or less is not a quote. */
export function isPositiveAmount(value: unknown, decimals = 18): boolean {
  try {
    return toScaledBigInt(value, decimals) > 0n;
  } catch {
    return false;
  }
}
