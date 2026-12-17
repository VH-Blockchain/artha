import { connectorsForWallets, getDefaultConfig } from "@rainbow-me/rainbowkit";
import { injectedWallet } from "@rainbow-me/rainbowkit/wallets";
import { type Chain, defineChain } from "viem";
import { http, createConfig, type Transport } from "wagmi";
import { arbitrum, base, bsc, mainnet, optimism, polygon, sepolia } from "wagmi/chains";
import { loadSettings } from "./settings";

/**
 * Wallet config (P6.4): wagmi v2 + RainbowKit. MetaMask / WalletConnect / Coinbase etc. when a WalletConnect
 * project id is configured (VITE_WALLETCONNECT_PROJECT_ID); browser (injected) wallets only otherwise.
 * Custom RPC URLs from Settings (client-side only) override the default transports.
 */
/**
 * Local DEX fixture (P7.1, e2e/src/fixture.ts): chain 31338 with deterministic DEXes, used by the E2E tests only.
 * It is offered to wallets only when VITE_LOCALDEX_RPC_URL is set (the E2E stack sets it).
 */
const localDexRpc = import.meta.env.VITE_LOCALDEX_RPC_URL as string | undefined;
export const localDex = defineChain({
  id: 31_338,
  name: "Local DEX fixture",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [localDexRpc || "http://127.0.0.1:8546"] } },
  testnet: true,
  // RainbowKit reads these to draw the chain in the network picker.
  iconUrl: "/chain-local.svg",
  iconBackground: "#14183a",
});

/** Robinhood Chain (Arbitrum Orbit L2, gas in ETH): registry packages/config/networks/4663.json. */
export const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
  blockExplorers: { default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
  iconUrl: "/chain-robinhood.svg",
  iconBackground: "#0b2b12",
});

/** Arbitrum One first: it is the default network (the one the wallet is asked for at connect time). */
export const CHAINS: readonly [Chain, ...Chain[]] = [
  arbitrum,
  robinhood,
  mainnet,
  base,
  optimism,
  polygon,
  bsc,
  sepolia,
  ...(localDexRpc ? [localDex] : []),
];

function transports(): Record<number, Transport> {
  const custom = loadSettings().customRpc;
  return Object.fromEntries(
    CHAINS.map((c) => [
      c.id,
      http(custom[String(c.id)] || (c.id === localDex.id ? localDex.rpcUrls.default.http[0] : undefined)),
    ]),
  );
}

const projectId = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID;

export const wagmiConfig = projectId
  ? getDefaultConfig({ appName: "Artha", projectId, chains: CHAINS, transports: transports(), ssr: false })
  : createConfig({
      chains: CHAINS,
      transports: transports(),
      connectors: connectorsForWallets([{ groupName: "Browser wallet", wallets: [injectedWallet] }], {
        appName: "Artha",
        projectId: "00000000000000000000000000000000", // unused by injected wallets
      }),
    });
