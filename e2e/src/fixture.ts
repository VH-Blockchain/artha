// Fixture transactions are sent one by one: the nonce order *is* the address plan.
/* oxlint-disable no-await-in-loop */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Abi,
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  getContractAddress,
  type Hex,
  http,
  isHex,
  keccak256,
  parseUnits,
  type PublicClient,
} from "viem";

/**
 * Local DEX fixture (P7.1): a self-contained chain for the E2E scenario and for offline demos. Plain anvil
 * with chain id 31338, two Uniswap-V2-style DEXes (CREATE2 pairs, 0.3% fee), WETH/USDC, a Balancer-style
 * flash lender, Multicall3 and the platform contracts, all deployed by anvil's unlocked dev account #9 in a
 * fixed order. Addresses are therefore deterministic and live in packages/config/networks/31338.json
 * (`pnpm --filter @arb/e2e registry` regenerates it, and a test fails on drift). No private keys: anvil
 * signs for its dev accounts.
 */
export const FIXTURE_CHAIN_ID = 31338;
export const DEFAULT_PORT = 8546;
/** anvil default-mnemonic dev accounts (public addresses, unlocked by anvil). */
export const DEPLOYER: Address = "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720"; // #9
export const WHALE: Address = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f"; // #8
export const USER: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // #0

export const fixtureChain = (rpcUrl: string) =>
  defineChain({
    id: FIXTURE_CHAIN_ID,
    name: "Local DEX fixture",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });

const ARTIFACTS = join(import.meta.dirname, "../../contracts/artifacts");
const ARTIFACT_PATHS: Record<string, string> = {
  MockERC20: "test/mocks/Tokens.sol/MockERC20.json",
  MockV2Factory: "test/mocks/UniswapV2Mocks.sol/MockV2Factory.json",
  MockV2Router: "test/mocks/UniswapV2Mocks.sol/MockV2Router.json",
  MockV2Pair: "test/mocks/UniswapV2Mocks.sol/MockV2Pair.json",
  MockBalancerVault: "test/mocks/FlashLenderMocks.sol/MockBalancerVault.json",
  Multicall3Lite: "test/mocks/Multicall3Lite.sol/Multicall3Lite.json",
  UniswapV2Adapter: "src/adapters/UniswapV2Adapter.sol/UniswapV2Adapter.json",
  UniswapV3Adapter: "src/adapters/UniswapV3Adapter.sol/UniswapV3Adapter.json",
  BalancerFlashLoan: "src/flashloan/BalancerFlashLoan.sol/BalancerFlashLoan.json",
  AaveV3FlashLoan: "src/flashloan/AaveV3FlashLoan.sol/AaveV3FlashLoan.json",
  ArbExecutor: "src/ArbExecutor.sol/ArbExecutor.json",
  ExecutorFactory: "src/ExecutorFactory.sol/ExecutorFactory.json",
};

/** Hardhat artifact (contracts must be built: `pnpm --filter @arb/contracts build`). */
export function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const rel = ARTIFACT_PATHS[name];
  if (!rel) throw new Error(`no artifact mapping for ${name}`);
  const json: unknown = JSON.parse(readFileSync(join(ARTIFACTS, rel), "utf8"));
  if (typeof json !== "object" || json === null || !("abi" in json) || !("bytecode" in json)) {
    throw new Error(`${rel}: not a Hardhat artifact`);
  }
  const { abi, bytecode } = json;
  if (!Array.isArray(abi) || typeof bytecode !== "string" || !isHex(bytecode)) throw new Error(`${rel}: malformed`);
  return { abi: abi as Abi, bytecode }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- compiler output
}

const at = (nonce: number) => getContractAddress({ from: DEPLOYER, nonce: BigInt(nonce) });

