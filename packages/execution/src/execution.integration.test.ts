/**
 * 5D integration tests (P5.14–P5.17) on real Postgres (throwaway schema) + Redis (DB 14), with a scripted
 * chain. Skipped without DATABASE_URL and REDIS_URL. The mainnet-fork end-to-end lives in apps/worker/test/fork.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Redis } from "ioredis";
import {
  type Address,
  BaseError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  type Hex,
  keccak256,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getNetwork } from "@arb/config";
import { arbExecutorAbi } from "@arb/contracts-sdk";
import {
  actualSpendSince,
  createDb,
  createStrategy,
  type Db,
  findOrCreateUserByWallet,
  recordSubmission,
  syncRegistry,
  upsertActiveOpportunity,
  upsertPools,
} from "@arb/db";
import {
  AdapterRegistry,
  type IDexAdapter,
  liquidityUsdOf,
  type PoolMeta,
  type PoolState,
  quoteState,
  sortTokens,
  spotPriceOf,
} from "@arb/dex-adapters";
import type { ChainAccess } from "./chains";
import { runExecution, type ExecutionDeps } from "./execute";
import { GLOBAL_KILL_SWITCH_KEY, setKillSwitch } from "./killswitch";
import { NonceManager } from "./nonce";
import { RiskManagementService, type RiskInput } from "./risk";
import type { OperatorSigner } from "./signer";
import { trackChain } from "./tracker";

const DB_URL = process.env["DATABASE_URL"];
const REDIS_URL = process.env["REDIS_URL"];
const schema = `exec_${process.pid}_${Date.now().toString(36)}`;
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
const net = getNetwork(1);
const tok = (sym: string) => getAddress(net.tokens.find((t) => t.symbol === sym)!.address);
const WETH = tok("WETH");
const USDC = tok("USDC");
const USDT = tok("USDT");
const EXECUTOR = getAddress("0x00000000000000000000000000000000000E0E00");
const P = {
  usdcWeth: getAddress("0x0000000000000000000000000000000000000b01"),
  usdtWeth: getAddress("0x0000000000000000000000000000000000000b02"),
  usdcUsdt: getAddress("0x0000000000000000000000000000000000000b03"),
};

function stateOf(meta: PoolMeta, block: bigint): PoolState {
  const r: Record<string, [Address, bigint, bigint]> = {
    [P.usdcWeth]: [USDC, 30_000_000n * E6, 10_000n * E18],
    [P.usdtWeth]: [USDT, 30_000_000n * E6, 10_000n * E18],
    [P.usdcUsdt]: [USDC, 5_100_000n * E6, 5_000_000n * E6], // USDT 2% dear
  };
  const [a, ra, rb] = r[meta.address]!;
  const aIs0 = meta.token0 === a;
  return { kind: "V2", pool: meta, blockNumber: block, reserve0: aIs0 ? ra : rb, reserve1: aIs0 ? rb : ra };
}

/** Scripted chain: knobs for operator authorization, eth_call outcome, broadcast failure and receipts. */
interface ChainScript {
  operator: Address;
  expiry: bigint;
  paused: boolean;
  owner: Address;
  callReverts: Hex | null;
  broadcastError: string | null;
  sent: Hex[];
  receipts: Map<
    string,
    { status: "success" | "reverted"; blockNumber: bigint; logs: Array<{ address: Address; data: Hex; topics: Hex[] }> }
  >;
  known: Set<string>;
  nonce: number;
  head: bigint;
}

