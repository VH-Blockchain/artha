import { z } from "zod";
import { ExecutionMode, FundingMode, OpportunityStatus, OpportunityType } from "./enums";

/**
 * REST/WS contract (BUILD_PLAN §16, ADR-003). One set of Zod schemas drives API validation, OpenAPI
 * and the frontend client. Amounts are decimal strings in base units (golden rule 1); USD values are
 * decimal strings with up to 18 decimals.
 */

// ───────────────────────────── primitives ─────────────────────────────

export const AddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x-prefixed 20-byte address");
export const TxHashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hash");
/** Raw token units (uint256) as a decimal string. */
export const UintStringSchema = z.string().regex(/^\d{1,78}$/, "must be a non-negative integer string");
/** Signed raw units (profit can be negative). */
export const IntStringSchema = z.string().regex(/^-?\d{1,78}$/, "must be an integer string");
/** USD as a decimal string (display only). */
export const UsdStringSchema = z.string().regex(/^-?\d+(\.\d{1,18})?$/, "must be a decimal string");
/** USD ≥ 0 (thresholds and floors). */
export const NonNegativeUsdSchema = z.string().regex(/^\d+(\.\d{1,18})?$/, "must be a non-negative decimal string");
export const UuidSchema = z.uuid();
export const ChainIdSchema = z.coerce.number().int().positive();
export const BpsSchema = z.coerce.number().int().min(0).max(10_000);

export const PageQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.uuid().nullable() });

export const ErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

const enumOf = <T extends Record<string, string>>(o: T) => z.enum(o);

// ───────────────────────────── auth (P5.1–P5.3) ─────────────────────────────

export const NonceResponseSchema = z.object({ nonce: z.string(), expiresAt: z.iso.datetime() });
export const VerifyRequestSchema = z.object({
  /** The full EIP-4361 message the wallet signed. */
  message: z.string().min(1).max(4096),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/),
});
export const UserRoleSchema = z.enum(["USER", "ADMIN"]);
export const SessionSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number().int(),
  user: z.object({ id: z.uuid(), role: UserRoleSchema, address: AddressSchema }),
});
export type Session = z.infer<typeof SessionSchema>;

