import { describe, expect, it } from "vitest";
import type { Redis } from "ioredis";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { JwtService } from "./jwt";
import { RefreshStore } from "./refresh";
import { issueNonce, SiweError, verifySiwe } from "./siwe";

/** Minimal in-memory Redis (the commands these modules use). */
function memRedis() {
  const m = new Map<string, string>();
  const r = {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => {
      m.set(k, v);
      return "OK";
    },
    getdel: async (k: string) => {
      const v = m.get(k) ?? null;
      m.delete(k);
      return v;
    },
    del: async (...ks: string[]) => ks.filter((k) => m.delete(k)).length,
    multi: () => {
      const ops: Array<() => void> = [];
      const chain = {
        set: (k: string, v: string) => {
          ops.push(() => m.set(k, v));
          return chain;
        },
        exec: async () => ops.map((op) => op()),
      };
      return chain;
    },
  };
  return { redis: r as unknown as Redis, store: m }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- test double
}

describe("JwtService", () => {
  it("signs and verifies access tokens; rejects tampering, other keys and expiry", async () => {
    const jwt = new JwtService("s".repeat(40), 60);
    const t = await jwt.sign({ sub: "00000000-0000-4000-8000-000000000001", role: "USER", addr: "0xabc" });
    expect(await jwt.verify(t)).toEqual({ sub: "00000000-0000-4000-8000-000000000001", role: "USER", addr: "0xabc" });
    await expect(new JwtService("t".repeat(40), 60).verify(t)).rejects.toThrow();
    await expect(jwt.verify(`${t.slice(0, -2)}xx`)).rejects.toThrow();
    const short = new JwtService("s".repeat(40), 60);
    // @ts-expect-error -- force an already-expired token
    short.ttlSeconds = -10;
    await expect(jwt.verify(await short.sign({ sub: "x", role: "USER", addr: "0x" }))).rejects.toThrow();
    expect(new JwtService(undefined, 60).ephemeral).toBe(true);
  });

  it("key rotation: tokens from the previous key still verify; new tokens use the new key", async () => {
    const claims = { sub: "00000000-0000-4000-8000-000000000001", role: "USER" as const, addr: "0xabc" };
    const oldKey = "o".repeat(40);
    const newKey = "n".repeat(40);
    const issuedBefore = await new JwtService(oldKey, 60).sign(claims);
    const rotating = new JwtService(newKey, 60, oldKey);
    expect(await rotating.verify(issuedBefore)).toEqual(claims);
    const issuedAfter = await rotating.sign(claims);
    await expect(new JwtService(oldKey, 60).verify(issuedAfter)).rejects.toThrow(); // signed with the new key
    // After the rotation window (previous key removed), old tokens are refused.
    await expect(new JwtService(newKey, 60).verify(issuedBefore)).rejects.toThrow();
  });
});

describe("RefreshStore", () => {
  it("rotates on every use and revokes the whole family on reuse", async () => {
    const { redis } = memRedis();
    const store = new RefreshStore(redis, 3600);
    const t1 = await store.issue("user-1");
    const r1 = await store.rotate(t1);
    expect(r1).toMatchObject({ ok: true, record: { userId: "user-1" } });
    if (!r1.ok) throw new Error("unreachable");
    const r2 = await store.rotate(r1.token);
    expect(r2.ok).toBe(true);
    // t1 was already rotated away: a replay is reuse, and it kills the family (r2's token too).
    expect(await store.rotate(t1)).toEqual({ ok: false, reason: "reused" });
    if (!r2.ok) throw new Error("unreachable");
    expect(await store.rotate(r2.token)).toEqual({ ok: false, reason: "reused" });
    expect(await store.rotate("never-issued")).toEqual({ ok: false, reason: "unknown" });
  });

  it("logout revokes the token and its family", async () => {
    const { redis } = memRedis();
    const store = new RefreshStore(redis, 3600);
    const t = await store.issue("user-2");
    await store.revoke(t);
    expect((await store.rotate(t)).ok).toBe(false);
    await store.revoke("unknown"); // no-op
  });
});

