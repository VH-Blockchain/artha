import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { getAddress, isHex } from "viem";
import { arbExecutorAbi } from "@arb/contracts-sdk";
import { attachTransaction, getTrade, listTrades } from "@arb/db";
import { AttachTxRequestSchema, page, TradeQuerySchema, TradeSchema } from "@arb/shared";
import { principalOf, requireAuth } from "../auth/principal";
import { type AppDeps, needDb } from "../context";
import { conflict, forbidden, jsonSafe, notFound, unavailable } from "../errors";
import { publishEvent } from "@arb/execution";

/** Trades & transactions (P5.7–P5.8). PATCH attaches the hash the user's wallet broadcast. */
export const tradeRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (base, { deps }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();
  const IdParams = z.object({ id: z.uuid() });

  app.get(
    "/trades",
    {
      preHandler: requireAuth("read"),
      schema: {
        tags: ["trades"],
        summary: "Your trades",
        querystring: TradeQuerySchema,
        response: { 200: page(TradeSchema) },
      },
    },
    async (req) => jsonSafe(await listTrades(needDb(deps), principalOf(req).userId, req.query)),
  );

  app.get(
    "/trades/:id",
    {
      preHandler: requireAuth("read"),
      schema: {
        tags: ["trades"],
        summary: "Trade with its transactions and realized profit",
        params: IdParams,
        response: { 200: TradeSchema },
      },
    },
    async (req) => {
      const t = await getTrade(needDb(deps), principalOf(req).userId, req.params.id);
      if (!t) throw notFound("trade");
      return jsonSafe(t);
    },
  );

  app.patch(
    "/trades/:id",
    {
      preHandler: requireAuth("simulate"),
      schema: {
        tags: ["trades"],
        summary: "Attach the tx hash after the wallet signed",
        params: IdParams,
        body: AttachTxRequestSchema,
        response: { 200: TradeSchema },
      },
    },
    async (req) => {
      const db = needDb(deps);
      const p = principalOf(req);
      const exec = await db.tradeExecution.findFirst({
        where: { id: req.params.id, userId: p.userId },
        select: { status: true, opportunity: { select: { networkId: true } } },
      });
      if (!exec) throw notFound("trade");
      if (exec.status !== "PENDING_SIGNATURE") throw conflict("TRADE_NOT_PENDING", `trade is ${exec.status}`);
      const chainId = exec.opportunity.networkId;
      const chain = deps.chains(chainId);
      if (!chain) throw unavailable("CHAIN_UNAVAILABLE", `no RPC configured for chain ${chainId}`);

      // The tx must exist, come from the caller's wallet and target an executor the caller owns.
      const hash = req.body.txHash;
      if (!isHex(hash)) throw conflict("VALIDATION_ERROR", "txHash must be hex");
      let tx = null;
      for (let attempt = 0; attempt < 5 && !tx; attempt++) {
        // oxlint-disable-next-line no-await-in-loop -- short retry while the tx propagates
        tx = await chain.client.getTransaction({ hash }).catch(() => null);
        // oxlint-disable-next-line no-await-in-loop -- see above
        if (!tx && attempt < 4) await new Promise((r) => setTimeout(r, 1_000));
      }
      if (!tx || !tx.to) throw conflict("TX_NOT_FOUND", "transaction not visible on the network yet; retry shortly");
      if (getAddress(tx.from) !== getAddress(p.address)) throw forbidden("transaction was not sent by your wallet");
      const owner = await chain.client
        .readContract({ address: tx.to, abi: arbExecutorAbi, functionName: "owner" })
        .catch(() => null);
      if (typeof owner !== "string" || getAddress(owner) !== getAddress(p.address)) {
        throw forbidden("transaction does not target an ArbExecutor you own");
      }
      const view = await attachTransaction(db, p.userId, req.params.id, {
        networkId: chainId,
        hash,
        from: tx.from,
        to: tx.to,
        nonce: BigInt(tx.nonce),
        gasLimit: tx.gas,
        via: "PUBLIC",
      });
      if (!view) throw conflict("TRADE_NOT_PENDING", "trade changed concurrently");
      await publishEvent(deps.redis, `executions:${p.userId}`, "execution.update", {
        id: view.id,
        status: view.status,
        txHash: hash,
      });
      return jsonSafe(view);
    },
  );
};
