import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { getAddress } from "viem";
import { createTradeExecution, getOpportunityDetail, getStrategy } from "@arb/db";
import { ExecuteRequestSchema, SimulationResultSchema, TradeSchema, TxRequestSchema } from "@arb/shared";
import { principalOf, requireAuth } from "../auth/principal";
import { type AppDeps, needDb } from "../context";
import { AppError, conflict, jsonSafe, notFound, unavailable } from "../errors";
import { executionJobId, GLOBAL_KILL_SWITCH_KEY, getKillSwitch, userKillSwitchKey } from "@arb/execution";
import { precheck } from "../services/precheck";
import { simulateOpportunity } from "@arb/execution";

/**
 * POST /arbitrage/execute (P5.7).
 *  - MANUAL / SEMI_AUTO: simulate at the latest block, record a PENDING_SIGNATURE trade and return the unsigned
 *    tx. The backend never signs for users (golden rule 6); the wallet signs and the FE attaches the hash.
 *  - AUTOMATED: static limit checks, then an idempotent job (jobId = executionJobId(opportunityId, strategyId)) for the
 *    execution worker, which re-checks everything at the latest block (P5.14–P5.15).
 */
export const executeRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (base, { deps }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();

  app.post(
    "/arbitrage/execute",
    {
      preHandler: requireAuth("simulate"),
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["execution"],
        summary: "Prepare a manual trade (unsigned tx) or queue an automated one",
        body: ExecuteRequestSchema,
        response: {
          200: z.object({
            kind: z.literal("manual"),
            trade: TradeSchema,
            txRequest: TxRequestSchema,
            simulation: SimulationResultSchema,
          }),
          202: z.object({ kind: z.literal("queued"), jobId: z.string() }),
        },
      },
    },
    async (req, reply) => {
      const db = needDb(deps);
      const p = principalOf(req);
      const b = req.body;
      const strategy = b.strategyId ? await getStrategy(db, p.userId, b.strategyId) : null;
      if (b.strategyId && !strategy) throw notFound("strategy");

      if (b.mode === "AUTOMATED") {
        if (!strategy) throw new AppError(400, "STRATEGY_REQUIRED", "automated execution needs a strategyId");
        if (b.fundingMode === "USER")
          throw conflict("MODE_NOT_ALLOWED", "automated strategies can't use your wallet directly");
        const [global, mine] = await Promise.all([
          getKillSwitch(deps.redis, GLOBAL_KILL_SWITCH_KEY),
          getKillSwitch(deps.redis, userKillSwitchKey(p.userId)),
        ]);
        if (global.enabled) throw conflict("KILL_SWITCH", `platform kill switch is on: ${global.reason ?? ""}`);
        if (mine.enabled) throw conflict("USER_KILL_SWITCH", "your kill switch is on");
        const opp = await getOpportunityDetail(db, b.opportunityId);
        if (!opp || opp.isDemo) throw notFound("opportunity");
        if (opp.status !== "ACTIVE") throw conflict("OPPORTUNITY_NOT_ACTIVE", `opportunity is ${opp.status}`);
        const failure = precheck(strategy, {
          chainId: opp.chainId,
          dexes: opp.dexes,
          netProfitUsd: opp.netProfitUsd,
          tokens: opp.route.flatMap((h) => [h.tokenIn.address, h.tokenOut.address]),
          amountIn: b.amountIn === undefined ? opp.amountIn : BigInt(b.amountIn),
        });
        if (failure) throw conflict(`RISK_${failure}`, `strategy limits refuse this opportunity: ${failure}`);
        if (!deps.executionQueue) throw unavailable("QUEUE_UNAVAILABLE", "execution queue is not configured");
        const jobId = executionJobId(b.opportunityId, strategy.id);
        await deps.executionQueue.add(
          "execute",
          {
            opportunityId: b.opportunityId,
            strategyId: strategy.id,
            userId: p.userId,
            fundingMode: b.fundingMode,
            maxSlippageBps: b.maxSlippageBps,
          },
          { jobId },
        );
        return reply.code(202).send({ kind: "queued" as const, jobId });
      }

      const executorAddress = b.executorAddress ?? strategy?.executorAddress ?? undefined;
      if (!executorAddress) throw conflict("NO_EXECUTOR", "create an ArbExecutor (one-time) or pass executorAddress");
      const out = await simulateOpportunity(
        { db, redis: deps.redis, chains: deps.chains },
        {
          opportunityId: b.opportunityId,
          userAddress: getAddress(p.address),
          fundingMode: b.fundingMode,
          amountIn: b.amountIn === undefined ? undefined : BigInt(b.amountIn),
          maxSlippageBps: b.maxSlippageBps,
          executorAddress: getAddress(executorAddress),
          minNetProfitUsd: b.minNetProfitUsd ?? strategy?.config.minNetProfitUsd,
        },
      );
      const option = out.result.fundingOptions.find((o) => o.mode === b.fundingMode);
      if (!option?.available)
        throw conflict(
          `FUNDING_${option?.reason ?? "UNAVAILABLE"}`,
          `funding mode ${b.fundingMode} is not available`,
          out.result.fundingOptions,
        );
      if (!out.result.txRequest || out.result.onchain?.ok !== true) {
        throw conflict("SIMULATION_FAILED", "the trade does not succeed at the latest block", out.result.onchain);
      }
      const trade = await createTradeExecution(db, {
        userId: p.userId,
        opportunityId: b.opportunityId,
        strategyId: strategy?.id,
        mode: b.mode,
        fundingMode: b.fundingMode,
        simulatedOut: out.amountOut,
        simulatedProfit: out.netProfit,
      });
      return {
        kind: "manual" as const,
        trade: jsonSafe(trade),
        txRequest: out.result.txRequest,
        simulation: out.result,
      };
    },
  );
};
