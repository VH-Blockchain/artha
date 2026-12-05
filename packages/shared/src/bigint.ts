/**
 * Exact integer money helpers (golden rule 1, ADR-011). Amounts are raw base units as bigint.
 * Never convert amounts to `number`.
 */
export const Rounding = { DOWN: "DOWN", UP: "UP" } as const;
export type Rounding = (typeof Rounding)[keyof typeof Rounding];

export const BPS_DENOMINATOR = 10_000n;
export const UINT256_MAX = (1n << 256n) - 1n;

/**
 * floor or ceil of (a * b / d) with no intermediate overflow (bigint is arbitrary precision).
 * Round DOWN for amounts we receive, UP for amounts we owe (fees, repayments).
 */
export function mulDiv(a: bigint, b: bigint, d: bigint, rounding: Rounding = Rounding.DOWN): bigint {
  if (d === 0n) throw new RangeError("mulDiv: division by zero");
  if (a < 0n || b < 0n || d < 0n) throw new RangeError("mulDiv: operands must be non-negative");
  const product = a * b;
  const quotient = product / d;
  return rounding === Rounding.UP && product % d !== 0n ? quotient + 1n : quotient;
}

/** amount × bps / 10 000, e.g. fee or slippage tolerance. */
export function applyBps(amount: bigint, bps: bigint, rounding: Rounding = Rounding.DOWN): bigint {
  if (bps < 0n || bps > BPS_DENOMINATOR) throw new RangeError(`applyBps: bps out of range: ${bps}`);
  return mulDiv(amount, bps, BPS_DENOMINATOR, rounding);
}

/** Minimum acceptable output given a max slippage in bps (rounded DOWN, i.e. conservative). */
export function minOutWithSlippage(expectedOut: bigint, maxSlippageBps: bigint): bigint {
  return mulDiv(expectedOut, BPS_DENOMINATOR - maxSlippageBps, BPS_DENOMINATOR, Rounding.DOWN);
}

const INTEGER_RE = /^-?\d+$/;

/** Parse a decimal integer string (API/DB format) into bigint, rejecting floats, hex and junk. */
export function parseBigInt(value: string): bigint {
  if (!INTEGER_RE.test(value)) throw new TypeError(`parseBigInt: not a decimal integer string: "${value}"`);
  return BigInt(value);
}

/** JSON.stringify replacer: bigint → decimal string (API contract: amounts are strings). */
export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function stringifyJson(value: unknown, space?: number): string {
  return JSON.stringify(value, bigintReplacer, space);
}

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

function checkDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError(`decimals must be an integer 0..255, got ${decimals}`);
  }
}

/**
 * Human decimal string → raw base units, exactly ("1.5", 6 → 1500000n).
 * Throws instead of rounding when the value has more fraction digits than the token supports.
 * Takes a string, never a number: a JS number has already lost precision (golden rule 1).
 */
export function toUnits(value: string, decimals: number): bigint {
  checkDecimals(decimals);
  const m = DECIMAL_RE.exec(value.trim());
  if (!m) throw new TypeError(`toUnits: not a decimal string: "${value}"`);
  const [, sign, whole = "0", frac = ""] = m;
  if (frac.length > decimals && /[^0]/.test(frac.slice(decimals))) {
    throw new RangeError(`toUnits: "${value}" has more than ${decimals} decimal places`);
  }
  const units = BigInt(whole + frac.slice(0, decimals).padEnd(decimals, "0"));
  return sign ? -units : units;
}

/** Raw base units → exact human decimal string, trailing zeros trimmed (1500000n, 6 → "1.5"). */
export function fromUnits(amount: bigint, decimals: number): string {
  checkDecimals(decimals);
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}
