-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('USER', 'ADMIN');

-- CreateEnum
CREATE TYPE "ChainFamily" AS ENUM ('EVM');

-- CreateEnum
CREATE TYPE "DexType" AS ENUM ('UNISWAP_V2', 'UNISWAP_V3', 'CURVE', 'BALANCER');

-- CreateEnum
CREATE TYPE "PoolType" AS ENUM ('CONSTANT_PRODUCT', 'CONCENTRATED_LIQUIDITY', 'STABLE', 'WEIGHTED');

-- CreateEnum
CREATE TYPE "OpportunityType" AS ENUM ('SIMPLE', 'TRIANGULAR', 'MULTI_HOP');

-- CreateEnum
CREATE TYPE "OpportunityStatus" AS ENUM ('ACTIVE', 'EXECUTING', 'EXECUTED', 'EXPIRED', 'INVALIDATED');

-- CreateEnum
CREATE TYPE "ResultKind" AS ENUM ('ESTIMATED', 'SIMULATED', 'REALIZED', 'DEMO');

-- CreateEnum
CREATE TYPE "ExecutionMode" AS ENUM ('MANUAL', 'SEMI_AUTO', 'AUTOMATED');

-- CreateEnum
CREATE TYPE "FundingMode" AS ENUM ('USER', 'INTERNAL', 'FLASH_BALANCER', 'FLASH_AAVE');

