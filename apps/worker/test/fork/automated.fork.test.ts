/**
 * Phase 5 DoD: an AUTOMATED strategy executes on a local mainnet fork, respecting every limit, and its REALIZED
 * PnL is recorded from the receipt.
 *
 *   FORK_RPC_URL=<mainnet RPC> DATABASE_URL=… REDIS_URL=… pnpm --filter @arb/worker test:fork
 *
 * Needs `anvil` (Foundry) and `contracts/out` (forge build). Scenario:
 *  1. deploy our contracts from the forge build; the user creates an executor and authorizes the operator
 *     with on-chain limits (ADR-010);
 *  2. a whale dumps WETH into SushiSwap; the engine (V2 pools: anvil fetches V3 ticks lazily and slowly) finds
 *     the arb and persists it like the engine worker does;
 *  3. limit checks, each refused BEFORE anything is signed: strategy max trade, max gas price, daily gas budget,
 *     global kill switch, and the executor's own on-chain operator limit (eth_call reverts LimitExceeded);
 *  4. the real job: re-simulated at the latest block, signed by the operator, Balancer flash loan, confirmed;
 *     the tracker records REALIZED PnL from the ArbExecuted event and the receipt's actual gas.
 */
/* oxlint-disable no-await-in-loop, no-console -- a sequential on-chain scenario */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Redis } from "ioredis";
import {
  type Abi,
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  getAddress,
  type Hex,
  http,
  isHex,
  maxUint256,
  parseAbi,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getNetwork } from "@arb/config";
import { getFeeQuote } from "@arb/chain";
import { arbExecutorAbi, executorFactoryAbi } from "@arb/contracts-sdk";
import {
  actualSpendSince,
  attachTransaction,
  createDb,
  createStrategy,
  createTradeExecution,
  type Db,
  findOrCreateUserByWallet,
  syncRegistry,
  tokenSafetyIndex,
  upsertActiveOpportunity,
  upsertPools,
} from "@arb/db";
import {
  allowlistedTokens,
  createAdaptersForNetwork,
  derivePrices,
  type PoolMeta,
  type PoolState,
  stableTokens,
} from "@arb/dex-adapters";
import { ArbEngine, engineConfig } from "@arb/engine";
import {
  chainResolverFromEnv,
  GLOBAL_KILL_SWITCH_KEY,
  NonceManager,
  RiskManagementService,
  runExecution,
  setKillSwitch,
  simulateOpportunity,
  trackChain,
} from "@arb/execution";
import { toNewOpportunity } from "../../src/jobs/engine-run";

const FORK = process.env["FORK_RPC_URL"];
const DB_URL = process.env["DATABASE_URL"];
const REDIS_URL = process.env["REDIS_URL"];
const PORT = 19_545 + (process.pid % 500);
const ANVIL = `http://127.0.0.1:${PORT}`;
const schema = `fork_${process.pid}_${Date.now().toString(36)}`;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const V2_ROUTER = parseAbi([
  "function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])",
]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const j: unknown = JSON.parse(
    readFileSync(join(import.meta.dirname, "../../../../contracts/out", `${name}.sol`, `${name}.json`), "utf8"),
  );
  const code = isObj(j) && isObj(j["bytecode"]) ? j["bytecode"]["object"] : undefined;
  const abi = isObj(j) ? j["abi"] : undefined;
  if (!isHex(code) || !Array.isArray(abi)) throw new Error(`contracts/out/${name}: run forge build`);
  return { abi: abi as Abi, bytecode: code }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- forge ABI JSON
}

