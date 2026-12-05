import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { listDexes, listPools, listTokens } from "@arb/db";
import { DexSchema, page, PoolSchema, ReferenceQuerySchema, TokenSchema } from "@arb/shared";
import { optionalAuth } from "../auth/principal";
import { type AppDeps, needDb } from "../context";

/** Reference data (P5.4): DB-backed, cursor-paginated, filterable by chain / dex / token. */
export const referenceRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (base, { deps }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();
  const common = { preHandler: optionalAuth };

  app.get(
    "/dexs",
    {
      ...common,
      schema: {
        tags: ["reference"],
        summary: "DEXes",
        querystring: ReferenceQuerySchema,
        response: { 200: page(DexSchema) },
      },
    },
    async (req) => {
      const r = await listDexes(needDb(deps), req.query);
      return {
        items: r.items.map((d) => ({
          id: d.id,
          chainId: d.networkId,
          key: d.key,
          type: d.type,
          factory: d.factory,
          router: d.router,
          quoter: d.quoter,
          isActive: d.isActive,
        })),
        nextCursor: r.nextCursor,
      };
    },
  );

  app.get(
    "/tokens",
    {
      ...common,
      schema: {
        tags: ["reference"],
        summary: "Tokens (allowlist + risk flags)",
        querystring: ReferenceQuerySchema,
        response: { 200: page(TokenSchema) },
      },
    },
    async (req) => {
      const r = await listTokens(needDb(deps), req.query);
      return {
        items: r.items.map((t) => ({
          id: t.id,
          chainId: t.networkId,
          address: t.address,
          symbol: t.symbol,
          decimals: t.decimals,
          isAllowlisted: t.isAllowlisted,
          riskFlags: t.riskFlags,
        })),
        nextCursor: r.nextCursor,
      };
    },
  );

  app.get(
    "/pools",
    {
      ...common,
      schema: {
        tags: ["reference"],
        summary: "Indexed pools",
        querystring: ReferenceQuerySchema,
        response: { 200: page(PoolSchema) },
      },
    },
    async (req) => {
      const r = await listPools(needDb(deps), req.query);
      return {
        items: r.items.map((p) => ({
          id: p.id,
          chainId: p.networkId,
          address: p.address,
          dex: p.dex.key,
          type: p.poolType,
          token0: p.token0,
          token1: p.token1,
          feeBps: p.feeBps,
          feePips: p.feePips,
          isValidated: p.isValidated,
        })),
        nextCursor: r.nextCursor,
      };
    },
  );
};
