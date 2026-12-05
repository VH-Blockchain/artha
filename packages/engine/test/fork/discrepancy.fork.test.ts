/**
 * Controlled-liquidity fork test (Phase 3 DoD). On an anvil mainnet fork:
 *  1. a whale dumps ETH into SushiSwap WETH/USDC, which manufactures a price discrepancy;
 *  2. the engine, reading real pool states at the new block, must detect it. Only the whale's tx
 *     runs on the fork, so every other pool's state equals its state at the fork block: those are
 *     read from the upstream RPC (anvil would lazily pull hundreds of V3 tick slots one by one),
 *     and the swapped pool is re-read from anvil;
 *  3. the engine's best route is executed hop by hop through the deployed routers: the realized output
 *     must equal the engine's exact estimate to the wei (state then reverted with an anvil snapshot);
 *  4. our contracts (from the forge build) are deployed on the fork, the same route is encoded with the
 *     adapters' encodeSwap, simulated by SimulationService (eth_call) and executed through ArbExecutor
 *     with a Balancer flash loan: output and profit must equal the engine's estimate exactly, and the
 *     engine's gas model must bound the real gas.
 *
 *   FORK_RPC_URL=<mainnet RPC> [FORK_BLOCK_NUMBER=n] pnpm --filter @arb/engine test:fork
 *
 * Needs `anvil` on PATH (Foundry). Without FORK_BLOCK_NUMBER it forks head−2, which recent-state
 * public RPCs can serve; a pinned old block needs an archive node.
 */
/* oxlint-disable no-await-in-loop, no-console -- a sequential on-chain scenario */
import { type ChildProcess, spawn } from "node:child_process";
import {
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  maxUint256,
  parseAbi,
  type PublicClient,
  toHex,
} from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getNetwork } from "@arb/config";
import { getFeeQuote } from "@arb/chain";
import {
  allowlistedTokens,
  createAdaptersForNetwork,
  derivePrices,
  type PoolState,
  stableTokens,
} from "@arb/dex-adapters";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Abi, type Hex, isHex } from "viem";
import { arbExecutorAbi, balancerFlashLoanAbi, executorFactoryAbi, FundingMode } from "@arb/contracts-sdk";
import { ArbEngine, engineConfig, type EngineOpportunity, SimulationService } from "../../src";

