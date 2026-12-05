import { formatUnits } from "viem";

/**
 * Amount formatting (P6.3, golden rule 1). Raw amounts arrive as decimal strings in base units; they are
 * converted with viem's formatUnits (string arithmetic on bigint) and grouped as strings. No Number() on
 * raw amounts, ever: a JS number loses precision above 2^53 (≈ 0.009 ETH in wei).
 */
function group(intPart: string): string {
  const neg = intPart.startsWith("-");
  const digits = neg ? intPart.slice(1) : intPart;
  const out = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return neg ? `-${out}` : out;
}

/** Trim a decimal string to `maxFrac` fractional digits (truncation, never rounding up a profit). */
export function trimDecimal(value: string, maxFrac: number): string {
  const [i, f = ""] = value.split(".");
  const frac = f.slice(0, maxFrac).replace(/0+$/, "");
  return frac ? `${group(i!)}.${frac}` : group(i!);
}

/** "1234567890000000000" (18) → "1.23456789"; signed raw values allowed. */
export function formatAmount(raw: string | bigint, decimals: number, maxFrac = 6): string {
  const v = typeof raw === "bigint" ? raw : BigInt(raw);
  return trimDecimal(formatUnits(v, decimals), maxFrac);
}

/** USD decimal string ("1234.5678") → "$1,234.56"; null → "—". Display only. */
export function formatUsd(value: string | null | undefined, maxFrac = 2): string {
  if (value === null || value === undefined) return "—";
  const neg = value.startsWith("-");
  const body = trimDecimal(neg ? value.slice(1) : value, maxFrac);
  const [i, f = ""] = body.split(".");
  const padded = maxFrac > 0 ? `${i}.${f.padEnd(Math.min(2, maxFrac), "0")}` : i;
  return `${neg ? "-" : ""}$${padded}`;
}

/** 123 bps → "1.23%" (integer math on bps). */
export function formatBps(bps: number): string {
  const neg = bps < 0;
  const a = Math.abs(Math.trunc(bps));
  return `${neg ? "-" : ""}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}%`;
}

export function shortAddress(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

export function explorerTx(explorerUrl: string | null | undefined, hash: string): string | null {
  return explorerUrl ? `${explorerUrl.replace(/\/$/, "")}/tx/${hash}` : null;
}

export function explorerAddress(explorerUrl: string | null | undefined, address: string): string | null {
  return explorerUrl ? `${explorerUrl.replace(/\/$/, "")}/address/${address}` : null;
}

/** Signed raw amount comparison without Number(). */
export function isPositive(raw: string): boolean {
  return BigInt(raw) > 0n;
}
