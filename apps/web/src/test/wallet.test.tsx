import { fireEvent, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage } from "viem/siwe";
import { type Hex, isHex, verifyMessage } from "viem";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { connect } from "wagmi/actions";
import { sepolia } from "wagmi/chains";
import { fakeNode } from "./chain";
import { API, server } from "./msw";
import { mockConfig, renderApp } from "./render";
import { session } from "./session";

describe("wallet (P6.4, wagmi mock connector)", () => {
  it("connecting is not signing in: a Sign in button appears", async () => {
    const config = mockConfig();
    await connect(config, { connector: config.connectors[0]! });
    renderApp("/", { config });
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  it("wrong network: unsupported chain prompts a switch, which resolves it", async () => {
    const config = mockConfig();
    await connect(config, { connector: config.connectors[0]!, chainId: sepolia.id });
    renderApp("/", { config });
    expect(await screen.findByText(/Unsupported network/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to Ethereum" }));
    await waitFor(() => expect(screen.queryByText(/Unsupported network/)).toBeNull());
  });

  it("a rejected signature is reported calmly and leaves the user signed out", async () => {
    server.use(
      http.get(`${API}/auth/nonce`, () =>
        HttpResponse.json({ nonce: "abcdef123456", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      ),
    );
    const config = mockConfig({ signMessageError: true });
    await connect(config, { connector: config.connectors[0]! });
    renderApp("/", { config });
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Signature rejected in your wallet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  it("SIWE: signs an EIP-4361 message the API can verify, then shows the session", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const node = fakeNode({
      owner: account.address,
      signer: (data: Hex) => account.signMessage({ message: { raw: data } }),
    });
    let verified: { message: string; signature: Hex } | null = null;
    server.use(
      node.handler,
      http.get(`${API}/auth/nonce`, () =>
        HttpResponse.json({ nonce: "abcdef123456", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      ),
      http.post(`${API}/auth/verify`, async ({ request }) => {
        const body = z.object({ message: z.string(), signature: z.string() }).parse(await request.json());
        if (!isHex(body.signature)) throw new Error("signature is not hex");
        verified = { message: body.message, signature: body.signature };
        return HttpResponse.json(session(account.address));
      }),
    );
    const config = mockConfig(undefined, [account.address]);
    await connect(config, { connector: config.connectors[0]! });
    renderApp("/", { config });
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/Signed in 0x/)).toBeTruthy();
    const v = verified as { message: string; signature: Hex } | null;
    expect(v).not.toBeNull();
    const msg = parseSiweMessage(v!.message);
    expect(msg).toMatchObject({
      address: account.address,
      nonce: "abcdef123456",
      chainId: 1,
      domain: location.host,
      version: "1",
    });
    expect(await verifyMessage({ address: account.address, message: v!.message, signature: v!.signature })).toBe(true);
  });
});