function scriptedChain(sc: ChainScript): ChainAccess {
  const adapter: IDexAdapter = {
    key: "uniswap-v2",
    type: "UNISWAP_V2",
    chainId: 1,
    discoverPools: async () => [],
    fetchState: async (pools, block) => pools.map((p) => stateOf(p, block)),
    quote: quoteState,
    spotPrice: spotPriceOf,
    feeBps: (p) => p.feeBps,
    liquidityUsd: liquidityUsdOf,
    encodeSwap: (h) => ({ adapterId: 1, data: encodeAbiParameters([{ type: "address" }], [h.pool.address]) }),
    estimateHopGas: () => 90_000n,
  };
  const client = {
    readContract: async ({ functionName }: { functionName: string }) =>
      ({ owner: sc.owner, operator: sc.operator, operatorExpiry: sc.expiry, paused: sc.paused })[functionName] ??
      10n ** 30n,
    call: async () => {
      if (sc.callReverts)
        throw new BaseError("execution reverted", { cause: Object.assign(new Error("rpc"), { data: sc.callReverts }) });
      return {
        data: encodeFunctionResult({
          abi: arbExecutorAbi,
          functionName: "executeArb",
          result: [10_100n * E6, 90n * E6],
        }),
      };
    },
    estimateGas: async () => 300_000n,
    getTransactionCount: async () => sc.nonce,
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      if (sc.broadcastError) throw new Error(sc.broadcastError);
      sc.sent.push(serializedTransaction);
      const h = keccak256(serializedTransaction);
      sc.known.add(h);
      return h;
    },
    getBlockNumber: async () => sc.head,
    getBlock: async () => ({ number: sc.head, timestamp: BigInt(Math.floor(Date.now() / 1000)) }), // float-ok: unix seconds
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const r = sc.receipts.get(hash.toLowerCase());
      if (!r) throw new Error("not found");
      return { ...r, gasUsed: 250_000n, effectiveGasPrice: 2n * 10n ** 9n };
    },
    getTransaction: async ({ hash }: { hash: Hex }) =>
      sc.known.has(hash.toLowerCase()) ? { from: sc.operator, to: EXECUTOR, input: "0x" } : null,
  };
  return {
    chainId: 1,
    net,
    adapters: new AdapterRegistry().register(adapter),
    client: client as unknown as PublicClient, // oxlint-disable-line typescript/no-unsafe-type-assertion -- structural test double
    pin: async () => sc.head,
    feeQuote: async () => ({
      blockNumber: sc.head,
      baseFeePerGas: 10n ** 9n,
      maxPriorityFeePerGas: 10n ** 8n,
      maxFeePerGas: 3n * 10n ** 9n,
    }),
    l1DataFee: async () => 0n,
    flashProviders: async () => [{ key: "balancer-v2", feeWad: 0n, overheadGas: 100_000n }],
    confirmations: 2,
  };
}

const poolRow = (address: Address, a: Address, b: Address) => {
  const [t0, t1] = sortTokens(a, b);
  return {
    dexKey: "uniswap-v2",
    address,
    token0: { address: t0, decimals: 0 },
    token1: { address: t1, decimals: 0 },
    feeBps: 30,
    poolType: "CONSTANT_PRODUCT" as const,
    isValidated: true,
  };
};

const arbExecutedLog = (executor: Address, amountIn: bigint, amountOut: bigint, profit: bigint, caller: Address) => ({
  address: executor,
  topics: encodeEventTopics({
    abi: arbExecutorAbi,
    eventName: "ArbExecuted",
    args: { routeHash: `0x${"11".repeat(32)}`, tokenIn: USDC, caller },
  }).filter((t): t is Hex => typeof t === "string"),
  data: encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    [amountIn, amountOut, profit],
  ),
});

