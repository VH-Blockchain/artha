import { type Address, type Hex, isAddress, isHex } from "viem";

/** API strings → viem types through a real check (never a bare cast): a malformed value throws loudly. */
export function toAddress(s: string): Address {
  if (!isAddress(s, { strict: false })) throw new Error(`not an address: ${s}`);
  return s;
}
export const maybeAddress = (s: string | null | undefined): Address | undefined =>
  s && isAddress(s, { strict: false }) ? s : undefined;
export function toHex(s: string): Hex {
  if (!isHex(s)) throw new Error("not hex data");
  return s;
}
export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
