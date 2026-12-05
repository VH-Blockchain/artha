import type { z } from "zod";
import type {
  AnalyticsSchema,
  Network,
  OpportunityDetailSchema,
  OpportunitySummary,
  StrategySchema,
  TradeSchema,
} from "@arb/shared";

/** Schema-valid API fixtures (every MSW response is parsed by the real Zod schemas in the client). */
export const WETH = { address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", symbol: "WETH", decimals: 18 };
export const USDC = { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC", decimals: 6 };

export const network: Network = {
  chainId: 1,
  key: "ethereum",
  name: "Ethereum",
  nativeToken: "ETH",
  isTestnet: false,
  isLocal: false,
  verified: true,
  dexCount: 3,
  flashLoanProviders: ["balancer", "aave"],
  explorerUrl: "https://etherscan.io",
  blockTimeMs: 12_000,
  wrappedNative: WETH.address,
  executorFactory: "0x1111111111111111111111111111111111111111",
  operatorAddress: "0x2222222222222222222222222222222222222222",
};

const inFuture = (ms: number) => new Date(Date.now() + ms).toISOString();

export function opportunity(over: Partial<OpportunitySummary> = {}): OpportunitySummary {
  return {
    id: "6f1c2b0e-1d2a-4c3b-9e8f-0a1b2c3d4e5f",
    chainId: 1,
    type: "SIMPLE",
    status: "ACTIVE",
    resultKind: "ESTIMATED",
    isDemo: false,
    startToken: WETH,
    amountIn: "1000000000000000000",
    expectedOut: "1012000000000000000",
    grossProfit: "12000000000000000",
    netProfit: "9000000000000000",
    netProfitUsd: "27.5",
    gasCostUsd: "9.1",
    profitBps: 90,
    priceImpactBps: 35,
    riskScore: 22,
    hops: 2,
    dexes: ["uniswap-v2", "sushiswap-v2"],
    minLiquidityUsd: "2500000",
    route: [
      {
        hopIndex: 0,
        pool: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
        dex: "uniswap-v2",
        tokenIn: WETH,
        tokenOut: USDC,
        amountIn: "1000000000000000000",
        expectedOut: "3050000000",
        minOut: "3034750000",
        feeBps: 30,
      },
      {
        hopIndex: 1,
        pool: "0x397FF1542f962076d0BFE58eA045FfA2d347ACa0",
        dex: "sushiswap-v2",
        tokenIn: USDC,
        tokenOut: WETH,
        amountIn: "3050000000",
        expectedOut: "1012000000000000000",
        minOut: "1006940000000000000",
        feeBps: 30,
      },
    ],
    blockNumber: "21000000",
    detectedAt: new Date(Date.now() - 4_000).toISOString(),
    expiresAt: inFuture(60_000),
    ...over,
  };
}

export const demoOpportunity = opportunity({
  id: "7a2d3c1f-2e3b-4d4c-8f90-1b2c3d4e5f60",
  isDemo: true,
  resultKind: "DEMO",
  netProfitUsd: "99.99",
  dexes: ["uniswap-v3", "uniswap-v2"],
});

export function detail(o: OpportunitySummary = opportunity()): z.infer<typeof OpportunityDetailSchema> {
  return {
    ...o,
    breakdown: {
      grossProfit: o.grossProfit,
      gasCostInToken: "3000000000000000",
      flashLoanFee: "0",
      netProfit: o.netProfit,
    },
    flashLoanFee: "0",
    gasCostNative: "3000000000000000",
    slippageBps: 50,
  };
}

export const health = {
  status: "degraded",
  appEnv: "development",
  demoMode: true,
  time: "",
  uptimeSec: 3,
  checks: {
    postgres: { ok: false, latencyMs: 0, error: "password authentication failed" },
    redis: { ok: true, latencyMs: 1 },
    worker: { ok: true, lastBeatAt: new Date().toISOString(), pid: 1 },
    rpc: [],
  },
};

export function trade(over: Partial<z.infer<typeof TradeSchema>> = {}): z.infer<typeof TradeSchema> {
  return {
    id: "8b3e4d2a-3f4c-4e5d-9a01-2c3d4e5f6071",
    opportunityId: opportunity().id,
    strategyId: null,
    mode: "MANUAL",
    fundingMode: "USER",
    status: "CONFIRMED",
    simulatedOut: "1012000000000000000",
    simulatedProfit: "9000000000000000",
    errorReason: null,
    chainId: 1,
    startToken: WETH,
    route: { tokens: ["WETH", "USDC"], dexes: ["uniswap-v2", "sushiswap-v2"] },
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    updatedAt: new Date().toISOString(),
    transactions: [
      { hash: `0x${"ab".repeat(32)}`, chainId: 1, status: "CONFIRMED", blockNumber: "21000002", gasUsed: "180000" },
    ],
    profit: {
      resultKind: "REALIZED",
      amountIn: "1000000000000000000",
      amountOut: "1011000000000000000",
      gasCostNative: "2500000000000000",
      gasCostUsd: "7.62",
      flashLoanFee: "0",
      netProfit: "8500000000000000",
      netProfitUsd: "25.93",
    },
    ...over,
  };
}

export const analytics: z.infer<typeof AnalyticsSchema> = {
  period: "day",
  resultKind: "REALIZED",
  buckets: [{ start: new Date().toISOString(), trades: 2, netProfitUsd: "25.93", gasCostUsd: "15.24" }],
  totals: {
    executions: 2,
    confirmed: 1,
    failed: 1,
    successRate: 0.5,
    netProfitUsd: "25.93",
    gasCostUsd: "15.24",
    volumeUsd: "3050",
  },
  byDex: [{ dex: "uniswap-v2", trades: 1, netProfitUsd: "25.93" }],
  byStrategy: [{ strategyId: null, trades: 1, netProfitUsd: "25.93" }],
};

export function strategy(over: Partial<z.infer<typeof StrategySchema>> = {}): z.infer<typeof StrategySchema> {
  return {
    id: "9c4f5e3b-4a5d-4f6e-8b12-3d4e5f607182",
    name: "Blue chips",
    mode: "SEMI_AUTO",
    status: "STOPPED",
    executorAddress: null,
    version: 1,
    config: {
      minNetProfitUsd: "5",
      maxTradeSize: "1000000000000000000",
      maxGasPriceWei: "50000000000",
      maxGasSpendDaily: "50000000000000000",
      maxSlippageBps: 50,
      dailySpendLimitUsd: "100",
      allowedTokens: [WETH.address],
      allowedDexes: [],
      allowedNetworks: [1],
      useFlashLoan: true,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  };
}