describe.skipIf(!FORK || !DB_URL || !REDIS_URL)("fork: automated strategy end to end (limits + realized PnL)", () => {
  const net = getNetwork(1);
  const weth = net.wrappedNative!;
  let anvil: ChildProcess;
  let db: Db;
  let redis: Redis;
  const client = createPublicClient({
    cacheTime: 0,
    pollingInterval: 100,
    transport: http(ANVIL, { timeout: 60_000 }),
  }) as PublicClient;
  const test = createTestClient({ mode: "anvil", transport: http(ANVIL, { timeout: 60_000 }) });
  const wallet = createWalletClient({ transport: http(ANVIL, { timeout: 60_000 }) });
  const DEPLOYER = getAddress("0x00000000000000000000000000000000000de901");
  const USER = getAddress("0x00000000000000000000000000000000000057e0"); // the executor's owner (impersonated)
  const operator = privateKeyToAccount(generatePrivateKey());
  let executor: Address;
  let opportunityId = "";
  let amountIn = 0n;
  let expectedOut = 0n;
  /** Re-creates the price gap (another whale dump on SushiSwap WETH/USDC), for the manual case. */
  let redump: (() => Promise<void>) | null = null;

  const send = async (
    from: Address,
    address: Address,
    abi: Abi,
    functionName: string,
    args: readonly unknown[],
    value?: bigint,
  ) => {
    const hash = await wallet.writeContract({
      account: from,
      chain: null,
      address,
      abi,
      functionName,
      args,
      ...(value ? { value } : {}),
    });
    const r = await client.waitForTransactionReceipt({ hash });
    expect(r.status, functionName).toBe("success");
    return r;
  };
  const deploy = async (name: string, args: readonly unknown[] = []): Promise<Address> => {
    const a = artifact(name);
    const hash = await wallet.deployContract({
      abi: a.abi,
      bytecode: a.bytecode,
      args,
      account: DEPLOYER,
      chain: null,
    });
    return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  const setOperatorLimits = (maxTradeSize: bigint, dailyCap: bigint) =>
    send(USER, executor, arbExecutorAbi, "setOperator", [
      operator.address,
      { expiry: 2n ** 40n, tokens: net.tokens.map((t) => ({ token: t.address, maxTradeSize, dailyCap })) },
    ]);

  beforeAll(async () => {
    // Infra: throwaway schema, Redis DB 12, anvil fork at head−2.
    const u = new URL(DB_URL!);
    u.searchParams.set("schema", schema);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: join(import.meta.dirname, "../../../../packages/db"),
      env: { ...process.env, DATABASE_URL: u.toString() },
      stdio: "pipe",
    });
    db = createDb(DB_URL!, { schema, max: 4 });
    const r = new URL(REDIS_URL!);
    r.pathname = "/12";
    redis = new Redis(r.toString());
    await redis.flushdb();
    const upstream = createPublicClient({ transport: http(FORK, { batch: true, retryCount: 3 }) }) as PublicClient;
    const forkBlock = (await upstream.getBlockNumber()) - 2n;
    anvil = spawn(
      process.env["ANVIL_BIN"] ?? "anvil",
      [
        "--fork-url",
        FORK!,
        "--fork-block-number",
        forkBlock.toString(),
        "--port",
        String(PORT),
        "--no-rate-limit",
        "--silent",
      ],
      { stdio: "ignore" },
    );
    for (let i = 0; i < 100; i++) {
      try {
        await client.getBlockNumber();
        break;
      } catch {
        await new Promise((res) => setTimeout(res, 200));
      }
    }

    // Contracts (registry-driven, like scripts/deploy) + the user's executor with the operator authorized.
    for (const a of [DEPLOYER, USER, operator.address]) await test.setBalance({ address: a, value: 10n ** 20n });
    await test.impersonateAccount({ address: DEPLOYER });
    await test.impersonateAccount({ address: USER });
    const ids: number[] = [];
    const adapters: Address[] = [];
    for (const d of net.dexes) {
      adapters.push(
        d.type === "UNISWAP_V2"
          ? await deploy("UniswapV2Adapter", [d.factory, d.initCodeHash, BigInt(d.feeBps!)])
          : await deploy("UniswapV3Adapter", [d.factory, d.initCodeHash]),
      );
      ids.push(d.adapterId!);
    }
    const balancer = await deploy("BalancerFlashLoan", [
      net.flashLoanProviders.find((p) => p.key === "balancer-v2")!.contract,
    ]);
    const factory = await deploy("ExecutorFactory", [DEPLOYER, await deploy("ArbExecutor"), DEPLOYER]);
    await send(DEPLOYER, factory, executorFactoryAbi, "setDefaults", [
      {
        adapterIds: ids,
        adapters,
        tokens: allowlistedTokens(net),
        balancerModule: balancer,
        aaveModule: "0x0000000000000000000000000000000000000000",
      },
    ]);
    await send(USER, factory, executorFactoryAbi, "createExecutor", []);
    const mine = await client.readContract({
      address: factory,
      abi: executorFactoryAbi,
      functionName: "executorsOf",
      args: [USER],
    });
    if (!mine[0]) throw new Error("executor not created");
    executor = mine[0];

    // DB registry + V2 pools (validated), states from upstream at the fork block.
    await syncRegistry(db, [
      {
        chainId: 1,
        key: "ethereum",
        name: net.name,
        nativeSymbol: "ETH",
        isActive: true,
        config: {},
        dexes: net.dexes.map((d) => ({
          key: d.key,
          type: d.type,
          factory: d.factory,
          ...(d.router ? { router: d.router } : {}),
        })),
        tokens: net.tokens.map((t) => ({
          symbol: t.symbol,
          address: t.address,
          decimals: t.decimals,
          allowlisted: true,
        })),
      },
    ]);
    const up = createAdaptersForNetwork(net, upstream);
    const pools: PoolMeta[] = [];
    for (const a of up.list(1).filter((x) => x.type === "UNISWAP_V2"))
      pools.push(...(await a.discoverPools({ tokens: allowlistedTokens(net) })));
    const before: PoolState[] = [];
    for (const a of up.list(1).filter((x) => x.type === "UNISWAP_V2"))
      before.push(
        ...(await a.fetchState(
          pools.filter((p) => p.dexKey === a.key),
          forkBlock,
        )),
      );
    await upsertPools(
      db,
      1,
      pools.map((p) => ({
        dexKey: p.dexKey,
        address: p.address,
        token0: { address: p.token0, decimals: p.decimals0 },
        token1: { address: p.token1, decimals: p.decimals1 },
        feeBps: p.feeBps,
        poolType: "CONSTANT_PRODUCT" as const,
        isValidated: true,
      })),
    );

    // Whale dump: 15% of SushiSwap WETH/USDC's WETH reserve.
    const usdc = net.tokens.find((t) => t.symbol === "USDC")!.address;
    const sushi = before.find(
      (s) =>
        s.pool.dexKey === "sushiswap-v2" &&
        [s.pool.token0, s.pool.token1].includes(weth) &&
        [s.pool.token0, s.pool.token1].includes(usdc),
    )!;
    if (sushi.kind !== "V2") throw new Error("expected V2");
    const dump = ((sushi.pool.token0 === weth ? sushi.reserve0 : sushi.reserve1) * 15n) / 100n;
    const whale = getAddress("0x00000000000000000000000000000000000a11ce");
    await test.setBalance({ address: whale, value: dump + 10n ** 20n });
    await test.impersonateAccount({ address: whale });
    const dumpRcpt = await send(
      whale,
      net.dexes.find((d) => d.key === "sushiswap-v2")!.router!,
      V2_ROUTER,
      "swapExactETHForTokens",
      [0n, [weth, usdc], whale, maxUint256],
      dump,
    );
    const block1 = dumpRcpt.blockNumber;
    redump = async () => {
      await test.setBalance({ address: whale, value: dump + 10n ** 20n });
      await send(
        whale,
        net.dexes.find((d) => d.key === "sushiswap-v2")!.router!,
        V2_ROUTER,
        "swapExactETHForTokens",
        [0n, [weth, usdc], whale, maxUint256],
        dump,
      );
    };
    const anvilAdapters = createAdaptersForNetwork(net, client);
    const [swapped] = await anvilAdapters.get(1, "sushiswap-v2").fetchState([sushi.pool], block1);
    // oxlint-disable-next-line no-map-spread -- copies: `before` stays as read
    const states = before.map((s) =>
      s.pool.address === sushi.pool.address ? swapped! : { ...s, blockNumber: block1 },
    );

    // Engine → opportunity persisted exactly as the engine worker does it.
    const tokens = await tokenSafetyIndex(db, 1);
    const engine = new ArbEngine({
      chainId: 1,
      adapters: anvilAdapters,
      config: engineConfig({ minLiquidityUsd: 0n }),
      baseTokens: [weth, ...stableTokens(net)],
      allowedTokens: new Set(allowlistedTokens(net).map((t) => t.toLowerCase())),
      wrappedNative: weth,
      tokens: new Map(
        [...tokens].map(([a, t]) => [
          a,
          { decimals: t.decimals, risk: { allowlisted: true, blacklistable: false, upgradeableProxy: false } },
        ]),
      ),
    });
    const fee = await getFeeQuote(client);
    const { opportunities } = engine.evaluate({
      blockNumber: block1,
      states,
      prices: derivePrices(states, stableTokens(net)),
      gas: { baseFeePerGas: fee.baseFeePerGas, priorityFeePerGas: fee.maxPriorityFeePerGas, l1DataFeeWei: 0n },
      flashProviders: [{ key: "balancer-v2", feeWad: 0n, overheadGas: 100_000n }],
      now: new Date(),
    });
    expect(opportunities.length).toBeGreaterThan(0);
    const best = opportunities[0]!;
    amountIn = best.breakdown.initialCapital;
    expectedOut = best.breakdown.finalOutput;
    const dbPools = await db.pool.findMany({ include: { dex: true, token0: true, token1: true } });
    const refs = new Map(
      dbPools.map((p) => [
        p.address,
        {
          id: p.id,
          dexId: p.dexId,
          token0Id: p.token0Id,
          token1Id: p.token1Id,
          meta: pools.find((m) => m.address.toLowerCase() === p.address)!,
        },
      ]),
    );
    const toks = new Map(
      [...tokens].map(([a, t]) => [a, { id: t.id, decimals: t.decimals, allowlisted: true, riskFlags: {} }]),
    );
    const row = toNewOpportunity(
      best,
      refs,
      toks,
      { chainId: 1, config: engineConfig(), blockTimeMs: 12_000 },
      new Date(),
    );
    expect(row).not.toBeNull();
    opportunityId = (await upsertActiveOpportunity(db, { ...row!, expiresAt: new Date(Date.now() + 3_600_000) })).id;
    console.log(
      `opportunity ${best.kind} ${best.sim.hops.map((h) => h.pool.dexKey).join(" → ")}, amountIn ${amountIn}, estimated net ${best.breakdown.netProfit}`,
    );
  }, 300_000);

  afterAll(async () => {
    anvil?.kill("SIGTERM");
    if (db) {
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.$disconnect();
    }
    if (redis) {
      await redis.flushdb();
      await redis.quit();
    }
  });

  it("refuses every limit violation before signing, then executes, confirms and records REALIZED PnL", async () => {
    const user = await findOrCreateUserByWallet(db, USER);
    const limits = {
      minNetProfitUsd: "1",
      maxTradeSize: maxUint256,
      maxGasPriceWei: 10n ** 12n,
      maxGasSpendDaily: 10n ** 18n,
      maxSlippageBps: 50,
      dailySpendLimitUsd: "100000",
      allowedTokens: allowlistedTokens(net),
      allowedDexes: [],
      allowedNetworks: [1],
      useFlashLoan: true,
    };
    const strategy = async (over: Partial<typeof limits>) => {
      const s = await createStrategy(db, {
        userId: user.id,
        name: "fork",
        mode: "AUTOMATED",
        executorAddress: executor,
        config: { ...limits, ...over },
      });
      await db.tradingStrategy.update({ where: { id: s.id }, data: { status: "ACTIVE" } });
      return s.id;
    };
    const deps = {
      db,
      redis,
      chains: chainResolverFromEnv({ RPC_URLS_1: ANVIL }),
      signer: { address: operator.address, signTransaction: operator.signTransaction.bind(operator) },
      nonces: new NonceManager(redis),
      risk: new RiskManagementService(redis, (q) => actualSpendSince(db, q)),
    };
    const job = (strategyId: string) => ({
      opportunityId,
      strategyId,
      userId: user.id,
      fundingMode: "FLASH_BALANCER" as const,
      maxSlippageBps: 50,
    });
    const opNonce = () => client.getTransactionCount({ address: operator.address });
    const nonce0 = await opNonce();

    // On-chain operator limit (executor): far below the trade size → the operator's eth_call reverts.
    await setOperatorLimits(1n, 1n);
    const onchain = await runExecution(deps, job(await strategy({})));
    expect(onchain).toMatchObject({ status: "refused", code: "SIMULATION_FAILED" });
    if (onchain.status === "refused") expect(onchain.reason).toContain("LimitExceeded");
    await setOperatorLimits(maxUint256 >> 129n, maxUint256 >> 129n); // generous (uint128 range)

    // Strategy limits (off-chain risk service).
    expect(await runExecution(deps, job(await strategy({ maxTradeSize: amountIn - 1n })))).toMatchObject({
      code: "RISK_ABOVE_MAX_TRADE",
    });
    expect(await runExecution(deps, job(await strategy({ maxGasPriceWei: 1n })))).toMatchObject({
      code: "RISK_GAS_PRICE_ABOVE_MAX",
    });
    expect(await runExecution(deps, job(await strategy({ maxGasSpendDaily: 10n ** 9n })))).toMatchObject({
      code: "RISK_DAILY_GAS_BUDGET",
    });
    await setKillSwitch(redis, GLOBAL_KILL_SWITCH_KEY, true, "fork drill", "admin");
    expect(await runExecution(deps, job(await strategy({})))).toMatchObject({ code: "RISK_KILL_SWITCH" });
    await setKillSwitch(redis, GLOBAL_KILL_SWITCH_KEY, false, "drill over", "admin");
    expect(await opNonce()).toBe(nonce0); // nothing was signed or broadcast

    // The real automated execution. Profit accrues to the executor in the start token.
    const opp = await db.arbitrageOpportunity.findUniqueOrThrow({
      where: { id: opportunityId },
      include: { startToken: true },
    });
    const startToken = getAddress(opp.startToken.address);
    const before = await client.readContract({
      address: startToken,
      abi: ERC20,
      functionName: "balanceOf",
      args: [executor],
    });
    const res = await runExecution(deps, job(await strategy({})));
    expect(res.status, JSON.stringify(res)).toBe("submitted");
    if (res.status !== "submitted") return;
    expect(await opNonce()).toBe(nonce0 + 1);

    await test.mine({ blocks: 1 }); // chain 1 needs 2 confirmations
    const run = await trackChain({ db, redis, risk: deps.risk }, deps.chains(1)!);
    expect(run).toMatchObject({ confirmed: 1 });

    const exec = await db.tradeExecution.findUniqueOrThrow({
      where: { id: res.executionId },
      include: { profit: true, transactions: true },
    });
    expect(exec.status).toBe("CONFIRMED");
    const tx = exec.transactions[0]!;
    expect(tx.status).toBe("CONFIRMED");
    const profit = exec.profit!;
    expect(profit.resultKind).toBe("REALIZED");
    const out = BigInt(profit.amountOut.toFixed()); // float-ok: exact decimal string
    const gas = BigInt(profit.gasCostNative.toFixed()); // float-ok: exact decimal string
    const netProfit = BigInt(profit.netProfit.toFixed()); // float-ok: exact decimal string
    const gross = out - BigInt(profit.amountIn.toFixed()); // float-ok: exact decimal string
    console.log(
      `realized: out ${out}, gross ${gross}, gas ${gas}, net ${netProfit}, net USD ${profit.netProfitUsd?.toFixed()}`,
    ); // float-ok: log
    // The executed output equals the engine's exact estimate (state unchanged since the engine ran).
    expect(out).toBe(expectedOut);
    expect(BigInt(exec.simulatedOut!.toFixed())).toBe(expectedOut); // float-ok: exact decimal string
    expect(gas).toBe(BigInt(tx.gasUsed!.toFixed()) * BigInt(tx.effectiveGasPrice!.toFixed())); // float-ok: exact decimal strings
    expect(netProfit).toBeGreaterThan(0n);
    expect(profit.netProfitUsd).not.toBeNull();
    const after = await client.readContract({
      address: startToken,
      abi: ERC20,
      functionName: "balanceOf",
      args: [executor],
    });
    expect(after - before).toBe(gross); // Balancer fee is 0: profit = output − principal
  }, 300_000);

  it("manual (P6 DoD): the wallet signs the simulated txRequest verbatim; the tracker confirms and records REALIZED", async () => {
    // The exact service calls behind the Trading Terminal: POST /opportunities/:id/simulate (with the user's
    // executor) → POST /arbitrage/execute (MANUAL: a PENDING_SIGNATURE trade) → the wallet sends txRequest →
    // PATCH /trades/:id {txHash} → the tracker settles it.
    if (!redump) throw new Error("setup did not run");
    await redump();
    const user = await findOrCreateUserByWallet(db, USER);
    const chains = chainResolverFromEnv({ RPC_URLS_1: ANVIL });
    const out = await simulateOpportunity(
      { db, redis, chains },
      {
        opportunityId,
        userAddress: USER,
        fundingMode: "FLASH_BALANCER",
        maxSlippageBps: 50,
        executorAddress: executor,
      },
    );
    expect(out.result.resultKind).toBe("SIMULATED");
    expect(out.result.onchain?.ok, JSON.stringify(out.result.onchain)).toBe(true);
    const req = out.result.txRequest!;
    expect(req).toMatchObject({ chainId: 1, from: USER, to: executor });

    const trade = await createTradeExecution(db, {
      userId: user.id,
      opportunityId,
      mode: "MANUAL",
      fundingMode: "FLASH_BALANCER",
      simulatedOut: out.amountOut,
      simulatedProfit: out.netProfit,
    });
    expect(trade.status).toBe("PENDING_SIGNATURE");

    const startToken = getAddress(out.tokens[0]!); // first hop's tokenIn = start token; profit accrues to the executor
    const before = await client.readContract({
      address: startToken,
      abi: ERC20,
      functionName: "balanceOf",
      args: [executor],
    });
    if (!isHex(req.data)) throw new Error("txRequest.data is not hex");
    const hash = await wallet.sendTransaction({
      account: USER, // the user's wallet signs (impersonated on the fork)
      chain: null,
      to: getAddress(req.to),
      data: req.data,
      value: BigInt(req.value),
      gas: BigInt(req.gas),
      maxFeePerGas: BigInt(req.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(req.maxPriorityFeePerGas),
    });
    const sent = await client.getTransaction({ hash });
    const attached = await attachTransaction(db, user.id, trade.id, {
      networkId: 1,
      hash,
      from: sent.from,
      to: sent.to!,
      nonce: BigInt(sent.nonce),
      gasLimit: sent.gas,
      via: "PUBLIC",
    });
    expect(attached?.status).toBe("SUBMITTED");
    const receipt = await client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");

    await test.mine({ blocks: 1 });
    expect(
      await trackChain(
        { db, redis, risk: new RiskManagementService(redis, (q) => actualSpendSince(db, q)) },
        chains(1)!,
      ),
    ).toMatchObject({ confirmed: 1 });
    const exec = await db.tradeExecution.findUniqueOrThrow({ where: { id: trade.id }, include: { profit: true } });
    expect(exec.status).toBe("CONFIRMED");
    expect(exec.profit?.resultKind).toBe("REALIZED");
    const realizedNet = BigInt(exec.profit!.netProfit.toFixed()); // float-ok: exact decimal string
    const gross = BigInt(exec.profit!.amountOut.toFixed()) - BigInt(exec.profit!.amountIn.toFixed()); // float-ok: exact decimal strings
    console.log(`manual realized: gross ${gross}, net ${realizedNet}, net USD ${exec.profit!.netProfitUsd?.toFixed()}`); // float-ok: log
    expect(BigInt(exec.profit!.amountOut.toFixed())).toBe(out.amountOut); // float-ok: exact decimal string — the simulated output is what executed
    expect(realizedNet).toBeGreaterThan(0n);
    const after = await client.readContract({
      address: startToken,
      abi: ERC20,
      functionName: "balanceOf",
      args: [executor],
    });
    expect(after - before).toBe(gross);
  }, 300_000);
});