/** Deployment order = nonce order. Changing it changes every address (and the committed registry). */
export const PLAN = {
  weth: at(0),
  usdc: at(1),
  uniFactory: at(2),
  sushiFactory: at(3),
  uniRouter: at(4),
  sushiRouter: at(5),
  balancerVault: at(6),
  multicall3: at(7),
  // deploy-core (registry order): one adapter per DEX, flash modules, implementation, factory.
  uniAdapter: at(8),
  sushiAdapter: at(9),
  balancerModule: at(10),
  implementation: at(11),
  executorFactory: at(12),
} as const;

export const pairInitCodeHash = () => keccak256(artifact("MockV2Pair").bytecode);

const SOURCE = "https://github.com/VH-Blockchain/arbitrage/blob/main/e2e/src/fixture.ts";

/** The registry entry for chain 31338 (written to packages/config/networks/31338.json). */
export function registryJson() {
  const hash = pairInitCodeHash();
  return {
    chainId: FIXTURE_CHAIN_ID,
    key: "localdex",
    name: "Local DEX fixture (anvil)",
    nativeToken: { symbol: "ETH", decimals: 18 },
    wrappedNative: PLAN.weth,
    blockTimeMs: 1000,
    gas: { type: "eip1559", l1DataFee: "none" },
    multicall3: PLAN.multicall3,
    isTestnet: true,
    isLocal: true,
    explorerUrl: null,
    deployments: {
      executorFactory: PLAN.executorFactory,
      implementation: PLAN.implementation,
      adapters: { "uniswap-v2": PLAN.uniAdapter, "sushiswap-v2": PLAN.sushiAdapter },
      flashModules: { "balancer-v2": PLAN.balancerModule },
      deployedAtBlock: 0,
    },
    verified: true,
    dexes: [
      {
        key: "uniswap-v2",
        type: "UNISWAP_V2",
        factory: PLAN.uniFactory,
        router: PLAN.uniRouter,
        feeBps: 30,
        initCodeHash: hash,
        adapterId: 1,
        source: SOURCE,
      },
      {
        key: "sushiswap-v2",
        type: "UNISWAP_V2",
        factory: PLAN.sushiFactory,
        router: PLAN.sushiRouter,
        feeBps: 30,
        initCodeHash: hash,
        adapterId: 2,
        source: SOURCE,
      },
    ],
    flashLoanProviders: [{ key: "balancer-v2", contract: PLAN.balancerVault, source: SOURCE }],
    tokens: [
      { symbol: "WETH", address: PLAN.weth, decimals: 18, allowlisted: true, source: SOURCE },
      { symbol: "USDC", address: PLAN.usdc, decimals: 6, allowlisted: true, source: SOURCE },
    ],
  };
}

/** Pool seeding: both DEXes at 3,000 USDC/WETH with 1,000 WETH of depth (≈ $6M per pool). */
export const SEED = {
  poolWeth: parseUnits("1000", 18),
  poolUsdc: parseUnits("3000000", 6),
  vaultWeth: parseUnits("10000", 18),
  vaultUsdc: parseUnits("30000000", 6),
  whaleWeth: parseUnits("5000", 18),
  whaleUsdc: parseUnits("15000000", 6),
};

export function clients(rpcUrl: string) {
  const chain = fixtureChain(rpcUrl);
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 100 }) as PublicClient;
  const wallet = createWalletClient({ chain, transport: http(rpcUrl) });
  return { chain, publicClient, wallet };
}