export const ApiKeyScopeSchema = z.enum(["read", "simulate", "strategy:write"]);
export type ApiKeyScope = z.infer<typeof ApiKeyScopeSchema>;
export const CreateApiKeyRequestSchema = z.object({
  name: z.string().min(1).max(64).optional(),
  scopes: z.array(ApiKeyScopeSchema).min(1),
});
export const ApiKeySchema = z.object({
  id: z.uuid(),
  prefix: z.string(),
  scopes: z.array(ApiKeyScopeSchema),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
/** The plaintext key appears in this response only (never stored). */
export const CreatedApiKeySchema = ApiKeySchema.extend({ key: z.string() });

// ───────────────────────────── reference data (P5.4) ─────────────────────────────

export const NetworkSchema = z.object({
  chainId: z.number().int(),
  key: z.string(),
  name: z.string(),
  nativeToken: z.string(),
  isTestnet: z.boolean(),
  isLocal: z.boolean(),
  verified: z.boolean(),
  dexCount: z.number().int(),
  flashLoanProviders: z.array(z.string()),
  explorerUrl: z.string().nullable(),
  blockTimeMs: z.number().int(),
  wrappedNative: AddressSchema.nullable(),
  /** Our ExecutorFactory (registry deployment, or EXECUTOR_FACTORY_<chainId> on local forks). */
  executorFactory: AddressSchema.nullable(),
  /** Public address of the platform operator that automated strategies authorize. */
  operatorAddress: AddressSchema.nullable(),
});
export type Network = z.infer<typeof NetworkSchema>;

export const ReferenceQuerySchema = PageQuerySchema.extend({
  chainId: ChainIdSchema.optional(),
  dex: z.string().max(64).optional(),
  token: AddressSchema.optional(),
});
export const DexSchema = z.object({
  id: z.uuid(),
  chainId: z.number().int(),
  key: z.string(),
  type: z.string(),
  factory: AddressSchema,
  router: AddressSchema.nullable(),
  quoter: AddressSchema.nullable(),
  isActive: z.boolean(),
});
export const TokenSchema = z.object({
  id: z.uuid(),
  chainId: z.number().int(),
  address: AddressSchema,
  symbol: z.string(),
  decimals: z.number().int(),
  isAllowlisted: z.boolean(),
  riskFlags: z.unknown(),
});
export const PoolSchema = z.object({
  id: z.uuid(),
  chainId: z.number().int(),
  address: AddressSchema,
  dex: z.string(),
  type: z.string(),
  token0: z.object({ address: AddressSchema, symbol: z.string(), decimals: z.number().int() }),
  token1: z.object({ address: AddressSchema, symbol: z.string(), decimals: z.number().int() }),
  feeBps: z.number().int(),
  feePips: z.number().int().nullable(),
  isValidated: z.boolean(),
});

// ───────────────────────────── opportunities (P5.5–P5.7) ─────────────────────────────

export const OpportunityQuerySchema = PageQuerySchema.extend({
  chainId: ChainIdSchema.optional(),
  minProfitUsd: UsdStringSchema.optional(),
  type: enumOf(OpportunityType).optional(),
  status: enumOf(OpportunityStatus).default("ACTIVE"),
  token: AddressSchema.optional(),
  dex: z.string().max(64).optional(),
  sort: z.enum(["profit", "recent", "risk"]).default("profit"),
});
export const RouteHopSchema = z.object({
  hopIndex: z.number().int(),
  pool: AddressSchema,
  dex: z.string(),
  tokenIn: z.object({ address: AddressSchema, symbol: z.string(), decimals: z.number().int() }),
  tokenOut: z.object({ address: AddressSchema, symbol: z.string(), decimals: z.number().int() }),
  amountIn: UintStringSchema,
  expectedOut: UintStringSchema,
  minOut: UintStringSchema,
  feeBps: z.number().int(),
});
export const OpportunitySummarySchema = z.object({
  id: z.uuid(),
  chainId: z.number().int(),
  type: enumOf(OpportunityType),
  status: enumOf(OpportunityStatus),
  resultKind: z.enum(["ESTIMATED", "SIMULATED", "DEMO"]),
  isDemo: z.boolean(),
  startToken: z.object({ address: AddressSchema, symbol: z.string(), decimals: z.number().int() }),
  amountIn: UintStringSchema,
  expectedOut: UintStringSchema,
  grossProfit: IntStringSchema,
  netProfit: IntStringSchema,
  netProfitUsd: UsdStringSchema.nullable(),
  gasCostUsd: UsdStringSchema.nullable(),
  profitBps: z.number().int(),
  priceImpactBps: z.number().int(),
  riskScore: z.number().int(),
  hops: z.number().int(),
  dexes: z.array(z.string()),
  /** Thinnest pool of the route at detection (USD, display); null for rows from before the field existed. */
  minLiquidityUsd: UsdStringSchema.nullable(),
  route: z.array(RouteHopSchema),
  blockNumber: UintStringSchema,
  detectedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type OpportunitySummary = z.infer<typeof OpportunitySummarySchema>;
export const OpportunityDetailSchema = OpportunitySummarySchema.extend({
  breakdown: z.record(z.string(), z.unknown()),
  flashLoanFee: UintStringSchema,
  gasCostNative: UintStringSchema,
  slippageBps: z.number().int(),
});

export const SimulateRequestSchema = z.object({
  amountIn: UintStringSchema.optional(),
  fundingMode: enumOf(FundingMode),
  maxSlippageBps: BpsSchema.default(50),
  /** The user's ArbExecutor on this chain (verified on-chain to be owned by the caller). */
  executorAddress: AddressSchema.optional(),
  /**
   * The user's minimum net profit (USD). Enforced on-chain: the contract's minProfit is at least this,
   * converted to the start token at on-chain prices, so the trade reverts rather than earn less.
   */
  minNetProfitUsd: NonNegativeUsdSchema.optional(),
});
export const FundingReasonSchema = z.enum([
  "NO_EXECUTOR",
  "INSUFFICIENT_BALANCE",
  "INSUFFICIENT_EXECUTOR_BALANCE",
  "PROVIDER_NOT_ON_NETWORK",
  "TOKEN_NOT_SUPPORTED_BY_PROVIDER",
  "PROVIDER_LIQUIDITY_TOO_LOW",
  "UNPROFITABLE_WITH_FEES",
  "MODE_NOT_ALLOWED",
  "WRONG_NETWORK",
]);
export const FundingOptionSchema = z.object({
  mode: enumOf(FundingMode),
  available: z.boolean(),
  reason: FundingReasonSchema.optional(),
  fee: UintStringSchema.optional(),
  feeSource: z.enum(["onchain", "none"]).optional(),
  gasOverhead: UintStringSchema.optional(),
  netProfit: IntStringSchema.optional(),
});
export const TxRequestSchema = z.object({
  chainId: z.number().int(),
  from: AddressSchema,
  to: AddressSchema,
  data: z.string().regex(/^0x[0-9a-fA-F]*$/),
  value: UintStringSchema,
  gas: UintStringSchema,
  maxFeePerGas: UintStringSchema,
  maxPriorityFeePerGas: UintStringSchema,
});
export type TxRequest = z.infer<typeof TxRequestSchema>;
export const SimulationResultSchema = z.object({
  opportunityId: z.uuid(),
  resultKind: z.enum(["ESTIMATED", "SIMULATED"]),
  blockNumber: UintStringSchema,
  amountIn: UintStringSchema,
  expectedOut: UintStringSchema,
  netProfit: IntStringSchema,
  netProfitUsd: UsdStringSchema.nullable(),
  minProfit: UintStringSchema,
  breakdown: z.record(z.string(), z.unknown()),
  route: z.array(RouteHopSchema.pick({ hopIndex: true, pool: true, amountIn: true, expectedOut: true, minOut: true })),
  /** eth_call outcome; absent when no executor is available (then resultKind is ESTIMATED). */
  onchain: z
    .object({
      ok: z.boolean(),
      amountOut: UintStringSchema.optional(),
      profit: UintStringSchema.optional(),
      revert: z.unknown().optional(),
    })
    .optional(),
  fundingOptions: z.array(FundingOptionSchema),
  /** Unix seconds after which executeArb reverts (P7.4: 2 blocks for the operator, + signing window for a wallet). */
  deadline: UintStringSchema.optional(),
  txRequest: TxRequestSchema.nullable(),
});
export type SimulationResult = z.infer<typeof SimulationResultSchema>;

export const ExecuteRequestSchema = z.object({
  opportunityId: z.uuid(),
  mode: enumOf(ExecutionMode),
  fundingMode: enumOf(FundingMode),
  strategyId: z.uuid().optional(),
  amountIn: UintStringSchema.optional(),
  maxSlippageBps: BpsSchema.default(50),
  executorAddress: AddressSchema.optional(),
  /** Manual: the user's on-chain profit floor (see SimulateRequestSchema). Overrides the strategy's. */
  minNetProfitUsd: NonNegativeUsdSchema.optional(),
});

// ───────────────────────────── trades (P5.7–P5.8) ─────────────────────────────

export const TradeQuerySchema = PageQuerySchema.extend({
  status: z.enum(["PENDING_SIGNATURE", "SUBMITTED", "CONFIRMED", "REVERTED", "DROPPED", "FAILED"]).optional(),
  strategyId: z.uuid().optional(),
});
export const TradeSchema = z.object({
  id: z.uuid(),
  opportunityId: z.uuid(),
  strategyId: z.uuid().nullable(),
  mode: enumOf(ExecutionMode),
  fundingMode: enumOf(FundingMode),
  status: z.string(),
  simulatedOut: UintStringSchema.nullable(),
  simulatedProfit: IntStringSchema.nullable(),
  errorReason: z.string().nullable(),
  chainId: z.number().int(),
  startToken: z.object({ address: AddressSchema, symbol: z.string(), decimals: z.number().int() }),
  /** Token symbols in hop order (the cycle closes on the first) and the DEX of each hop. */
  route: z.object({ tokens: z.array(z.string()), dexes: z.array(z.string()) }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  transactions: z.array(
    z.object({
      hash: TxHashSchema,
      chainId: z.number().int(),
      status: z.string(),
      blockNumber: UintStringSchema.nullable(),
      gasUsed: UintStringSchema.nullable(),
    }),
  ),
  profit: z
    .object({
      resultKind: z.literal("REALIZED"),
      amountIn: UintStringSchema,
      amountOut: UintStringSchema,
      gasCostNative: UintStringSchema,
      gasCostUsd: UsdStringSchema.nullable(),
      flashLoanFee: UintStringSchema,
      netProfit: IntStringSchema,
      netProfitUsd: UsdStringSchema.nullable(),
    })
    .nullable(),
});
export const AttachTxRequestSchema = z.object({ txHash: TxHashSchema });

// ───────────────────────────── strategies (P5.9) ─────────────────────────────

const strategyLimits = {
  minNetProfitUsd: UsdStringSchema,
  maxTradeSize: UintStringSchema,
  maxGasPriceWei: UintStringSchema,
  maxGasSpendDaily: UintStringSchema,
  maxSlippageBps: BpsSchema,
  dailySpendLimitUsd: UsdStringSchema,
  allowedTokens: z.array(AddressSchema),
  allowedDexes: z.array(z.string().min(1)),
  allowedNetworks: z.array(z.number().int().positive()),
  useFlashLoan: z.boolean(),
};
/** All limits are required for AUTOMATED (unattended spending); MANUAL/SEMI_AUTO fall back to defaults. */
export const StrategyConfigSchema = z.object(strategyLimits);
export const PartialStrategyConfigSchema = z.object(strategyLimits).partial();
export type StrategyConfig = z.infer<typeof StrategyConfigSchema>;

export const CreateStrategyRequestSchema = z.discriminatedUnion("mode", [
  z.object({
    name: z.string().min(1).max(80),
    mode: z.literal("AUTOMATED"),
    executorAddress: AddressSchema.optional(),
    config: StrategyConfigSchema.refine((c) => c.allowedTokens.length > 0 && c.allowedNetworks.length > 0, {
      message: "AUTOMATED strategies must list allowed tokens and networks",
    }),
  }),
  z.object({
    name: z.string().min(1).max(80),
    mode: z.enum(["MANUAL", "SEMI_AUTO"]),
    executorAddress: AddressSchema.optional(),
    config: PartialStrategyConfigSchema.default({}),
  }),
]);
export const UpdateStrategyRequestSchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    executorAddress: AddressSchema.nullable().optional(),
    config: PartialStrategyConfigSchema.optional(),
  })
  .refine((b) => b.name !== undefined || b.executorAddress !== undefined || b.config !== undefined, {
    message: "nothing to update",
  });
export const StrategySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  mode: enumOf(ExecutionMode),
  status: z.enum(["ACTIVE", "PAUSED", "STOPPED"]),
  executorAddress: AddressSchema.nullable(),
  version: z.number().int(),
  config: StrategyConfigSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

// ───────────────────────────── analytics, notifications, admin ─────────────────────────────

export const AnalyticsQuerySchema = z.object({
  period: z.enum(["day", "week", "month"]).default("day"),
  strategyId: z.uuid().optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
});
export const AnalyticsSchema = z.object({
  period: z.enum(["day", "week", "month"]),
  resultKind: z.literal("REALIZED"),
  buckets: z.array(
    z.object({
      start: z.iso.datetime(),
      trades: z.number().int(),
      netProfitUsd: UsdStringSchema,
      gasCostUsd: UsdStringSchema,
    }),
  ),
  totals: z.object({
    executions: z.number().int(),
    confirmed: z.number().int(),
    failed: z.number().int(),
    successRate: z.number().min(0).max(1),
    netProfitUsd: UsdStringSchema,
    gasCostUsd: UsdStringSchema,
    /** Realized input volume in USD, valued at each opportunity's detection-time on-chain price. */
    volumeUsd: UsdStringSchema,
  }),
  byDex: z.array(z.object({ dex: z.string(), trades: z.number().int(), netProfitUsd: UsdStringSchema })),
  byStrategy: z.array(
    z.object({ strategyId: z.uuid().nullable(), trades: z.number().int(), netProfitUsd: UsdStringSchema }),
  ),
});

export const NotificationSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  payload: z.unknown(),
  readAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

export const KillSwitchRequestSchema = z.object({ enabled: z.boolean(), reason: z.string().min(3).max(200) });
export const KillSwitchStateSchema = z.object({
  enabled: z.boolean(),
  reason: z.string().nullable(),
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: z.string().nullable(),
});

// ───────────────────────────── WebSocket (P5.13) ─────────────────────────────

/** Public: opportunities:{chainId}, system. Private (JWT, own id only): executions:, strategies:, notifications:{userId}. */
export const WsChannelSchema = z
  .string()
  .regex(/^(opportunities:\d+|system|(executions|strategies|notifications):[0-9a-f-]{36})$/, "unknown channel");
export const WsClientMessageSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("subscribe"),
    channel: WsChannelSchema.optional(),
    channels: z.array(WsChannelSchema).max(50).optional(),
  }),
  z.object({ op: z.literal("unsubscribe"), channel: WsChannelSchema }),
  z.object({ op: z.literal("ping") }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;
export const WsEventSchema = z.object({
  channel: z.string(),
  event: z.string(),
  data: z.unknown(),
  ts: z.iso.datetime(),
});
export type WsEvent = z.infer<typeof WsEventSchema>;