describe.skipIf(!DB_URL || !REDIS_URL)("execution + risk + tracker (Postgres + Redis)", () => {
  let db: Db;
  let redis: Redis;
  let userId = "";
  let userWallet: Address;
  let oppIds: string[] = [];
  const operator = privateKeyToAccount(generatePrivateKey());
  const signer: OperatorSigner = { address: operator.address, signTransaction: (tx) => operator.signTransaction(tx) };
  let sc: ChainScript;
  let deps: ExecutionDeps;

  const limits = {
    minNetProfitUsd: "10",
    maxTradeSize: 50_000n * E6,
    maxGasPriceWei: 100n * 10n ** 9n,
    maxGasSpendDaily: 10n ** 17n,
    maxSlippageBps: 50,
    dailySpendLimitUsd: "1000",
    allowedTokens: [USDC, WETH, USDT],
    allowedDexes: ["uniswap-v2"],
    allowedNetworks: [1],
    useFlashLoan: true,
  };
  const newStrategy = async (over: Partial<typeof limits> = {}) => {
    const s = await createStrategy(db, {
      userId,
      name: "bot",
      mode: "AUTOMATED",
      executorAddress: EXECUTOR,
      config: { ...limits, ...over },
    });
    await db.tradingStrategy.update({ where: { id: s.id }, data: { status: "ACTIVE" } });
    return s.id;
  };
  const job = (opportunityId: string, strategyId: string) => ({
    opportunityId,
    strategyId,
    userId,
    fundingMode: "FLASH_BALANCER" as const,
    maxSlippageBps: 50,
  });

  beforeAll(async () => {
    const u = new URL(DB_URL!);
    u.searchParams.set("schema", schema);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: join(import.meta.dirname, "../../db"),
      env: { ...process.env, DATABASE_URL: u.toString() },
      stdio: "pipe",
    });
    db = createDb(DB_URL!, { schema, max: 4 });
    const r = new URL(REDIS_URL!);
    r.pathname = "/14";
    redis = new Redis(r.toString(), { maxRetriesPerRequest: 3 });
    await redis.flushdb();

    await syncRegistry(db, [
      {
        chainId: 1,
        key: "ethereum",
        name: "Ethereum",
        nativeSymbol: "ETH",
        isActive: true,
        config: {},
        dexes: [{ key: "uniswap-v2", type: "UNISWAP_V2", factory: net.dexes[0]!.factory }],
        tokens: net.tokens.map((t) => ({
          symbol: t.symbol,
          address: t.address,
          decimals: t.decimals,
          allowlisted: true,
        })),
      },
    ]);
    await upsertPools(db, 1, [
      poolRow(P.usdcWeth, USDC, WETH),
      poolRow(P.usdtWeth, USDT, WETH),
      poolRow(P.usdcUsdt, USDC, USDT),
    ]);
    const ids = Object.fromEntries(
      (await db.pool.findMany({ select: { id: true, address: true } })).map((p) => [p.address, p.id]),
    );
    const tid = Object.fromEntries(
      (await db.token.findMany({ select: { id: true, address: true } })).map((t) => [t.address, t.id]),
    );
    const dexId = (await db.dex.findFirstOrThrow()).id;
    const hop = (p: Address, a: Address, b: Address) => ({
      poolId: ids[p.toLowerCase()]!,
      dexId,
      tokenInId: tid[a.toLowerCase()]!,
      tokenOutId: tid[b.toLowerCase()]!,
      amountIn: 1n,
      expectedOut: 1n,
      minOut: 1n,
      feeBps: 30,
    });
    // Several identical opportunities so each test has a fresh one (one execution per opportunity+strategy).
    for (let k = 0; k < 20; k++) {
      // oxlint-disable-next-line no-await-in-loop -- fixture rows
      const { id } = await upsertActiveOpportunity(db, {
        networkId: 1,
        routeKey: `route-${k}`,
        type: "TRIANGULAR",
        startTokenId: tid[USDC.toLowerCase()]!,
        amountIn: 10_000n * E6,
        expectedOut: 10_150n * E6,
        grossProfit: 150n * E6,
        gasCostNative: 10n ** 15n,
        netProfit: 120n * E6,
        netProfitUsd: "120",
        profitBps: 120,
        slippageBps: 50,
        priceImpactBps: 10,
        riskScore: 20,
        breakdown: {},
        blockNumber: 99n,
        resultKind: "ESTIMATED",
        isDemo: false,
        expiresAt: new Date(Date.now() + 3_600_000),
        routes: [hop(P.usdcWeth, USDC, WETH), hop(P.usdtWeth, WETH, USDT), hop(P.usdcUsdt, USDT, USDC)],
      });
      oppIds.push(id);
    }
    const owner = privateKeyToAccount(generatePrivateKey());
    userWallet = owner.address;
    userId = (await findOrCreateUserByWallet(db, userWallet)).id;
  }, 120_000);

  beforeEach(() => {
    sc = {
      operator: operator.address,
      expiry: 2n ** 40n,
      paused: false,
      owner: userWallet,
      callReverts: null,
      broadcastError: null,
      sent: [],
      receipts: new Map(),
      known: new Set(),
      nonce: 5,
      head: 100n,
    };
    deps = {
      db,
      redis,
      chains: (id) => (id === 1 ? scriptedChain(sc) : null),
      signer,
      nonces: new NonceManager(redis),
      risk: new RiskManagementService(redis, (q) => actualSpendSince(db, q)),
    };
  });

  afterAll(async () => {
    if (db) {
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.$disconnect();
    }
    if (redis) {
      await redis.flushdb();
      await redis.quit();
    }
  });

  const nextOpp = () => oppIds.shift()!;

  it("happy path: re-simulate, risk, sign with the next nonce, record before broadcast, then REALIZED PnL from the receipt", async () => {
    const strategyId = await newStrategy();
    const opp = nextOpp();
    const res = await runExecution(deps, job(opp, strategyId));
    expect(res.status, JSON.stringify(res)).toBe("submitted");
    if (res.status !== "submitted") return;
    expect(res.via).toBe("PUBLIC");
    expect(sc.sent).toHaveLength(1);
    const tx = await db.transaction.findFirstOrThrow({ where: { hash: res.hash.toLowerCase() } });
    expect(tx).toMatchObject({
      status: "PENDING",
      nonce: 5n,
      from: operator.address.toLowerCase(),
      to: EXECUTOR.toLowerCase(),
      submittedVia: "PUBLIC",
    });
    expect(await redis.get(`nonce:1:${operator.address.toLowerCase()}`)).toBe("6");

    // Idempotent re-delivery (P5.17).
    expect(await runExecution(deps, job(opp, strategyId))).toMatchObject({
      status: "duplicate",
      executionId: res.executionId,
    });

    // Not enough confirmations yet (chain 1 needs 2).
    sc.receipts.set(res.hash.toLowerCase(), {
      status: "success",
      blockNumber: 100n,
      logs: [arbExecutedLog(EXECUTOR, 10_000n * E6, 10_090n * E6, 90n * E6, operator.address)],
    });
    expect(await trackChain({ db, redis, risk: deps.risk }, scriptedChain(sc))).toMatchObject({
      pending: 1,
      waiting: 1,
    });
    sc.head = 101n;
    expect(await trackChain({ db, redis, risk: deps.risk }, scriptedChain(sc))).toMatchObject({ confirmed: 1 });

    const exec = await db.tradeExecution.findUniqueOrThrow({
      where: { id: res.executionId },
      include: { profit: true, transactions: true },
    });
    expect(exec.status).toBe("CONFIRMED");
    expect(exec.transactions[0]).toMatchObject({ status: "CONFIRMED", blockNumber: 100n });
    // gas 250k × 2 gwei = 5e14 wei; ETH $3000 (pool prices) → $1.5 = 1_500_000 USDC raw; profit 90 USDC − 1.5 = 88.5.
    expect(exec.profit).toMatchObject({ resultKind: "REALIZED" });
    expect(exec.profit!.netProfit.toFixed()).toBe("88500000"); // float-ok: exact decimal string
    expect(exec.profit!.gasCostUsd?.toFixed()).toBe("1.5"); // float-ok: exact decimal string
    expect(exec.profit!.netProfitUsd?.toFixed()).toBe("88.5"); // float-ok: exact decimal string
    // Risk counters now hold the actual cost (5e14 wei = 500_000 gwei; $1.5 = 1_500_000 µUSD).
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    expect(await redis.get(`risk:spend:gas:${strategyId}:${day}`)).toBe("500000");
    expect(await redis.get(`risk:spend:usd:${userId}:${day}`)).toBe("1500000");
  });

  it("refuses (and records why) when the operator isn't authorized, expired, or the executor is paused", async () => {
    const strategyId = await newStrategy();
    sc.operator = getAddress("0x0000000000000000000000000000000000000bad");
    expect(await runExecution(deps, job(nextOpp(), strategyId))).toMatchObject({
      status: "refused",
      code: "OPERATOR_NOT_AUTHORIZED",
    });
    sc.operator = operator.address;
    sc.expiry = 1n;
    expect(await runExecution(deps, job(nextOpp(), strategyId))).toMatchObject({
      status: "refused",
      code: "OPERATOR_EXPIRED",
    });
    sc.expiry = 2n ** 40n;
    sc.paused = true;
    const r = await runExecution(deps, job(nextOpp(), strategyId));
    expect(r).toMatchObject({ status: "refused", code: "EXECUTOR_PAUSED" });
    if (r.status === "refused") {
      expect(await db.tradeExecution.findUniqueOrThrow({ where: { id: r.executionId! } })).toMatchObject({
        status: "FAILED",
        errorReason: expect.stringContaining("EXECUTOR_PAUSED"),
      });
    }
    expect(sc.sent).toEqual([]);
  });

  it("P7.4: refuses a public-mempool submission where a private relay is required, before signing", async () => {
    const strategyId = await newStrategy();
    const r = await runExecution({ ...deps, requirePrivateRelay: () => true }, job(nextOpp(), strategyId));
    expect(r).toMatchObject({ status: "refused", code: "PRIVATE_RELAY_REQUIRED" });
    expect(sc.sent).toEqual([]);
  });

  it("refuses when the on-chain simulation reverts (e.g. the executor's own operator limit)", async () => {
    const strategyId = await newStrategy();
    sc.callReverts = encodeErrorResult({ abi: arbExecutorAbi, errorName: "LimitExceeded" });
    const r = await runExecution(deps, job(nextOpp(), strategyId));
    expect(r).toMatchObject({ status: "refused", code: "SIMULATION_FAILED" });
    if (r.status === "refused") expect(r.reason).toContain("LimitExceeded");
  });

  it("enforces strategy limits and the global kill switch before signing", async () => {
    const tiny = await newStrategy({ maxTradeSize: 1_000n * E6 });
    expect(await runExecution(deps, job(nextOpp(), tiny))).toMatchObject({ code: "RISK_ABOVE_MAX_TRADE" });
    const greedy = await newStrategy({ minNetProfitUsd: "10000" });
    expect(await runExecution(deps, job(nextOpp(), greedy))).toMatchObject({ code: "RISK_BELOW_MIN_PROFIT" });
    const ok = await newStrategy();
    await setKillSwitch(redis, GLOBAL_KILL_SWITCH_KEY, true, "drill", "admin");
    expect(await runExecution(deps, job(nextOpp(), ok))).toMatchObject({ code: "RISK_KILL_SWITCH" });
    await setKillSwitch(redis, GLOBAL_KILL_SWITCH_KEY, false, "over", "admin");
    expect(sc.sent).toEqual([]);
  });

  it("RPC failure on broadcast: execution FAILED, reservation released, nonce not advanced", async () => {
    const strategyId = await newStrategy();
    sc.nonce = 40;
    sc.broadcastError = "ECONNRESET";
    const r = await runExecution(deps, job(nextOpp(), strategyId));
    expect(r).toMatchObject({ status: "refused", code: "BROADCAST_FAILED" });
    if (r.status !== "refused") return;
    const exec = await db.tradeExecution.findUniqueOrThrow({
      where: { id: r.executionId! },
      include: { transactions: true },
    });
    expect(exec).toMatchObject({ status: "FAILED" });
    expect(exec.transactions[0]!.status).toBe("DROPPED");
    expect(await redis.get(`nonce:1:${operator.address.toLowerCase()}`)).not.toBe("41");
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    expect(await redis.get(`risk:spend:gas:${strategyId}:${day}`)).toBe("0");
  });

  it("reverted tx: REVERTED with a reason; three in a row trip the circuit breaker and pause the strategy", async () => {
    const strategyId = await newStrategy();
    for (let k = 0; k < 3; k++) {
      // oxlint-disable-next-line no-await-in-loop -- sequential submissions
      const r = await runExecution(deps, job(nextOpp(), strategyId));
      expect(r.status).toBe("submitted");
      if (r.status !== "submitted") return;
      sc.receipts.set(r.hash.toLowerCase(), { status: "reverted", blockNumber: sc.head, logs: [] });
      sc.callReverts = encodeErrorResult({ abi: arbExecutorAbi, errorName: "InsufficientProfit", args: [0n, 1n] });
      sc.head += 2n;
      // oxlint-disable-next-line no-await-in-loop -- tracker run per revert
      await trackChain({ db, redis, risk: deps.risk }, scriptedChain(sc));
      sc.callReverts = null;
      // oxlint-disable-next-line no-await-in-loop -- read back
      const exec = await db.tradeExecution.findUniqueOrThrow({ where: { id: r.executionId } });
      expect(exec.status).toBe("REVERTED");
      expect(exec.errorReason).toContain("InsufficientProfit");
    }
    expect((await db.tradingStrategy.findUniqueOrThrow({ where: { id: strategyId } })).status).toBe("PAUSED");
    expect(await db.notification.findFirst({ where: { userId, type: "strategy.circuit_breaker" } })).not.toBeNull();
    // Paused strategy: next job refused before anything is signed.
    expect(await runExecution(deps, job(nextOpp(), strategyId))).toMatchObject({ code: "RISK_STRATEGY_NOT_ACTIVE" });
  });

  it("worker crash/restart recovery: a fresh tracker resolves txs left PENDING by the dead process", async () => {
    const strategyId = await newStrategy();
    const mk = async (opp: string, hash: Hex, nonce: bigint) =>
      recordSubmission(db, {
        userId,
        strategyId,
        opportunityId: opp,
        fundingMode: "FLASH_BALANCER",
        simulatedOut: 1n,
        simulatedProfit: 1n,
        tx: { networkId: 1, hash, from: operator.address, to: EXECUTOR, nonce, gasLimit: 400_000n, via: "PUBLIC" },
      });
    const mined: Hex = `0x${"a1".repeat(32)}`;
    const lost: Hex = `0x${"b2".repeat(32)}`;
    const a = await mk(nextOpp(), mined, 7n);
    const b = await mk(nextOpp(), lost, 8n);
    // The process died: mined landed on-chain; `lost` was recorded but never broadcast.
    sc.receipts.set(mined, {
      status: "success",
      blockNumber: 90n,
      logs: [arbExecutedLog(EXECUTOR, 10_000n * E6, 10_050n * E6, 50n * E6, operator.address)],
    });
    sc.nonce = 8; // nonce 8 not consumed yet → `lost` waits until it is old enough
    const fresh = {
      db,
      redis,
      risk: new RiskManagementService(redis, (q) => actualSpendSince(db, q)),
      dropAfterMs: 60_000,
    };
    expect(await trackChain(fresh, scriptedChain(sc))).toMatchObject({ confirmed: 1, waiting: 1 });
    const later = { ...fresh, now: () => new Date(Date.now() + 120_000) };
    expect(await trackChain(later, scriptedChain(sc))).toMatchObject({ dropped: 1 });
    expect((await db.tradeExecution.findUniqueOrThrow({ where: { id: a.executionId } })).status).toBe("CONFIRMED");
    expect(await db.tradeExecution.findUniqueOrThrow({ where: { id: b.executionId } })).toMatchObject({
      status: "DROPPED",
      errorReason: expect.stringContaining("never mined"),
    });
    expect(await trackChain(fresh, scriptedChain(sc))).toMatchObject({ pending: 0 });
  });
});