/** Deploys the fixture (idempotent: a chain that already has the factory is left as it is). */
export async function deployFixture(rpcUrl: string, log: (m: string) => void = () => {}): Promise<typeof PLAN> {
  const { publicClient, wallet, chain } = clients(rpcUrl);
  const chainId = await publicClient.getChainId();
  if (chainId !== FIXTURE_CHAIN_ID) throw new Error(`expected chain ${FIXTURE_CHAIN_ID}, got ${chainId}`);
  if ((await publicClient.getCode({ address: PLAN.executorFactory }))?.length) {
    log("fixture already deployed");
    return PLAN;
  }
  if ((await publicClient.getTransactionCount({ address: DEPLOYER })) !== 0) {
    throw new Error("deployer #9 has already sent transactions: start from a fresh anvil (addresses are nonce-based)");
  }
  const wait = async (hash: Hex) => {
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`fixture tx ${hash} reverted`);
    return r;
  };
  const deploy = async (name: string, args: readonly unknown[], expected: Address) => {
    const a = artifact(name);
    const r = await wait(
      await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, account: DEPLOYER, chain }),
    );
    if (r.contractAddress?.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`${name} deployed at ${r.contractAddress}, plan says ${expected}`);
    }
    log(`${name} ${expected}`);
    return expected;
  };
  const write = async (name: string, address: Address, functionName: string, args: readonly unknown[]) =>
    wait(
      await wallet.writeContract({ abi: artifact(name).abi, address, functionName, args, account: DEPLOYER, chain }),
    );

  await deploy("MockERC20", ["Wrapped Ether", "WETH", 18], PLAN.weth);
  await deploy("MockERC20", ["USD Coin", "USDC", 6], PLAN.usdc);
  await deploy("MockV2Factory", [], PLAN.uniFactory);
  await deploy("MockV2Factory", [], PLAN.sushiFactory);
  await deploy("MockV2Router", [PLAN.uniFactory], PLAN.uniRouter);
  await deploy("MockV2Router", [PLAN.sushiFactory], PLAN.sushiRouter);
  await deploy("MockBalancerVault", [], PLAN.balancerVault);
  await deploy("Multicall3Lite", [], PLAN.multicall3);

  // Platform contracts through the same code path as `pnpm --filter @arb/contracts deploy:local`.
  const { deployCore } = await import("../../contracts/scripts/deploy/deploy-core.ts");
  const order = [PLAN.uniAdapter, PLAN.sushiAdapter, PLAN.balancerModule, PLAN.implementation, PLAN.executorFactory];
  let i = 0;
  const dep = await deployCore(
    {
      deployContract: async (name, args = []) => ({ address: await deploy(name, args, order[i++]!) }),
      setDefaults: async (factory, cfg) => {
        await write("ExecutorFactory", factory, "setDefaults", [cfg]);
      },
    },
    {
      chainId,
      network: "localdex",
      admin: DEPLOYER,
      guardian: DEPLOYER,
      blockNumber: await publicClient.getBlockNumber(),
      log,
    },
  );
  if (dep.executorFactory !== PLAN.executorFactory)
    throw new Error("deploy-core order changed: regenerate the registry");

  // Liquidity: mint, then seed both pairs through the factories, fund the flash lender and the whale.
  const mint = (token: Address, to: Address, amount: bigint) => write("MockERC20", token, "mint", [to, amount]);
  for (const f of [PLAN.uniFactory, PLAN.sushiFactory]) {
    await mint(PLAN.weth, f, SEED.poolWeth);
    await mint(PLAN.usdc, f, SEED.poolUsdc);
    await write("MockV2Factory", f, "createSeeded", [PLAN.weth, PLAN.usdc, SEED.poolWeth, SEED.poolUsdc]);
  }
  await mint(PLAN.weth, PLAN.balancerVault, SEED.vaultWeth);
  await mint(PLAN.usdc, PLAN.balancerVault, SEED.vaultUsdc);
  await mint(PLAN.weth, WHALE, SEED.whaleWeth);
  await mint(PLAN.usdc, WHALE, SEED.whaleUsdc);
  log("pools seeded");
  return PLAN;
}

/** The pair a fixture factory created for WETH/USDC. */
export async function pairOf(publicClient: PublicClient, factory: Address): Promise<Address> {
  const pair = await publicClient.readContract({
    address: factory,
    abi: artifact("MockV2Factory").abi,
    functionName: "getPair",
    args: [PLAN.weth, PLAN.usdc],
  });
  if (typeof pair !== "string" || !isHex(pair)) throw new Error("no pair");
  return pair;
}
