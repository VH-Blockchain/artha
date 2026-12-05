/**
 * Domain enums shared by API, workers and UI. Values match docs/architecture.md (D7, D8)
 * and the Prisma enums added in P1.5.
 */
// Object.values loses the literal types; the cast is exact for these `as const` string maps.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const values = <T extends Record<string, string>>(o: T) => Object.values(o) as Array<T[keyof T]>;

/** Rule 3: every profit figure carries its kind. */
export const ResultKind = {
  ESTIMATED: "ESTIMATED",
  SIMULATED: "SIMULATED",
  REALIZED: "REALIZED",
  DEMO: "DEMO",
} as const;
export type ResultKind = (typeof ResultKind)[keyof typeof ResultKind];

export const ExecutionMode = { MANUAL: "MANUAL", SEMI_AUTO: "SEMI_AUTO", AUTOMATED: "AUTOMATED" } as const;
export type ExecutionMode = (typeof ExecutionMode)[keyof typeof ExecutionMode];

/** docs/ux/capital-modes.md §2 */
export const FundingMode = {
  USER: "USER",
  INTERNAL: "INTERNAL",
  FLASH_BALANCER: "FLASH_BALANCER",
  FLASH_AAVE: "FLASH_AAVE",
} as const;
export type FundingMode = (typeof FundingMode)[keyof typeof FundingMode];

/** docs/architecture.md D7 */
export const OpportunityStatus = {
  ACTIVE: "ACTIVE",
  EXECUTING: "EXECUTING",
  EXECUTED: "EXECUTED",
  EXPIRED: "EXPIRED",
  INVALIDATED: "INVALIDATED",
} as const;
export type OpportunityStatus = (typeof OpportunityStatus)[keyof typeof OpportunityStatus];

/** docs/architecture.md D8 */
export const ExecutionStatus = {
  PENDING_SIGNATURE: "PENDING_SIGNATURE",
  SUBMITTED: "SUBMITTED",
  CONFIRMED: "CONFIRMED",
  REVERTED: "REVERTED",
  DROPPED: "DROPPED",
  FAILED: "FAILED",
} as const;
export type ExecutionStatus = (typeof ExecutionStatus)[keyof typeof ExecutionStatus];

export const OpportunityType = { SIMPLE: "SIMPLE", TRIANGULAR: "TRIANGULAR", MULTI_HOP: "MULTI_HOP" } as const;
export type OpportunityType = (typeof OpportunityType)[keyof typeof OpportunityType];

export const DexType = {
  UNISWAP_V2: "UNISWAP_V2",
  UNISWAP_V3: "UNISWAP_V3",
  CURVE: "CURVE",
  BALANCER: "BALANCER",
} as const;
export type DexType = (typeof DexType)[keyof typeof DexType];

export const PoolType = {
  CONSTANT_PRODUCT: "CONSTANT_PRODUCT",
  CONCENTRATED_LIQUIDITY: "CONCENTRATED_LIQUIDITY",
  STABLE: "STABLE",
  WEIGHTED: "WEIGHTED",
} as const;
export type PoolType = (typeof PoolType)[keyof typeof PoolType];

export const AppEnv = {
  development: "development",
  test: "test",
  staging: "staging",
  production: "production",
} as const;
export type AppEnv = (typeof AppEnv)[keyof typeof AppEnv];

export const enumValues = {
  ResultKind: values(ResultKind),
  ExecutionMode: values(ExecutionMode),
  FundingMode: values(FundingMode),
  OpportunityStatus: values(OpportunityStatus),
  ExecutionStatus: values(ExecutionStatus),
  OpportunityType: values(OpportunityType),
  DexType: values(DexType),
  PoolType: values(PoolType),
  AppEnv: values(AppEnv),
};
