import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import { type Address, getAddress, type Hex, recoverMessageAddress } from "viem";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";

/**
 * Sign-In with Ethereum (EIP-4361, ADR-009, P5.1). The nonce is single-use: issued with a TTL, consumed
 * atomically at verify (DEL returns 1 to exactly one caller; works on every Redis version), so a signed
 * message can never be replayed.
 */
export const NONCE_TTL_SECONDS = 300;
/** Messages issued more than this long ago are refused even without an expirationTime. */
const MAX_MESSAGE_AGE_MS = 10 * 60_000;

const nonceKey = (n: string) => `auth:nonce:${n}`;

export async function issueNonce(redis: Redis): Promise<{ nonce: string; expiresAt: Date }> {
  const nonce = randomBytes(16).toString("hex"); // EIP-4361: ≥ 8 alphanumeric chars
  await redis.set(nonceKey(nonce), "1", "EX", NONCE_TTL_SECONDS);
  return { nonce, expiresAt: new Date(Date.now() + NONCE_TTL_SECONDS * 1000) };
}

export type SiweFailure =
  | "MALFORMED_MESSAGE"
  | "WRONG_DOMAIN"
  | "WRONG_URI"
  | "UNSUPPORTED_CHAIN"
  | "EXPIRED"
  | "NOT_YET_VALID"
  | "STALE_MESSAGE"
  | "NONCE_INVALID"
  | "BAD_SIGNATURE";

export class SiweError extends Error {
  constructor(readonly reason: SiweFailure) {
    super(reason);
    this.name = "SiweError";
  }
}

export interface SiweOptions {
  domain: string;
  uri: string;
  supportedChainIds: ReadonlySet<number>;
  /**
   * Development only: treat `localhost`, `127.0.0.1` and `[::1]` as the same host (same port), so the dev
   * dashboard signs in whichever loopback name the browser used. Never set in staging or production.
   */
  loopbackAliases?: boolean;
  /** ERC-1271 / ERC-6492 smart-account signatures need a chain client (viem verifyMessage handles both). */
  contractVerifier?: (chainId: number, a: { address: Address; message: string; signature: Hex }) => Promise<boolean>;
  now?: () => Date;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** `host[:port]` or a URL origin, with any loopback host name folded to one spelling when allowed. */
function normalizeOrigin(url: URL, loopbackAliases: boolean): string {
  if (loopbackAliases && LOOPBACK.has(url.hostname)) url.hostname = "127.0.0.1";
  return url.origin;
}

function sameDomain(signed: string, expected: string, loopbackAliases: boolean): boolean {
  if (signed === expected) return true;
  if (!loopbackAliases) return false;
  try {
    // EIP-4361 domain is an RFC 3986 authority (host[:port]); compare it as an origin.
    return normalizeOrigin(new URL(`http://${signed}`), true) === normalizeOrigin(new URL(`http://${expected}`), true);
  } catch {
    return false;
  }
}

/** Validates everything, consumes the nonce, and returns the signing address. Throws SiweError. */
export async function verifySiwe(
  redis: Redis,
  message: string,
  signature: Hex,
  o: SiweOptions,
): Promise<{ address: Address; chainId: number }> {
  const parsed = parseSiweMessage(message);
  if (!parsed.address || !parsed.nonce || !parsed.domain || !parsed.uri || !parsed.chainId || !parsed.issuedAt) {
    throw new SiweError("MALFORMED_MESSAGE");
  }
  const now = o.now?.() ?? new Date();
  const loopback = o.loopbackAliases ?? false;
  if (!sameDomain(parsed.domain, o.domain, loopback)) throw new SiweError("WRONG_DOMAIN");
  let uriOrigin: string;
  try {
    uriOrigin = normalizeOrigin(new URL(parsed.uri), loopback);
  } catch {
    throw new SiweError("MALFORMED_MESSAGE");
  }
  if (uriOrigin !== normalizeOrigin(new URL(o.uri), loopback)) throw new SiweError("WRONG_URI");
  if (!o.supportedChainIds.has(parsed.chainId)) throw new SiweError("UNSUPPORTED_CHAIN");
  if (parsed.expirationTime && parsed.expirationTime.getTime() <= now.getTime()) throw new SiweError("EXPIRED");
  if (parsed.notBefore && parsed.notBefore.getTime() > now.getTime()) throw new SiweError("NOT_YET_VALID");
  if (now.getTime() - parsed.issuedAt.getTime() > MAX_MESSAGE_AGE_MS) throw new SiweError("STALE_MESSAGE");
  if (!validateSiweMessage({ message: parsed, domain: parsed.domain, time: now }))
    throw new SiweError("MALFORMED_MESSAGE");

  // Single use: whoever deletes it first wins; a replay finds nothing.
  const consumed = await redis.del(nonceKey(parsed.nonce));
  if (consumed !== 1) throw new SiweError("NONCE_INVALID");

  const address = getAddress(parsed.address);
  let ok = false;
  try {
    ok = (await recoverMessageAddress({ message, signature })) === address;
  } catch {
    ok = false;
  }
  if (!ok && o.contractVerifier) ok = await o.contractVerifier(parsed.chainId, { address, message, signature });
  if (!ok) throw new SiweError("BAD_SIGNATURE");
  return { address, chainId: parsed.chainId };
}
