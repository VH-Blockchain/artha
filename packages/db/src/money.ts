import { Prisma } from "./generated/prisma/client";

/**
 * bigint ↔ Postgres NUMERIC, exactly (golden rule 1, ADR-011). Repositories speak bigint for raw
 * amounts and decimal strings for USD; Prisma.Decimal never leaks past this package.
 */
export function toDbAmount(value: bigint): Prisma.Decimal {
  return new Prisma.Decimal(value.toString());
}

// Prisma.Decimal is decimal.js: toFixed() prints the exact stored digits, never via a JS number.
export function fromDbAmount(value: Prisma.Decimal): bigint {
  const digits = value.toFixed(0); // float-ok: exact decimal.js string formatting (ADR-011)
  if (!value.isInteger()) throw new RangeError(`fromDbAmount: ${value.toString()} is not an integer amount`);
  return BigInt(digits);
}

export function fromDbAmountOrNull(value: Prisma.Decimal | null): bigint | null {
  return value === null ? null : fromDbAmount(value);
}

const USD_RE = /^-?\d+(\.\d{1,18})?$/;

/** USD as a decimal string ("12.34"), max 18 decimals (NUMERIC(38,18)). Display/reporting only. */
export function toDbUsd(value: string): Prisma.Decimal {
  if (!USD_RE.test(value)) throw new TypeError(`toDbUsd: not a decimal string with ≤ 18 places: "${value}"`);
  return new Prisma.Decimal(value);
}

export function fromDbUsd(value: Prisma.Decimal | null): string | null {
  return value === null ? null : value.toFixed(); // float-ok: exact decimal.js string formatting (ADR-011)
}

/** Addresses are stored lowercase (BUILD_PLAN §15; CHECK constraints enforce it). */
export function dbAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new TypeError(`not an address: "${address}"`);
  return address.toLowerCase();
}
