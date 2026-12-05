import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { getAddress } from "viem";
import { getOpportunityDetail, queryOpportunities } from "@arb/db";
import {
  OpportunityDetailSchema,
  OpportunityQuerySchema,
  OpportunitySummarySchema,
  page,
  SimulateRequestSchema,
  SimulationResultSchema,
} from "@arb/shared";
import { optionalAuth, principalOf, requireAuth } from "../auth/principal";
import { type AppDeps, needDb } from "../context";
import { jsonSafe, notFound } from "../errors";
import { simulateOpportunity } from "@arb/execution";

/** Opportunities (P5.5–P5.6). Demo rows only appear when DEMO_MODE is on (ADR-015), always flagged isDemo. */
export const opportunityRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (base, { deps }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();
  const IdParams = z.object({ id: z.uuid() });

  app.get(
    "/opportunities",
    {
      preHandler: optionalAuth,
      schema: {
        tags: ["opportunities"],
        summary: "List opportunities",
        querystring: OpportunityQuerySchema,
        response: { 200: page(OpportunitySummarySchema) },
      },
    },
    async (req) => {
      const r = await queryOpportunities(needDb(deps), { ...req.query, includeDemo: deps.env.DEMO_MODE });
      return jsonSafe(r);
    },
  );

  app.get(
    "/opportunities/:id",
    {
      preHandler: optionalAuth,
      schema: {
        tags: ["opportunities"],
        summary: "Opportunity with route and profit breakdown",
        params: IdParams,
        response: { 200: OpportunityDetailSchema },
      },
    },
    async (req) => {
      const o = await getOpportunityDetail(needDb(deps), req.params.id);
      if (!o || (o.isDemo && !deps.env.DEMO_MODE)) throw notFound("opportunity");
      return jsonSafe(o);
    },
  );

  app.post(
    "/opportunities/:id/simulate",
    {
      preHandler: requireAuth("simulate"),
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        tags: ["opportunities"],
        summary: "Re-simulate at the latest block (exact + eth_call) and return a ready-to-sign tx",
        params: IdParams,
        body: SimulateRequestSchema,
        response: { 200: SimulationResultSchema },
      },
    },
    async (req) => {
      const p = principalOf(req);
      const out = await simulateOpportunity(
        { db: needDb(deps), redis: deps.redis, chains: deps.chains },
        {
          opportunityId: req.params.id,
          userAddress: getAddress(p.address),
          fundingMode: req.body.fundingMode,
          amountIn: req.body.amountIn === undefined ? undefined : BigInt(req.body.amountIn),
          maxSlippageBps: req.body.maxSlippageBps,
          executorAddress: req.body.executorAddress ? getAddress(req.body.executorAddress) : undefined,
          minNetProfitUsd: req.body.minNetProfitUsd,
        },
      );
      return out.result;
    },
  );
};
