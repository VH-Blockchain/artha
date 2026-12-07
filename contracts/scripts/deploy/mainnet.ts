/* oxlint-disable no-console, no-await-in-loop -- deployment CLI; transactions are sequential by design */
/**
 * Mainnet / L2 deployment of the platform contracts (Artha) for one registry network.
 *
 *   CHAIN_ID=4663 ADMIN_ADDRESS=0x… [GUARDIAN_ADDRESS=0x…] DEPLOYER_PRIVATE_KEY=0x… \
 *     pnpm --filter @arb/contracts deploy:mainnet            # dry run: plan, gas, balance check
 *   … CONFIRM=yes pnpm --filter @arb/contracts deploy:mainnet # sends the transactions
 *
 * Safety:
 * - The deployer key comes only from the environment of this one command. It is never written to disk.
 * - ADMIN_ADDRESS (ExecutorFactory owner) must differ from the deployer. The deployer owns the factory only to
 *   set its defaults, then starts a two-step transfer: ownership moves when ADMIN_ADDRESS calls acceptOwnership().
 *   Ownership controls the defaults every new user executor copies.
 * - Without CONFIRM=yes nothing is sent. The run aborts if the balance doesn't cover the estimate with 50% headroom.
 * - RECORD=no skips every write (rehearsal against a local anvil started with --chain-id <id>).
 * - Afterwards it re-reads the contracts on-chain, writes contracts/deployments/<key>-<chainId>.json, merges the
 *   addresses into packages/config/networks/<chainId>.json and appends them to the repo's .env.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getNetwork, rpcUrlsFor } from "@arb/config";
import {
  type Abi,
  type Address,
  createPublicClient,
  createWalletClient,
  encodeDeployData,
  parseAbi,
  defineChain,
  formatEther,
  formatGwei,
  getAddress,
  getContractAddress,
  type Hex,
  http,
  isAddress,
  isHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { deployCore, writeDeployment } from "./deploy-core.ts";

const ROOT = join(import.meta.dirname, "../../..");
const ARTIFACTS: Record<string, string> = {
  UniswapV2Adapter: "adapters/UniswapV2Adapter.sol/UniswapV2Adapter.json",
  UniswapV3Adapter: "adapters/UniswapV3Adapter.sol/UniswapV3Adapter.json",
  BalancerFlashLoan: "flashloan/BalancerFlashLoan.sol/BalancerFlashLoan.json",
  AaveV3FlashLoan: "flashloan/AaveV3FlashLoan.sol/AaveV3FlashLoan.json",
  ArbExecutor: "ArbExecutor.sol/ArbExecutor.json",
  ExecutorFactory: "ExecutorFactory.sol/ExecutorFactory.json",
};
function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const rel = ARTIFACTS[name];
  if (!rel) throw new Error(`no artifact for ${name}`);
  const json: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "../../artifacts/src", rel), "utf8"));
  if (typeof json !== "object" || json === null || !("abi" in json) || !("bytecode" in json))
    throw new Error(`${rel}: bad artifact`);
  const { abi, bytecode } = json;
  if (!Array.isArray(abi) || typeof bytecode !== "string" || !isHex(bytecode)) throw new Error(`${rel}: bad artifact`);
  return { abi: abi as Abi, bytecode }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- compiler output
}

// The repo's .env supplies RPC_URLS_<id>; variables set on the command line win (never overridden).
try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {
  /* no .env: everything comes from the command line */
}

const fail = (m: string): never => {
  console.error(`✗ ${m}`);
  process.exit(1);
};
const env = (k: string) => process.env[k]?.trim() || undefined;

