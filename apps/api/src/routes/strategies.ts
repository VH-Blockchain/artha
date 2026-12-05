import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { maxUint256 } from "viem";
import {
  createStrategy,
  getStrategy,
  listStrategies,
  setStrategyStatus,
  type StrategyConfigInput,
  updateStrategy,
} from "@arb/db";
import {
  CreateStrategyRequestSchema,
  type StrategyConfig,
  StrategySchema,
  UpdateStrategyRequestSchema,
} from "@arb/shared";
import { principalOf, requireAuth } from "../auth/principal";
import { type AppDeps, needDb } from "../context";
import { conflict, jsonSafe, notFound } from "../errors";
import { publishEvent } from "@arb/execution";
import { GLOBAL_KILL_SWITCH_KEY, getKillSwitch, userKillSwitchKey } from "@arb/execution";

/**
 * Strategies (P5.9). AUTOMATED requires every limit (validated by the shared Zod schema); MANUAL/SEMI_AUTO
 * fill unspecified limits with permissive defaults because nothing runs unattended for them. PATCH creates
 * a new config version. Stop is always allowed (emergency, D11 level 1).
 */
const MANUAL_DEFAULTS: StrategyConfigInput = {
  minNetProfitUsd: "0",
  maxTradeSize: maxUint256,
  maxGasPriceWei: maxUint256,
  maxGasSpendDaily: maxUint256,
  maxSlippageBps: 50,
  dailySpendLimitUsd: "0",
  allowedTokens: [],
  allowedDexes: [],
  allowedNetworks: [],
  useFlashLoan: true,
};

function toInput(c: Partial<StrategyConfig>, base: StrategyConfigInput): StrategyConfigInput {
  return {
    minNetProfitUsd: c.minNetProfitUsd ?? base.minNetProfitUsd,
    maxTradeSize: c.maxTradeSize === undefined ? base.maxTradeSize : BigInt(c.maxTradeSize),
    maxGasPriceWei: c.maxGasPriceWei === undefined ? base.maxGasPriceWei : BigInt(c.maxGasPriceWei),
    maxGasSpendDaily: c.maxGasSpendDaily === undefined ? base.maxGasSpendDaily : BigInt(c.maxGasSpendDaily),
    maxSlippageBps: c.maxSlippageBps ?? base.maxSlippageBps,
    dailySpendLimitUsd: c.dailySpendLimitUsd ?? base.dailySpendLimitUsd,
    allowedTokens: c.allowedTokens ?? base.allowedTokens,
    allowedDexes: c.allowedDexes ?? base.allowedDexes,
    allowedNetworks: c.allowedNetworks ?? base.allowedNetworks,
    useFlashLoan: c.useFlashLoan ?? base.useFlashLoan,
  };
}

export const strategyRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (base, { deps }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();
  const IdParams = z.object({ id: z.uuid() });
  const write = { preHandler: requireAuth("strategy:write") };

  app.get(
    "/strategies",
    {
      preHandler: requireAuth("read"),
      schema: {
        tags: ["strategies"],
        summary: "Your strategies",
        response: { 200: z.object({ items: z.array(StrategySchema) }) },
      },
    },
    async (req) => jsonSafe({ items: await listStrategies(needDb(deps), principalOf(req).userId) }),
  );

  app.get(
    "/strategies/:id",
    {
      preHandler: requireAuth("read"),
      schema: {
        tags: ["strategies"],
        summary: "One strategy (current config)",
        params: IdParams,
        response: { 200: StrategySchema },
      },
    },
    async (req) => {
      const s = await getStrategy(needDb(deps), principalOf(req).userId, req.params.id);
      if (!s) throw notFound("strategy");
      return jsonSafe(s);
    },
  );

  app.post(
    "/strategies",
    {
      ...write,
      schema: {
        tags: ["strategies"],
        summary: "Create a strategy (starts PAUSED)",
        body: CreateStrategyRequestSchema,
        response: { 201: StrategySchema },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const config = b.mode === "AUTOMATED" ? toInput(b.config, MANUAL_DEFAULTS) : toInput(b.config, MANUAL_DEFAULTS);
      const s = await createStrategy(needDb(deps), {
        userId: principalOf(req).userId,
        name: b.name,
        mode: b.mode,
        executorAddress: b.executorAddress,
        config,
      });
      return reply.code(201).send(jsonSafe(s));
    },
  );

  app.patch(
    "/strategies/:id",
    {
      ...write,
      schema: {
        tags: ["strategies"],
        summary: "Update; a config change creates a new version",
        params: IdParams,
        body: UpdateStrategyRequestSchema,
        response: { 200: StrategySchema },
      },
    },
    async (req) => {
      const db = needDb(deps);
      const userId = principalOf(req).userId;
      const cur = await getStrategy(db, userId, req.params.id);
      if (!cur) throw notFound("strategy");
      const curInput = toInput(jsonSafe(cur.config), MANUAL_DEFAULTS);
      const next = req.body.config ? toInput(req.body.config, curInput) : undefined;
      if (cur.mode === "AUTOMATED" && next && (next.allowedTokens.length === 0 || next.allowedNetworks.length === 0)) {
        throw conflict("INVALID_CONFIG", "AUTOMATED strategies must list allowed tokens and networks");
      }
      const s = await updateStrategy(db, userId, req.params.id, {
        name: req.body.name,
        executorAddress: req.body.executorAddress,
        config: next,
      });
      if (!s) throw notFound("strategy");
      return jsonSafe(s);
    },
  );

  const statusRoute = (action: "start" | "stop") =>
    app.post(
      `/strategies/:id/${action}`,
      {
        ...write,
        schema: {
          tags: ["strategies"],
          summary: action === "start" ? "Activate (checks executor and kill switches)" : "Stop (always allowed)",
          params: IdParams,
          response: { 200: StrategySchema },
        },
      },
      async (req) => {
        const db = needDb(deps);
        const userId = principalOf(req).userId;
        const s = await getStrategy(db, userId, req.params.id);
        if (!s) throw notFound("strategy");
        if (action === "start") {
          if (s.mode === "AUTOMATED" && !s.executorAddress)
            throw conflict("NO_EXECUTOR", "set executorAddress before starting an automated strategy");
          const [global, mine] = await Promise.all([
            getKillSwitch(deps.redis, GLOBAL_KILL_SWITCH_KEY),
            getKillSwitch(deps.redis, userKillSwitchKey(userId)),
          ]);
          if (s.mode === "AUTOMATED" && global.enabled) throw conflict("KILL_SWITCH", "platform kill switch is on");
          if (mine.enabled) throw conflict("USER_KILL_SWITCH", "your kill switch is on");
        }
        const status = action === "start" ? "ACTIVE" : "STOPPED";
        await setStrategyStatus(db, userId, s.id, status);
        await publishEvent(deps.redis, `strategies:${userId}`, "strategy.status", {
          id: s.id,
          status,
          reason: action === "stop" ? "user" : null,
        });
        return jsonSafe({ ...s, status });
      },
    );
  statusRoute("start");
  statusRoute("stop");
};