-- CreateEnum
CREATE TYPE "ExecutionStatus" AS ENUM ('PENDING_SIGNATURE', 'SUBMITTED', 'CONFIRMED', 'REVERTED', 'DROPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "StrategyStatus" AS ENUM ('ACTIVE', 'PAUSED', 'STOPPED');

-- CreateEnum
CREATE TYPE "TxStatus" AS ENUM ('PENDING', 'CONFIRMED', 'REVERTED', 'DROPPED');

-- CreateEnum
CREATE TYPE "SubmittedVia" AS ENUM ('PUBLIC', 'PRIVATE');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('USER', 'SYSTEM', 'ADMIN');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'USER',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallets" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "address" VARCHAR(42) NOT NULL,
    "chainFamily" "ChainFamily" NOT NULL DEFAULT 'EVM',
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "networks" (
    "id" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nativeSymbol" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "config" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "networks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tokens" (
    "id" UUID NOT NULL,
    "networkId" INTEGER NOT NULL,
    "address" VARCHAR(42) NOT NULL,
    "symbol" TEXT NOT NULL,
    "decimals" INTEGER NOT NULL,
    "isAllowlisted" BOOLEAN NOT NULL DEFAULT false,
    "riskFlags" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dexes" (
    "id" UUID NOT NULL,
    "networkId" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "type" "DexType" NOT NULL,
    "factory" VARCHAR(42) NOT NULL,
    "router" VARCHAR(42),
    "quoter" VARCHAR(42),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dexes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pools" (
    "id" UUID NOT NULL,
    "dexId" UUID NOT NULL,
    "networkId" INTEGER NOT NULL,
    "address" VARCHAR(42) NOT NULL,
    "token0Id" UUID NOT NULL,
    "token1Id" UUID NOT NULL,
    "feeBps" INTEGER NOT NULL,
    "feePips" INTEGER,
    "poolType" "PoolType" NOT NULL,
    "isValidated" BOOLEAN NOT NULL DEFAULT false,
    "createdBlock" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pools_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pool_snapshots" (
    "id" UUID NOT NULL,
    "poolId" UUID NOT NULL,
    "blockNumber" BIGINT NOT NULL,
    "reserve0" DECIMAL(78,0),
    "reserve1" DECIMAL(78,0),
    "sqrtPriceX96" DECIMAL(78,0),
    "liquidity" DECIMAL(78,0),
    "tick" INTEGER,
    "liquidityUsd" DECIMAL(38,18),
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pool_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gas_estimates" (
    "id" UUID NOT NULL,
    "networkId" INTEGER NOT NULL,
    "baseFee" DECIMAL(78,0) NOT NULL,
    "priorityFee" DECIMAL(78,0) NOT NULL,
    "l1FeeEstimate" DECIMAL(78,0),
    "blockNumber" BIGINT NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gas_estimates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "arbitrage_opportunities" (
    "id" UUID NOT NULL,
    "networkId" INTEGER NOT NULL,
    "type" "OpportunityType" NOT NULL,
    "startTokenId" UUID NOT NULL,
    "amountIn" DECIMAL(78,0) NOT NULL,
    "expectedOut" DECIMAL(78,0) NOT NULL,
    "grossProfit" DECIMAL(78,0) NOT NULL,
    "gasCostNative" DECIMAL(78,0) NOT NULL,
    "gasCostUsd" DECIMAL(38,18),
    "flashLoanFee" DECIMAL(78,0) NOT NULL DEFAULT 0,
    "netProfit" DECIMAL(78,0) NOT NULL,
    "netProfitUsd" DECIMAL(38,18),
    "profitBps" INTEGER NOT NULL,
    "slippageBps" INTEGER NOT NULL,
    "priceImpactBps" INTEGER NOT NULL,
    "riskScore" INTEGER NOT NULL,
    "breakdown" JSONB NOT NULL,
    "blockNumber" BIGINT NOT NULL,
    "status" "OpportunityStatus" NOT NULL DEFAULT 'ACTIVE',
    "resultKind" "ResultKind" NOT NULL DEFAULT 'ESTIMATED',
    "isDemo" BOOLEAN NOT NULL DEFAULT false,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "arbitrage_opportunities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "arbitrage_routes" (
    "id" UUID NOT NULL,
    "opportunityId" UUID NOT NULL,
    "hopIndex" INTEGER NOT NULL,
    "poolId" UUID NOT NULL,
    "dexId" UUID NOT NULL,
    "tokenInId" UUID NOT NULL,
    "tokenOutId" UUID NOT NULL,
    "amountIn" DECIMAL(78,0) NOT NULL,
    "expectedOut" DECIMAL(78,0) NOT NULL,
    "minOut" DECIMAL(78,0) NOT NULL,
    "feeBps" INTEGER NOT NULL,

    CONSTRAINT "arbitrage_routes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trading_strategies" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "mode" "ExecutionMode" NOT NULL,
    "status" "StrategyStatus" NOT NULL DEFAULT 'PAUSED',
    "executorAddress" VARCHAR(42),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trading_strategies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "strategy_configurations" (
    "id" UUID NOT NULL,
    "strategyId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "minNetProfitUsd" DECIMAL(38,18) NOT NULL,
    "maxTradeSize" DECIMAL(78,0) NOT NULL,
    "maxGasPriceWei" DECIMAL(78,0) NOT NULL,
    "maxGasSpendDaily" DECIMAL(78,0) NOT NULL,
    "maxSlippageBps" INTEGER NOT NULL,
    "dailySpendLimitUsd" DECIMAL(38,18) NOT NULL,
    "allowedTokens" TEXT[],
    "allowedDexes" TEXT[],
    "allowedNetworks" INTEGER[],
    "useFlashLoan" BOOLEAN NOT NULL DEFAULT true,
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "strategy_configurations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trade_executions" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "strategyId" UUID,
    "opportunityId" UUID NOT NULL,
    "mode" "ExecutionMode" NOT NULL,
    "fundingMode" "FundingMode" NOT NULL,
    "status" "ExecutionStatus" NOT NULL DEFAULT 'PENDING_SIGNATURE',
    "simulatedOut" DECIMAL(78,0),
    "simulatedProfit" DECIMAL(78,0),
    "errorReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trade_executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transactions" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "networkId" INTEGER NOT NULL,
    "hash" VARCHAR(66) NOT NULL,
    "from" VARCHAR(42) NOT NULL,
    "to" VARCHAR(42) NOT NULL,
    "nonce" BIGINT NOT NULL,
    "gasLimit" DECIMAL(78,0) NOT NULL,
    "gasUsed" DECIMAL(78,0),
    "effectiveGasPrice" DECIMAL(78,0),
    "l1Fee" DECIMAL(78,0),
    "blockNumber" BIGINT,
    "status" "TxStatus" NOT NULL DEFAULT 'PENDING',
    "submittedVia" "SubmittedVia" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transaction_logs" (
    "id" UUID NOT NULL,
    "transactionId" UUID NOT NULL,
    "logIndex" INTEGER NOT NULL,
    "eventName" TEXT NOT NULL,
    "decoded" JSONB NOT NULL,

    CONSTRAINT "transaction_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "profit_records" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "resultKind" "ResultKind" NOT NULL DEFAULT 'REALIZED',
    "amountIn" DECIMAL(78,0) NOT NULL,
    "amountOut" DECIMAL(78,0) NOT NULL,
    "gasCostNative" DECIMAL(78,0) NOT NULL,
    "gasCostUsd" DECIMAL(38,18),
    "flashLoanFee" DECIMAL(78,0) NOT NULL DEFAULT 0,
    "netProfit" DECIMAL(78,0) NOT NULL,
    "netProfitUsd" DECIMAL(38,18),
    "priceSource" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profit_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_keys" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "keyHash" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "scopes" TEXT[],
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "actorType" "ActorType" NOT NULL,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT,
    "before" JSONB,
    "after" JSONB,
    "ip" TEXT,
    "requestId" TEXT,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "wallets_address_key" ON "wallets"("address");

-- CreateIndex
CREATE INDEX "wallets_userId_idx" ON "wallets"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "networks_key_key" ON "networks"("key");

-- CreateIndex
CREATE UNIQUE INDEX "tokens_networkId_address_key" ON "tokens"("networkId", "address");

-- CreateIndex
CREATE UNIQUE INDEX "dexes_networkId_key_key" ON "dexes"("networkId", "key");

-- CreateIndex
CREATE INDEX "pools_token0Id_token1Id_idx" ON "pools"("token0Id", "token1Id");

-- CreateIndex
CREATE UNIQUE INDEX "pools_networkId_address_key" ON "pools"("networkId", "address");

-- CreateIndex
CREATE INDEX "pool_snapshots_poolId_blockNumber_idx" ON "pool_snapshots"("poolId", "blockNumber" DESC);

-- CreateIndex
CREATE INDEX "gas_estimates_networkId_ts_idx" ON "gas_estimates"("networkId", "ts");

-- CreateIndex
CREATE INDEX "arbitrage_opportunities_networkId_status_netProfitUsd_idx" ON "arbitrage_opportunities"("networkId", "status", "netProfitUsd" DESC);

-- CreateIndex
CREATE INDEX "arbitrage_opportunities_detectedAt_idx" ON "arbitrage_opportunities"("detectedAt");

-- CreateIndex
CREATE UNIQUE INDEX "arbitrage_routes_opportunityId_hopIndex_key" ON "arbitrage_routes"("opportunityId", "hopIndex");

-- CreateIndex
CREATE INDEX "trading_strategies_userId_status_idx" ON "trading_strategies"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "strategy_configurations_strategyId_version_key" ON "strategy_configurations"("strategyId", "version");

-- CreateIndex
CREATE INDEX "trade_executions_userId_createdAt_idx" ON "trade_executions"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "transactions_executionId_idx" ON "transactions"("executionId");

-- CreateIndex
CREATE UNIQUE INDEX "transactions_networkId_hash_key" ON "transactions"("networkId", "hash");

-- CreateIndex
CREATE UNIQUE INDEX "transaction_logs_transactionId_logIndex_key" ON "transaction_logs"("transactionId", "logIndex");

-- CreateIndex
CREATE UNIQUE INDEX "profit_records_executionId_key" ON "profit_records"("executionId");

-- CreateIndex
CREATE INDEX "notifications_userId_readAt_idx" ON "notifications"("userId", "readAt");

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_keyHash_key" ON "api_keys"("keyHash");

-- CreateIndex
CREATE INDEX "api_keys_userId_idx" ON "api_keys"("userId");

-- CreateIndex
CREATE INDEX "audit_logs_entity_entityId_idx" ON "audit_logs"("entity", "entityId");

-- CreateIndex
CREATE INDEX "audit_logs_ts_idx" ON "audit_logs"("ts");

-- AddForeignKey
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tokens" ADD CONSTRAINT "tokens_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "networks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dexes" ADD CONSTRAINT "dexes_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "networks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pools" ADD CONSTRAINT "pools_dexId_fkey" FOREIGN KEY ("dexId") REFERENCES "dexes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pools" ADD CONSTRAINT "pools_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "networks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pools" ADD CONSTRAINT "pools_token0Id_fkey" FOREIGN KEY ("token0Id") REFERENCES "tokens"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pools" ADD CONSTRAINT "pools_token1Id_fkey" FOREIGN KEY ("token1Id") REFERENCES "tokens"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pool_snapshots" ADD CONSTRAINT "pool_snapshots_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "pools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gas_estimates" ADD CONSTRAINT "gas_estimates_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "networks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arbitrage_opportunities" ADD CONSTRAINT "arbitrage_opportunities_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "networks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arbitrage_opportunities" ADD CONSTRAINT "arbitrage_opportunities_startTokenId_fkey" FOREIGN KEY ("startTokenId") REFERENCES "tokens"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arbitrage_routes" ADD CONSTRAINT "arbitrage_routes_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "arbitrage_opportunities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arbitrage_routes" ADD CONSTRAINT "arbitrage_routes_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "pools"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arbitrage_routes" ADD CONSTRAINT "arbitrage_routes_dexId_fkey" FOREIGN KEY ("dexId") REFERENCES "dexes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arbitrage_routes" ADD CONSTRAINT "arbitrage_routes_tokenInId_fkey" FOREIGN KEY ("tokenInId") REFERENCES "tokens"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arbitrage_routes" ADD CONSTRAINT "arbitrage_routes_tokenOutId_fkey" FOREIGN KEY ("tokenOutId") REFERENCES "tokens"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trading_strategies" ADD CONSTRAINT "trading_strategies_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "strategy_configurations" ADD CONSTRAINT "strategy_configurations_strategyId_fkey" FOREIGN KEY ("strategyId") REFERENCES "trading_strategies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trade_executions" ADD CONSTRAINT "trade_executions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trade_executions" ADD CONSTRAINT "trade_executions_strategyId_fkey" FOREIGN KEY ("strategyId") REFERENCES "trading_strategies"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trade_executions" ADD CONSTRAINT "trade_executions_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "arbitrage_opportunities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "trade_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "networks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transaction_logs" ADD CONSTRAINT "transaction_logs_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profit_records" ADD CONSTRAINT "profit_records_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "trade_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ───────── Hand-written invariants (not expressible in the Prisma schema) ─────────

-- Golden rule 3: profit_records hold only confirmed on-chain results.
ALTER TABLE "profit_records" ADD CONSTRAINT "profit_records_realized_only" CHECK ("resultKind" = 'REALIZED');

-- ADR-015: a demo opportunity is always labeled DEMO, and a DEMO result is always a demo row.
ALTER TABLE "arbitrage_opportunities" ADD CONSTRAINT "arbitrage_opportunities_demo_consistent"
  CHECK (("isDemo" = true) = ("resultKind" = 'DEMO'));
-- Opportunities are pre-execution: never REALIZED (that lives in profit_records).
ALTER TABLE "arbitrage_opportunities" ADD CONSTRAINT "arbitrage_opportunities_not_realized"
  CHECK ("resultKind" <> 'REALIZED');

-- Golden rule 1 at the storage layer: raw amounts are non-negative integers (netProfit may be negative).
ALTER TABLE "arbitrage_opportunities" ADD CONSTRAINT "arbitrage_opportunities_amounts_nonneg"
  CHECK ("amountIn" >= 0 AND "expectedOut" >= 0 AND "gasCostNative" >= 0 AND "flashLoanFee" >= 0);

-- Addresses are stored lowercase (BUILD_PLAN §15), so equality lookups can't miss on checksum case.
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_address_lowercase" CHECK ("address" = lower("address"));
ALTER TABLE "tokens" ADD CONSTRAINT "tokens_address_lowercase" CHECK ("address" = lower("address"));
ALTER TABLE "pools" ADD CONSTRAINT "pools_address_lowercase" CHECK ("address" = lower("address"));

-- At most one current configuration per strategy (versions are immutable).
CREATE UNIQUE INDEX "strategy_configurations_one_current"
  ON "strategy_configurations" ("strategyId") WHERE "isCurrent";
