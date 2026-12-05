import { render } from "@testing-library/react";
import { http as viemHttp } from "viem";
import { createConfig } from "wagmi";
import { sepolia } from "wagmi/chains";
import { mock, type MockParameters } from "wagmi/connectors";
import { App } from "../app/App";
import { RPC_URL, testChain } from "./chain";
import { FakeWs } from "./FakeWs";

export const TEST_ACCOUNT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;

/**
 * wagmi config with the mock connector. Every chain's RPC is the in-memory node (MSW), so nothing leaves the
 * test process; `pollingInterval` is short so receipts resolve quickly.
 */
export function mockConfig(
  features?: MockParameters["features"],
  accounts: MockParameters["accounts"] = [TEST_ACCOUNT],
) {
  const sep = { ...sepolia, rpcUrls: { default: { http: [RPC_URL] } } };
  return createConfig({
    chains: [testChain, sep],
    // reconnect: survive WagmiProvider's reconnect-on-mount like a real, previously-authorized wallet
    connectors: [mock({ accounts, features: { reconnect: true, ...features } })],
    transports: { [testChain.id]: viemHttp(RPC_URL), [sep.id]: viemHttp(RPC_URL) },
    pollingInterval: 20,
  });
}

export function renderApp(path: string, opts: { config?: ReturnType<typeof mockConfig>; ws?: FakeWs } = {}) {
  const ws = opts.ws ?? new FakeWs();
  const config = opts.config ?? mockConfig();
  return { ws, config, ...render(<App initialPath={path} config={config} ws={ws} />) };
}