const base = (over: Partial<RiskInput> = {}, cfg: Partial<RiskInput["strategy"]["config"]> = {}): RiskInput => ({
  strategy: {
    id: `s-${Math.random().toString(36).slice(2)}`, // float-ok: test id
    userId: `u-${Math.random().toString(36).slice(2)}`, // float-ok: test id
    mode: "AUTOMATED",
    status: "ACTIVE",
    config: {
      minNetProfitUsd: "5",
      maxTradeSize: 1_000n,
      maxGasPriceWei: 50n * 10n ** 9n,
      maxGasSpendDaily: 10n ** 16n, // 0.01 ETH
      maxSlippageBps: 50,
      dailySpendLimitUsd: "40",
      allowedTokens: ["0xaa", "0xbb"],
      allowedDexes: ["uniswap-v2"],
      allowedNetworks: [1],
      ...cfg,
    },
  },
  chainId: 1,
  tokens: ["0xAA", "0xbb"],
  dexes: ["uniswap-v2"],
  amountIn: 500n,
  netProfitUsd: "12",
  requestedSlippageBps: 30,
  maxFeePerGas: 10n * 10n ** 9n,
  gasLimit: 300_000n, // worst case 3e15 wei = 0.003 ETH = $9 at $3000
  l1FeeWei: 0n,
  nativeUsd: 3_000n * E18,
  ...over,
});
const noSpend = async () => ({ gasWei: 0n, gasUsd: "0" });