describe("SIWE", () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const opts = { domain: "app.example.com", uri: "https://app.example.com", supportedChainIds: new Set([1, 8453]) };
  const message = (nonce: string, over: Partial<Parameters<typeof createSiweMessage>[0]> = {}) =>
    createSiweMessage({
      address: account.address,
      chainId: 1,
      domain: "app.example.com",
      nonce,
      uri: "https://app.example.com/login",
      version: "1",
      issuedAt: new Date(),
      ...over,
    });

  it("accepts a valid signature once (the nonce is single use)", async () => {
    const { redis } = memRedis();
    const { nonce } = await issueNonce(redis);
    const msg = message(nonce);
    const sig = await account.signMessage({ message: msg });
    expect(await verifySiwe(redis, msg, sig, opts)).toEqual({ address: account.address, chainId: 1 });
    await expect(verifySiwe(redis, msg, sig, opts)).rejects.toThrow(new SiweError("NONCE_INVALID"));
  });

  it.each([
    ["WRONG_DOMAIN", { domain: "evil.example.com" }],
    ["WRONG_URI", { uri: "https://evil.example.com/" }],
    ["UNSUPPORTED_CHAIN", { chainId: 137 }],
    ["EXPIRED", { expirationTime: new Date(Date.now() - 1_000) }],
    ["NOT_YET_VALID", { notBefore: new Date(Date.now() + 60_000) }],
    ["STALE_MESSAGE", { issuedAt: new Date(Date.now() - 11 * 60_000) }],
  ] as const)("rejects %s", async (reason, over) => {
    const { redis } = memRedis();
    const { nonce } = await issueNonce(redis);
    const msg = message(nonce, over);
    await expect(verifySiwe(redis, msg, await account.signMessage({ message: msg }), opts)).rejects.toThrow(
      new SiweError(reason),
    );
  });

  describe("loopback aliases (dev dashboard opened as localhost or 127.0.0.1)", () => {
    const dev = { domain: "127.0.0.1:5173", uri: "http://127.0.0.1:5173", supportedChainIds: new Set([1]) };
    const signIn = async (domain: string, uri: string, o: typeof dev & { loopbackAliases?: boolean }) => {
      const { redis } = memRedis();
      const { nonce } = await issueNonce(redis);
      const msg = message(nonce, { domain, uri });
      return verifySiwe(redis, msg, await account.signMessage({ message: msg }), o);
    };

    it.each([
      ["localhost:5173", "http://localhost:5173/"],
      ["[::1]:5173", "http://[::1]:5173/"],
      ["127.0.0.1:5173", "http://127.0.0.1:5173/"],
    ])("accepts %s when enabled", async (domain, uri) => {
      await expect(signIn(domain, uri, { ...dev, loopbackAliases: true })).resolves.toMatchObject({ chainId: 1 });
    });

    it("works the other way round (API configured for localhost, browser on 127.0.0.1)", async () => {
      const o = { domain: "localhost:5173", uri: "http://localhost:5173", supportedChainIds: new Set([1]) };
      await expect(
        signIn("127.0.0.1:5173", "http://127.0.0.1:5173/", { ...o, loopbackAliases: true }),
      ).resolves.toBeTruthy();
    });

    it.each([
      ["WRONG_DOMAIN", "localhost:5174", "http://localhost:5173/"], // another port is another app
      ["WRONG_DOMAIN", "evil.example.com", "http://127.0.0.1:5173/"],
      ["WRONG_URI", "localhost:5173", "http://localhost:9999/"],
    ] as const)("still rejects %s (%s)", async (reason, domain, uri) => {
      await expect(signIn(domain, uri, { ...dev, loopbackAliases: true })).rejects.toThrow(new SiweError(reason));
    });

    it("is off by default (staging and production match the domain exactly)", async () => {
      await expect(signIn("localhost:5173", "http://localhost:5173/", dev)).rejects.toThrow(
        new SiweError("WRONG_DOMAIN"),
      );
    });
  });

  it("rejects an unknown nonce, a signature by someone else, and garbage", async () => {
    const { redis } = memRedis();
    const msg = message("unissuednonce1");
    await expect(verifySiwe(redis, msg, await account.signMessage({ message: msg }), opts)).rejects.toThrow(
      new SiweError("NONCE_INVALID"),
    );
    const { nonce } = await issueNonce(redis);
    const msg2 = message(nonce);
    const other = privateKeyToAccount(generatePrivateKey());
    await expect(verifySiwe(redis, msg2, await other.signMessage({ message: msg2 }), opts)).rejects.toThrow(
      new SiweError("BAD_SIGNATURE"),
    );
    await expect(verifySiwe(redis, "hello", "0x00", opts)).rejects.toThrow(new SiweError("MALFORMED_MESSAGE"));
  });

  it("falls back to the contract verifier (ERC-1271/6492) when ecrecover does not match", async () => {
    const { redis } = memRedis();
    const { nonce } = await issueNonce(redis);
    const msg = message(nonce);
    const other = privateKeyToAccount(generatePrivateKey());
    const r = await verifySiwe(redis, msg, await other.signMessage({ message: msg }), {
      ...opts,
      contractVerifier: async () => true,
    });
    expect(r.address).toBe(account.address);
  });
});
