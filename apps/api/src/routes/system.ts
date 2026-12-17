import type { FastifyPluginAsync } from "fastify";
import type { Env } from "@arb/config";
import { executorFactoryFor, networks, rpcUrlsFor } from "@arb/config";
import { NetworkSchema } from "@arb/shared";
import { z } from "zod";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { checkHealth, type HealthDeps } from "../health";

export interface SystemRoutesOpts {
  env: Env;
  healthDeps: HealthDeps;
  startedAt: number;
}

export const systemRoutes: FastifyPluginAsync<SystemRoutesOpts> = async (app, { env, healthDeps, startedAt }) => {
  app.get(
    "/health",
    { schema: { tags: ["system"], summary: "Liveness and dependency status (Postgres, Redis, worker, RPC)" } },
    async (_req, reply) => {
      const report = await checkHealth(env, healthDeps, startedAt);
      return reply.code(report.status === "ok" ? 200 : 503).send(report);
    },
  );

  // Public operator address: OPERATOR_ADDRESS, or (dev) derived from the dev-only key. Never the key itself.
  const operatorAddress =
    env.OPERATOR_ADDRESS ??
    (env.OPERATOR_PRIVATE_KEY ? privateKeyToAccount(env.OPERATOR_PRIVATE_KEY as Hex).address : null); // oxlint-disable-line typescript/no-unsafe-type-assertion -- env schema validated the key format
  app.get(
    "/networks",
    {
      schema: {
        tags: ["reference"],
        summary: "Networks the platform runs on (verified, RPC configured) + our deployments and the operator address",
        response: { 200: z.object({ items: z.array(NetworkSchema) }) },
      },
    },
    async () => ({
      // Only the chains the platform runs on: verified (or a local E2E fixture) with RPC_URLS_<chainId> set,
      // the same rule the worker uses to pick the chains it scans.
      items: [...networks.values()]
        .filter((n) => (n.verified || n.isLocal) && rpcUrlsFor(n.chainId).length > 0)
        .map((n) => ({
          chainId: n.chainId,
          key: n.key,
          name: n.name,
          nativeToken: n.nativeToken.symbol,
          isTestnet: n.isTestnet,
          isLocal: n.isLocal,
          verified: n.verified,
          dexCount: n.dexes.length,
          flashLoanProviders: n.flashLoanProviders.map((f) => f.key),
          explorerUrl: n.explorerUrl,
          blockTimeMs: n.blockTimeMs,
          wrappedNative: n.wrappedNative,
          executorFactory: executorFactoryFor(n.chainId) ?? null,
          operatorAddress,
        })),
    }),
  );
};
