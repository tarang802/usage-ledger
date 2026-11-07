/**
 * Exact integer money.
 *
 * Amounts are bigint micro-units (1e-6 of a currency unit). Line amounts can be fractional
 * micro-units ("1500 micro per 1000 tokens" is 1.5 micro per token), so they are carried
 * exactly in scaled units of 1e-6 micro and rounded once, at the invoice total.
 * See docs/adr/0001-money-and-rounding.md.
 */

/** Scaled units per micro-unit. */
export const SCALE = 1_000_000n;

/** Round scaled / scale to the nearest integer, ties to even. Works for negative values. */
export function roundHalfEven(scaled: bigint, scale: bigint = SCALE): bigint {
  if (scale <= 0n) throw new RangeError('scale must be positive');
  const quotient = scaled / scale; // truncates toward zero
  const remainder = scaled % scale; // same sign as scaled
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  const awayFromZero = scaled < 0n ? quotient - 1n : quotient + 1n;
  if (twice < scale) return quotient;
  if (twice > scale) return awayFromZero;
  return quotient % 2n === 0n ? quotient : awayFromZero;
}

/** Scaled amount to a decimal micro-unit string with six fraction digits, e.g. "1500.250000". */
export function formatScaled(scaled: bigint): string {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const whole = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(6, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

/** Inverse of formatScaled; also accepts PostgreSQL numeric output with 0 to 6 fraction digits. */
export function parseScaled(text: string): bigint {
  const match = /^(-)?(\d+)(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) throw new RangeError(`not a micro-unit decimal: ${text}`);
  const [, sign, whole, frac = ''] = match;
  const value = BigInt(whole!) * SCALE + BigInt(frac.padEnd(6, '0'));
  return sign ? -value : value;
}

/**
 * Parse an integer from JSON input: a safe-integer number or a string of digits. Floats,
 * exponents and unsafe integers are refused, so precision is never lost silently.
 */
export function parseInteger(value: unknown): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string' && /^-?\d{1,30}$/.test(value)) return BigInt(value);
  if (typeof value === 'bigint') return value;
  return null;
}