describe.skipIf(!REDIS_URL)("RiskManagementService (each limit) + NonceManager (real Redis)", () => {
  let redis: Redis;
  beforeAll(async () => {
    const r = new URL(REDIS_URL!);
    r.pathname = "/13";
    redis = new Redis(r.toString());
    await redis.flushdb();
  });
  afterAll(async () => {
    await redis?.flushdb();
    await redis?.quit();
  });

  it.each([
    ["NOT_AUTOMATED", (b: RiskInput) => ({ ...b, strategy: { ...b.strategy, mode: "MANUAL" } })],
    ["STRATEGY_NOT_ACTIVE", (b: RiskInput) => ({ ...b, strategy: { ...b.strategy, status: "PAUSED" } })],
    ["NETWORK_NOT_ALLOWED", (b: RiskInput) => ({ ...b, chainId: 8453 })],
    ["TOKEN_NOT_ALLOWED", (b: RiskInput) => ({ ...b, tokens: ["0xaa", "0xcc"] })],
    ["DEX_NOT_ALLOWED", (b: RiskInput) => ({ ...b, dexes: ["curve"] })],
    ["ABOVE_MAX_TRADE", (b: RiskInput) => ({ ...b, amountIn: 1_001n })],
    ["SLIPPAGE_ABOVE_MAX", (b: RiskInput) => ({ ...b, requestedSlippageBps: 51 })],
    ["BELOW_MIN_PROFIT", (b: RiskInput) => ({ ...b, netProfitUsd: "4.99" })],
    ["BELOW_MIN_PROFIT", (b: RiskInput) => ({ ...b, netProfitUsd: null })],
    ["GAS_PRICE_ABOVE_MAX", (b: RiskInput) => ({ ...b, maxFeePerGas: 51n * 10n ** 9n })],
  ] as Array<[string, (b: RiskInput) => RiskInput]>)("refuses %s", async (code, mutate) => {
    const r = await new RiskManagementService(redis, noSpend).check(mutate(base()));
    expect(r).toMatchObject({ ok: false, code });
  });

  it("kill switches (global and per user)", async () => {
    const risk = new RiskManagementService(redis, noSpend);
    const b = base();
    await setKillSwitch(redis, GLOBAL_KILL_SWITCH_KEY, true, "x", "a");
    expect(await risk.check(b)).toMatchObject({ code: "KILL_SWITCH" });
    await setKillSwitch(redis, GLOBAL_KILL_SWITCH_KEY, false, "x", "a");
    await setKillSwitch(redis, `killswitch:user:${b.strategy.userId}`, true, "x", "u");
    expect(await risk.check(b)).toMatchObject({ code: "USER_KILL_SWITCH" });
  });

  it("daily gas and USD budgets: atomic reservation, settle to actual, release, and DB seeding", async () => {
    const risk = new RiskManagementService(redis, noSpend);
    const b = base();
    const r1 = await risk.check(b); // reserves 3e15 wei (3_000_000 gwei) and $9
    expect(r1.ok).toBe(true);
    const r2 = await risk.check(b);
    const r3 = await risk.check(b);
    expect([r2.ok, r3.ok]).toEqual([true, true]); // 9e15 wei < 1e16; $27 < $40
    expect(await risk.check(b)).toMatchObject({ ok: false, code: "DAILY_GAS_BUDGET" }); // 1.2e16 > 1e16
    if (!r1.ok) return;
    await risk.settle(r1.reservation, 10n ** 15n, 3_000n * E18); // actually cost 0.001 ETH: frees 0.002 ETH
    expect((await risk.check(b)).ok).toBe(true);
    // USD budget binds when gas is cheap but the price is high.
    const usd = base({}, { dailySpendLimitUsd: "10" });
    expect((await risk.check(usd)).ok).toBe(true);
    expect(await risk.check(usd)).toMatchObject({ code: "DAILY_USD_BUDGET" });
    // Seeding: a missing counter starts from the durable spend (a Redis restart can't reset limits).
    const seeded = new RiskManagementService(redis, async () => ({ gasWei: 9n * 10n ** 15n, gasUsd: "0" }));
    expect(await seeded.check(base())).toMatchObject({ code: "DAILY_GAS_BUDGET" });
    // Release returns the full reservation.
    const rel = base();
    const r = await risk.check(rel);
    if (!r.ok) throw new Error("expected ok");
    await risk.release(r.reservation);
    expect(await redis.get(r.reservation.gasKey)).toBe("0");
  });

  it("circuit breaker: trips on the Nth consecutive revert, a success resets it", async () => {
    const risk = new RiskManagementService(redis, noSpend, { maxConsecutiveReverts: 2 });
    const b = base();
    expect(await risk.recordOutcome(b.strategy.id, true)).toBe(false);
    expect(await risk.recordOutcome(b.strategy.id, false)).toBe(false); // reset
    expect(await risk.recordOutcome(b.strategy.id, true)).toBe(false);
    expect(await risk.recordOutcome(b.strategy.id, true)).toBe(true);
    expect(await risk.check(b)).toMatchObject({ code: "CIRCUIT_BREAKER" });
    await risk.resetBreaker(b.strategy.id);
    expect((await risk.check(b)).ok).toBe(true);
  });

  it("nonce manager: serializes concurrent callers, resyncs from chain, never advances on failure", async () => {
    const nm = new NonceManager(redis);
    const addr = privateKeyToAccount(generatePrivateKey()).address;
    let chainNonce = 3;
    const chain = { getTransactionCount: async () => chainNonce };
    const got = await Promise.all(Array.from({ length: 5 }, () => nm.withNonce(1, addr, chain, async (n) => n)));
    expect(got.toSorted((x, y) => x - y)).toEqual([3, 4, 5, 6, 7]);
    await expect(nm.withNonce(1, addr, chain, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await nm.withNonce(1, addr, chain, async (n) => n)).toBe(8); // the failed call didn't consume 8
    chainNonce = 20; // txs sent elsewhere: the chain is ahead
    expect(await nm.withNonce(1, addr, chain, async (n) => n)).toBe(20);
  });
});