const chainId = Number(env("CHAIN_ID") ?? fail("set CHAIN_ID (e.g. 4663 Robinhood Chain, 42161 Arbitrum One)"));
const net = getNetwork(chainId);
if (!net.verified || net.isLocal) fail(`chain ${chainId} is not a verified non-local registry network`);
const rpc = env("DEPLOY_RPC_URL") ?? rpcUrlsFor(chainId)[0] ?? fail(`set RPC_URLS_${chainId} (or DEPLOY_RPC_URL)`);
const rawKey = env("DEPLOYER_PRIVATE_KEY") ?? fail("set DEPLOYER_PRIVATE_KEY in this command's environment");
const key = rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`;
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail("DEPLOYER_PRIVATE_KEY is not a 32-byte hex key");
const account = privateKeyToAccount(key as Hex); // oxlint-disable-line typescript/no-unsafe-type-assertion -- regex-checked above
const adminRaw =
  env("ADMIN_ADDRESS") ?? fail("set ADMIN_ADDRESS (the factory owner: a safe wallet, ideally a multisig)");
if (!isAddress(adminRaw, { strict: false })) fail("ADMIN_ADDRESS is not an address");
const admin = getAddress(adminRaw);
const guardianRaw = env("GUARDIAN_ADDRESS") ?? admin;
if (!isAddress(guardianRaw, { strict: false })) fail("GUARDIAN_ADDRESS is not an address");
const guardian = getAddress(guardianRaw);
if (admin === account.address && env("ALLOW_DEPLOYER_AS_ADMIN") !== "yes") {
  fail(
    "ADMIN_ADDRESS equals the deployer: use a separate safe wallet (or ALLOW_DEPLOYER_AS_ADMIN=yes for a throwaway)",
  );
}
const confirm = env("CONFIRM") === "yes";

const chain = defineChain({
  id: chainId,
  name: net.name,
  nativeCurrency: { name: "Ether", symbol: net.nativeToken.symbol, decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
});
// Public RPCs rate-limit (HTTP 429): retry with backoff.
const transport = () => http(rpc, { timeout: 60_000, retryCount: 8, retryDelay: 2_500 });
const publicClient = createPublicClient({ chain, transport: transport() });
const wallet = createWalletClient({ chain, account, transport: transport() });
const STANDIN: Address = "0x000000000000000000000000000000000000dEaD";

/** Plain JSON-RPC (state-override params aren't in viem's typed request), with retries for public-RPC 429s. */
async function rpcCall(method: string, params: unknown[]): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (res.status === 429 && attempt < 8) {
      await new Promise((r) => setTimeout(r, 2_500));
      continue;
    }
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && "error" in body) fail(`${method}: ${JSON.stringify(body.error)}`);
    return typeof body === "object" && body !== null && "result" in body ? body.result : undefined;
  }
}

/**
 * REUSE_ADAPTER_<DEX_KEY> (e.g. REUSE_ADAPTER_UNISWAP_V2=0x…): resume a partial deployment. The existing adapter is
 * accepted only if its on-chain immutables equal what this run would deploy (factory, init-code hash, fee).
 */
const upperKey = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
async function reusable(name: string, args: readonly unknown[]): Promise<Address | null> {
  if (name !== "UniswapV2Adapter" && name !== "UniswapV3Adapter") return null;
  const dex = net.dexes.find((d) => d.factory.toLowerCase() === String(args[0]).toLowerCase());
  const raw = dex ? env(`REUSE_ADAPTER_${upperKey(dex.key)}`) : undefined;
  if (!dex || !raw) return null;
  if (!isAddress(raw, { strict: false })) fail(`REUSE_ADAPTER_${upperKey(dex.key)} is not an address`);
  const at = getAddress(raw);
  const abi = artifact(name).abi;
  const rd = (functionName: string) =>
    publicClient
      .readContract({ address: at, abi, functionName })
      .catch(() => fail(`${at} is not a ${name} (no ${functionName}())`));
  const ok =
    String(await rd("FACTORY")).toLowerCase() === String(args[0]).toLowerCase() &&
    String(await rd(name === "UniswapV2Adapter" ? "INIT_CODE_HASH" : "POOL_INIT_CODE_HASH")).toLowerCase() ===
      String(args[1]).toLowerCase() &&
    (name === "UniswapV3Adapter" || BigInt(String(await rd("FEE_BPS"))) === BigInt(String(args[2])));
  if (!ok) fail(`${at} does not match the ${dex.key} adapter this run would deploy`);
  return at;
}

// ── plan ──
const remoteChain = await publicClient.getChainId();
if (remoteChain !== chainId) fail(`RPC serves chain ${remoteChain}, expected ${chainId}`);
const [balance, nonce, gasPrice] = await Promise.all([
  publicClient.getBalance({ address: account.address }),
  publicClient.getTransactionCount({ address: account.address }),
  publicClient.getGasPrice(),
]);
const dexes = net.dexes.filter((d) => d.adapterId !== undefined && d.initCodeHash);
const plan = [
  ...dexes.map(
    (d) => `${d.type === "UNISWAP_V3" ? "UniswapV3Adapter" : "UniswapV2Adapter"} for ${d.key} (factory ${d.factory})`,
  ),
  ...net.flashLoanProviders.map(
    (p) => `${p.key === "balancer-v2" ? "BalancerFlashLoan" : "AaveV3FlashLoan"} (${p.contract})`,
  ),
  "ArbExecutor implementation (locked; users get EIP-1167 clones)",
  `ExecutorFactory (temporary owner = deployer, guardian ${guardian})`,
  `ExecutorFactory.setDefaults (adapters, ${net.tokens.length} allowlisted token(s), flash modules)`,
  `ExecutorFactory.transferOwnership → ${admin} (two-step: the owner wallet must call acceptOwnership())`,
];
// Live estimates from the chain itself (eth_estimateGas includes the Arbitrum/Orbit L1 data component, which
// dominates contract creation there). Constructor args use the real registry values; addresses that only need
// to have code use the wrapped native token as a stand-in.
// Arbitrum/Orbit chains: NodeInterface.gasEstimateComponents gives the total gas *including* the L1 data part at
// the current base fee (plain eth_estimateGas from an unfunded sender can mis-scale the L1 part). Other chains,
// and local anvil rehearsals: eth_estimateGas.
const NODE_INTERFACE: Address = "0x00000000000000000000000000000000000000C8";
const NI_ABI = parseAbi([
  "function gasEstimateComponents(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimate, uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
]);
// The factory constructor requires its implementation to have code: a contract that exists on the chain
// (Multicall3 / wrapped native) stands in. A local anvil has neither, so there a state override gives it code.
const CODE_STANDIN: Address = net.multicall3 ?? net.wrappedNative ?? "0x00000000000000000000000000000000c0de5bed";
const standinHasCode = ((await publicClient.getCode({ address: CODE_STANDIN })) ?? "0x").length > 2;
const estimateDeploy = async (name: string, args: readonly unknown[]) => {
  const a = artifact(name);
  const data = encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args });
  if (net.gas.l1DataFee === "arbitrum") {
    try {
      const result: unknown = await publicClient.readContract({
        address: NODE_INTERFACE,
        abi: NI_ABI,
        functionName: "gasEstimateComponents",
        args: [STANDIN, true, data],
        account: STANDIN,
      });
      if (Array.isArray(result) && typeof result[0] === "bigint") return result[0];
    } catch {
      /* not a Nitro node (e.g. local anvil): fall through */
    }
  }
  const params: unknown[] = standinHasCode
    ? [{ from: STANDIN, data }]
    : [{ from: STANDIN, data }, "latest", { [CODE_STANDIN]: { code: "0x00" } }];
  const gas = await rpcCall("eth_estimateGas", params);
  if (typeof gas === "string" && isHex(gas)) return BigInt(gas);
  return fail(`eth_estimateGas for ${name} returned ${String(gas)}`);
};
const withCode = CODE_STANDIN;
const rows: Array<{ step: string; gas: bigint }> = [];
for (const d of dexes) {
  const name = d.type === "UNISWAP_V3" ? "UniswapV3Adapter" : "UniswapV2Adapter";
  const args =
    d.type === "UNISWAP_V3" ? [d.factory, d.initCodeHash] : [d.factory, d.initCodeHash, BigInt(d.feeBps ?? 30)];
  const reuse = await reusable(name, args);
  rows.push({
    step: `${name} ${d.key}${reuse ? ` (reuse ${reuse})` : ""}`,
    gas: reuse ? 0n : await estimateDeploy(name, args),
  });
}
for (const pr of net.flashLoanProviders) {
  const name = pr.key === "balancer-v2" ? "BalancerFlashLoan" : "AaveV3FlashLoan";
  rows.push({ step: name, gas: await estimateDeploy(name, [pr.contract]) });
}
rows.push({ step: "ArbExecutor", gas: await estimateDeploy("ArbExecutor", []) });
rows.push({ step: "ExecutorFactory", gas: await estimateDeploy("ExecutorFactory", [STANDIN, withCode, STANDIN]) });
// Not estimable before the factory exists: conservative allowances (small calldata, but the L1 part varies).
rows.push({ step: "setDefaults (allowance)", gas: 800_000n }, { step: "transferOwnership (allowance)", gas: 400_000n });
const gasUnits = rows.reduce((t, r) => t + r.gas, 0n);
const estimate = gasUnits * gasPrice;
const needed = (estimate * 3n) / 2n;
console.log(`\nArtha deployment · ${net.name} (${chainId}) · ${confirm ? "LIVE" : "DRY RUN"}`);
console.log(`  RPC        ${new URL(rpc).host}`);
console.log(`  deployer   ${account.address} (nonce ${nonce}, balance ${formatEther(balance)} ETH)`);
console.log(`  owner      ${admin}`);
console.log(`  guardian   ${guardian}`);
console.log(
  `  gas price  ${formatGwei(gasPrice)} gwei · estimate ${gasUnits.toLocaleString()} gas ≈ ${formatEther(estimate)} ETH (need ${formatEther(needed)} with 50% headroom)`,
);
console.log("  plan:");
plan.forEach((p, i) => console.log(`   ${i + 1}. ${p}`));
console.log("  live gas estimates:");
for (const r of rows)
  console.log(
    `     ${r.step.padEnd(52)} ${r.gas.toLocaleString().padStart(12)} gas ≈ ${formatEther(r.gas * gasPrice)} ETH`,
  );
if (balance < needed)
  fail(`balance ${formatEther(balance)} ETH < ${formatEther(needed)} ETH needed: top up ${account.address}`);
if (!confirm) {
  console.log("\nDry run only. Re-run with CONFIRM=yes to send these transactions.");
  process.exit(0);
}

// ── deploy ──
const txs: Array<{ step: string; hash: Hex; gasUsed: bigint }> = [];
const waitOk = async (step: string, hash: Hex) => {
  const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (r.status !== "success") fail(`${step} reverted (${hash})`);
  txs.push({ step, hash, gasUsed: r.gasUsed });
  console.log(`  ✓ ${step}  ${hash}  gas ${r.gasUsed.toLocaleString()}`);
  return r;
};
let next = nonce;
const block = await publicClient.getBlockNumber();
const dep = await deployCore(
  {
    deployContract: async (name, args = []) => {
      const reuse = await reusable(name, args);
      if (reuse) {
        console.log(`  ↺ reuse ${name} ${reuse} (immutables verified on-chain)`);
        return { address: reuse };
      }
      const a = artifact(name);
      const expected = getContractAddress({ from: account.address, nonce: BigInt(next) });
      const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, nonce: next++ });
      const r = await waitOk(`deploy ${name}`, hash);
      if (r.contractAddress?.toLowerCase() !== expected.toLowerCase())
        fail(`${name} landed at ${r.contractAddress}, expected ${expected}`);
      return { address: getAddress(expected) };
    },
    setDefaults: async (factory, cfg) => {
      const hash = await wallet.writeContract({
        abi: artifact("ExecutorFactory").abi,
        address: factory,
        functionName: "setDefaults",
        args: [cfg],
        nonce: next++,
      });
      await waitOk("ExecutorFactory.setDefaults", hash);
    },
  },
  // The deployer owns the factory only long enough to set the defaults (setDefaults is owner-only).
  { chainId, network: net.key, admin: account.address, guardian, blockNumber: block, log: () => {} },
);
{
  const hash = await wallet.writeContract({
    abi: artifact("ExecutorFactory").abi,
    address: dep.executorFactory,
    functionName: "transferOwnership",
    args: [admin],
    nonce: next++,
  });
  await waitOk(`ExecutorFactory.transferOwnership → ${admin}`, hash);
}

// ── verify on-chain ──
const fab = artifact("ExecutorFactory").abi;
const read = (functionName: string) =>
  publicClient.readContract({ address: dep.executorFactory, abi: fab, functionName });
const [owner, pending, impl, guard] = await Promise.all([
  read("owner"),
  read("pendingOwner"),
  read("IMPLEMENTATION"),
  read("guardian"),
]);
if (getAddress(String(owner)) !== account.address)
  fail(`factory owner is ${String(owner)}, expected the deployer until acceptance`);
if (getAddress(String(pending)) !== admin) fail(`factory pendingOwner is ${String(pending)}, expected ${admin}`);
if (getAddress(String(impl)) !== dep.implementation) fail("factory implementation mismatch");
if (getAddress(String(guard)) !== guardian) fail("factory guardian mismatch");
console.log("  ✓ verified on-chain: pendingOwner, guardian, implementation, defaults set");

// ── record ── (RECORD=no: rehearsal on a local chain, nothing written)
if (env("RECORD") === "no") {
  console.log(
    "  RECORD=no: rehearsal, nothing written",
    JSON.stringify({ factory: dep.executorFactory, implementation: dep.implementation, adapters: dep.adapters }),
  );
  process.exit(0);
}
// Record the intended owner (ADMIN_ADDRESS), not the deployer that held ownership only to set the defaults.
for (const f of writeDeployment({ ...dep, admin }, { writeRegistry: true })) console.log(`  wrote ${f}`);
const upper = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
const lines = [
  "",
  `# ── Artha deployment · ${net.name} (${chainId}) · ${new Date().toISOString()} · block ${block} ──`,
  `EXECUTOR_FACTORY_${chainId}=${dep.executorFactory}`,
  `ARBEXECUTOR_IMPLEMENTATION_${chainId}=${dep.implementation}`,
  ...Object.entries(dep.adapters).map(([k, a]) => `ADAPTER_${upper(k)}_${chainId}=${a}`),
  ...Object.entries(dep.flashModules).map(([k, a]) => `FLASH_MODULE_${upper(k)}_${chainId}=${a}`),
  `# owner transfer is PENDING until ${admin} calls acceptOwnership() on the factory`,
  `DEPLOY_ADMIN_${chainId}=${admin}`,
  `DEPLOY_GUARDIAN_${chainId}=${guardian}`,
  `DEPLOYER_${chainId}=${account.address}`,
  "",
];
appendFileSync(join(ROOT, ".env"), lines.join("\n"));
console.log(`  appended ${lines.length - 3} addresses to .env`);
const total = txs.reduce((s, t) => s + t.gasUsed, 0n);
console.log(
  `\nDone: ${txs.length} transactions, ${total.toLocaleString()} gas. Explorer: ${net.explorerUrl ?? "n/a"}/address/${dep.executorFactory}`,
);
console.log(`\n⚠ ACTION REQUIRED: from ${admin}, call acceptOwnership() on ExecutorFactory ${dep.executorFactory}.`);
console.log("  Until then the deployer key still owns the factory.");