const url = process.env["FORK_RPC_URL"];
const PORT = 18_545 + (process.pid % 1_000);
const ANVIL = `http://127.0.0.1:${PORT}`;
const WHALE: Address = getAddress("0x00000000000000000000000000000000000a11ce");
const TRADER: Address = getAddress("0x0000000000000000000000000000000000b0b000");

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const V2_ROUTER = parseAbi([
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
]);
const SWAP_ROUTER02 = parseAbi([
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

async function waitForRpc(client: PublicClient): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      await client.getBlockNumber();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("anvil did not start");
}

describe.skipIf(!url)("fork: engine detects a manufactured discrepancy and its estimate is exact", () => {
  const net = getNetwork(1);
  let anvil: ChildProcess;
  // cacheTime 0: anvil mines instantly, and viem would otherwise cache the block number for 4 s.
  const client = createPublicClient({
    cacheTime: 0,
    pollingInterval: 100,
    transport: http(ANVIL, { timeout: 60_000 }),
  }) as PublicClient;
  const test = createTestClient({ mode: "anvil", transport: http(ANVIL, { timeout: 60_000 }) });
  const wallet = createWalletClient({ transport: http(ANVIL, { timeout: 60_000 }) });
  const registry = createAdaptersForNetwork(net, client);
  const tokens = allowlistedTokens(net);
  let pools: Awaited<ReturnType<ReturnType<typeof registry.list>[number]["discoverPools"]>> = [];
  let best: EngineOpportunity;

  const T0 = Date.now();
  const log = (...a: unknown[]) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a); // float-ok: log timing
  let forkBlock = 0n;
  let real: PublicClient;
  const statesAt = async (reg: typeof registry, block: bigint, only = pools): Promise<PoolState[]> => {
    const out: PoolState[] = [];
    for (const a of reg.list(1)) {
      const mine = only.filter((p) => p.dexKey === a.key);
      if (mine.length) out.push(...(await a.fetchState(mine, block)));
    }
    log("fetched", out.length, "states at", block);
    return out;
  };

  /** Gives `who` exactly `amount` of `token` by writing its balance slot (found by probing slots 0..50). */
  const deal = async (token: Address, who: Address, amount: bigint) => {
    for (let slot = 0n; slot < 50n; slot++) {
      const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, slot]));
      const before = await client.getStorageAt({ address: token, slot: key });
      await test.setStorageAt({ address: token, index: key, value: toHex(amount, { size: 32 }) });
      const bal = await client.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] });
      if (bal === amount) return;
      await test.setStorageAt({ address: token, index: key, value: before ?? toHex(0n, { size: 32 }) });
    }
    throw new Error(`could not find the balance slot of ${token}`);
  };

  beforeAll(async () => {
    real = createPublicClient({ transport: http(url, { batch: true, retryCount: 3 }) }) as PublicClient;
    forkBlock = BigInt(process.env["FORK_BLOCK_NUMBER"] ?? ((await real.getBlockNumber()) - 2n).toString());
    anvil = spawn(
      process.env["ANVIL_BIN"] ?? "anvil",
      [
        "--fork-url",
        url!,
        "--fork-block-number",
        forkBlock.toString(),
        "--port",
        String(PORT),
        "--no-rate-limit",
        "--silent",
      ],
      {
        stdio: "ignore",
      },
    );
    await waitForRpc(client);
    log("anvil up");
    const upstream = createAdaptersForNetwork(net, real);
    for (const a of upstream.list(1)) pools.push(...(await a.discoverPools({ tokens })));
    log("discovered", pools.length);
  }, 120_000);

  afterAll(() => {
    anvil?.kill("SIGTERM");
  });

  it("detects the discrepancy after a whale swap on SushiSwap", async () => {
    const block0 = await client.getBlockNumber();
    expect(block0).toBe(forkBlock);
    const before = await statesAt(createAdaptersForNetwork(net, real), forkBlock);
    const sushi = net.dexes.find((d) => d.key === "sushiswap-v2")!;
    const usdc = net.tokens.find((t) => t.symbol === "USDC")!.address;
    const weth = net.wrappedNative!;
    const target = before.find(
      (s) =>
        s.pool.dexKey === "sushiswap-v2" &&
        [s.pool.token0, s.pool.token1].includes(weth) &&
        [s.pool.token0, s.pool.token1].includes(usdc),
    )!;
    expect(target, "SushiSwap WETH/USDC pool").toBeDefined();
    if (target.kind !== "V2") throw new Error("expected V2");
    // Dump 15% of the pool's WETH reserve: Sushi's ETH price falls well below the other pools.
    const wethReserve = target.pool.token0 === weth ? target.reserve0 : target.reserve1;
    const dump = (wethReserve * 15n) / 100n;

    await test.setBalance({ address: WHALE, value: dump + 10n ** 20n });
    await test.impersonateAccount({ address: WHALE });
    const dumpHash = await wallet.writeContract({
      account: WHALE,
      chain: null,
      address: sushi.router!,
      abi: V2_ROUTER,
      functionName: "swapExactETHForTokens",
      args: [0n, [weth, usdc], WHALE, maxUint256],
      value: dump,
    });
    const dumpReceipt = await client.waitForTransactionReceipt({ hash: dumpHash });
    expect(dumpReceipt.status).toBe("success");
    log("whale swap done");
    const block1 = dumpReceipt.blockNumber;
    expect(block1).toBeGreaterThan(block0);

    // Unchanged pools: fork-block state (identical at block1); the swapped pool: re-read on anvil.
    const [swapped] = await statesAt(registry, block1, [target.pool]);
    expect(swapped!.kind === "V2" && swapped!.reserve0 !== target.reserve0).toBe(true);
    // oxlint-disable-next-line no-map-spread -- copies: `before` must stay as read
    const states = before.map((s) =>
      s.pool.address === target.pool.address ? swapped! : { ...s, blockNumber: block1 },
    );
    const prices = derivePrices(states, stableTokens(net));
    const fee = await getFeeQuote(client);
    const engine = new ArbEngine({
      chainId: 1,
      adapters: registry,
      config: engineConfig(),
      baseTokens: [weth, ...stableTokens(net)],
      allowedTokens: new Set(tokens.map((t) => t.toLowerCase())),
      wrappedNative: weth,
      tokens: new Map(
        net.tokens.map((t) => [
          t.address.toLowerCase(),
          { decimals: t.decimals, risk: { allowlisted: true, blacklistable: false, upgradeableProxy: false } },
        ]),
      ),
    });
    const { opportunities, stats } = engine.evaluate({
      blockNumber: block1,
      states,
      prices,
      gas: { baseFeePerGas: fee.baseFeePerGas, priorityFeePerGas: fee.maxPriorityFeePerGas, l1DataFeeWei: 0n },
      flashProviders: [],
      now: new Date(),
    });
    console.log("engine stats", stats);
    expect(opportunities.length).toBeGreaterThan(0);
    best = opportunities[0]!;
    console.log(
      "best route",
      best.kind,
      best.sim.hops.map((h) => `${h.pool.dexKey}:${h.pool.address}`),
      "amountIn",
      best.breakdown.initialCapital,
      "netProfit",
      best.breakdown.netProfit,
      "netProfitUsd(1e18)",
      best.netProfitUsd,
    );
    expect(best.sim.hops.some((h) => h.pool.address === target.pool.address)).toBe(true);
    expect(best.breakdown.netProfit).toBeGreaterThan(0n);
  }, 180_000);

  it("realizes exactly the estimated output when executed hop by hop through the routers", async () => {
    expect(best).toBeDefined();
    const snapshot = await test.snapshot();
    const start = best.startToken;
    await test.setBalance({ address: TRADER, value: 10n ** 20n });
    await test.impersonateAccount({ address: TRADER });
    await deal(start, TRADER, best.breakdown.initialCapital);

    let amount = best.breakdown.initialCapital;
    for (const [i, h] of best.sim.hops.entries()) {
      const dex = net.dexes.find((d) => d.key === h.pool.dexKey)!;
      const router = dex.router!;
      await wallet.writeContract({
        account: TRADER,
        chain: null,
        address: h.tokenIn,
        abi: ERC20,
        functionName: "approve",
        args: [router, maxUint256],
      });
      const balBefore = await client.readContract({
        address: h.tokenOut,
        abi: ERC20,
        functionName: "balanceOf",
        args: [TRADER],
      });
      const hash =
        h.pool.type === "UNISWAP_V2"
          ? await wallet.writeContract({
              account: TRADER,
              chain: null,
              address: router,
              abi: V2_ROUTER,
              functionName: "swapExactTokensForTokens",
              args: [amount, 0n, [h.tokenIn, h.tokenOut], TRADER, maxUint256],
            })
          : await wallet.writeContract({
              account: TRADER,
              chain: null,
              address: router,
              abi: SWAP_ROUTER02,
              functionName: "exactInputSingle",
              args: [
                {
                  tokenIn: h.tokenIn,
                  tokenOut: h.tokenOut,
                  fee: h.pool.feePips!,
                  recipient: TRADER,
                  amountIn: amount,
                  amountOutMinimum: 0n,
                  sqrtPriceLimitX96: 0n,
                },
              ],
            });
      const receipt = await client.waitForTransactionReceipt({ hash });
      expect(receipt.status).toBe("success");
      const balAfter = await client.readContract({
        address: h.tokenOut,
        abi: ERC20,
        functionName: "balanceOf",
        args: [TRADER],
      });
      const got = balAfter - balBefore;
      expect(got, `hop ${i} (${h.pool.dexKey}) output`).toBe(h.amountOut);
      // Router gas minus the 21k intrinsic cost vs the engine's per-hop estimate: within 0.5×–2×
      // (provisional numbers until the executor is measured in P4.12).
      const swapGas = receipt.gasUsed - 21_000n;
      console.log(`hop ${i} ${h.pool.dexKey}: router gas ${swapGas}, engine estimate ${h.gas}`);
      expect(swapGas * 2n >= h.gas && swapGas <= h.gas * 2n).toBe(true);
      amount = got;
    }
    expect(amount).toBe(best.breakdown.finalOutput);
    expect(amount - best.breakdown.initialCapital).toBe(best.breakdown.grossProfit);
    await test.revert({ id: snapshot });
  }, 180_000);

  it("ArbExecutor (Balancer flash loan, no capital) realizes exactly the engine's estimate", async () => {
    expect(best).toBeDefined();
    const out = join(import.meta.dirname, "../../../../contracts/out");
    const artifact = (name: string): { abi: Abi; bytecode: Hex } => {
      const j: unknown = JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), "utf8"));
      const code = isObj(j) && isObj(j["bytecode"]) ? j["bytecode"]["object"] : undefined;
      const abi = isObj(j) ? j["abi"] : undefined;
      if (!isHex(code) || !Array.isArray(abi)) throw new Error(`contracts/out/${name}: run forge build`);
      return { abi: abi as Abi, bytecode: code }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- forge ABI JSON
    };
    const deploy = async (name: string, args: readonly unknown[] = []): Promise<Address> => {
      const a = artifact(name);
      const hash = await wallet.deployContract({
        abi: a.abi,
        bytecode: a.bytecode,
        args,
        account: TRADER,
        chain: null,
      });
      const r = await client.waitForTransactionReceipt({ hash });
      expect(r.status).toBe("success");
      return r.contractAddress!;
    };
    const send = async (address: Address, abi: Abi, functionName: string, args: readonly unknown[]) => {
      const hash = await wallet.writeContract({ account: TRADER, chain: null, address, abi, functionName, args });
      const r = await client.waitForTransactionReceipt({ hash });
      expect(r.status, functionName).toBe("success");
      return r;
    };

    await test.setBalance({ address: TRADER, value: 10n ** 20n });
    await test.impersonateAccount({ address: TRADER });
    const ids: number[] = [];
    const adapters: Address[] = [];
    for (const d of net.dexes) {
      const addr =
        d.type === "UNISWAP_V2"
          ? await deploy("UniswapV2Adapter", [d.factory, d.initCodeHash, BigInt(d.feeBps!)])
          : await deploy("UniswapV3Adapter", [d.factory, d.initCodeHash]);
      ids.push(d.adapterId!);
      adapters.push(addr);
    }
    const vault = net.flashLoanProviders.find((p) => p.key === "balancer-v2")!.contract;
    const balancer = await deploy("BalancerFlashLoan", [vault]);
    const impl = await deploy("ArbExecutor");
    const factory = await deploy("ExecutorFactory", [TRADER, impl, TRADER]);
    await send(factory, executorFactoryAbi, "setDefaults", [
      {
        adapterIds: ids,
        adapters,
        tokens,
        balancerModule: balancer,
        aaveModule: "0x0000000000000000000000000000000000000000",
      },
    ]);
    await send(factory, executorFactoryAbi, "createExecutor", []);
    const [executor] = await client.readContract({
      address: factory,
      abi: executorFactoryAbi,
      functionName: "executorsOf",
      args: [TRADER],
    });

    // The engine's route, encoded exactly as the platform will send it.
    const hops = best.sim.hops.map((h, i) => {
      const enc = registry.forPool(h.pool).encodeSwap({
        pool: h.pool,
        tokenIn: h.tokenIn,
        tokenOut: h.tokenOut,
        amountIn: h.amountIn,
        minAmountOut: best.breakdown.minOutPerHop[i]!,
      });
      return {
        adapterId: enc.adapterId,
        tokenIn: h.tokenIn,
        tokenOut: h.tokenOut,
        minAmountOut: best.breakdown.minOutPerHop[i]!,
        data: enc.data,
      };
    });
    const fee = await client.readContract({
      address: balancer,
      abi: balancerFlashLoanAbi,
      functionName: "flashFee",
      args: [best.startToken, best.breakdown.initialCapital],
    });
    const expectedProfit = best.breakdown.grossProfit - fee;
    const block = await client.getBlock();
    const request = {
      executor: executor!,
      from: TRADER,
      startToken: best.startToken,
      hops,
      amountIn: best.breakdown.initialCapital,
      minProfit: expectedProfit,
      deadline: block.timestamp + 600n,
      mode: "FLASH_BALANCER" as const,
    };

    const sim = await new SimulationService(client).simulate(request);
    console.log("SimulationService", sim);
    expect(sim).toMatchObject({
      ok: true,
      resultKind: "SIMULATED",
      amountOut: best.breakdown.finalOutput,
      profit: expectedProfit,
    });

    const before = await client.readContract({
      address: best.startToken,
      abi: ERC20,
      functionName: "balanceOf",
      args: [executor!],
    });
    const receipt = await send(executor!, arbExecutorAbi, "executeArb", [
      { startToken: best.startToken, hops },
      request.amountIn,
      request.minProfit,
      request.deadline,
      FundingMode.FLASH_BALANCER,
    ]);
    const after = await client.readContract({
      address: best.startToken,
      abi: ERC20,
      functionName: "balanceOf",
      args: [executor!],
    });
    expect(after - before).toBe(expectedProfit);

    // Engine gas model (user-funded estimate + Balancer overhead) must bound the real transaction.
    const modelled = best.userFunded.gasUnits + 100_000n;
    console.log(`executeArb gasUsed ${receipt.gasUsed}, engine model ${modelled}`);
    expect(receipt.gasUsed).toBeLessThanOrEqual(modelled);
    expect(receipt.gasUsed * 2n).toBeGreaterThan(modelled);
  }, 240_000);
});
