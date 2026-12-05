import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import type { Redis } from "ioredis";
import type { Env } from "@arb/config";
import type { Db } from "@arb/db";
import { stringifyJson } from "@arb/shared";
import { JwtService } from "./auth/jwt";
import { registerPrincipalResolver } from "./auth/principal";
import { RefreshStore } from "./auth/refresh";
import type { AppDeps } from "./context";
import { AppError } from "./errors";
import { defaultHealthDeps, type HealthDeps } from "./health";
import { registerAudit } from "./plugins/audit";
import { registerRequestTracing } from "./plugins/tracing";
import { accountRoutes } from "./routes/account";
import { adminRoutes } from "./routes/admin";
import { authRoutes } from "./routes/auth";
import { executeRoutes } from "./routes/execute";
import { opportunityRoutes } from "./routes/opportunities";
import { referenceRoutes } from "./routes/reference";
import { strategyRoutes } from "./routes/strategies";
import { systemRoutes } from "./routes/system";
import { tradeRoutes } from "./routes/trades";
import { type ChainResolver, chainResolverFromEnv } from "@arb/execution";
import { type Gateway, registerGateway } from "./ws/gateway";

export interface BuildAppOptions {
  env: Env;
  healthDeps?: HealthDeps;
  logger?: boolean;
  db?: Db | undefined;
  /** Commands (nonces, refresh tokens, kill switches, rate limits, publishing). */
  redis?: Redis;
  /** Dedicated pub/sub connection for the WS gateway (omit to disable /ws). */
  subscriber?: Redis;
  chains?: ChainResolver;
  executionQueue?: AppDeps["executionQueue"];
  /** false disables rate limiting (unit tests without Redis). */
  rateLimit?: { max: number; timeWindow: string } | false;
}

declare module "fastify" {
  interface FastifyInstance {
    deps: AppDeps;
    gateway: Gateway | null;
  }
}

/** Prisma connection-class errors: unreachable (P1001), timed out (P1002), closed (P1017), pool timeout (P2024). */
const DB_UNAVAILABLE_CODES = new Set(["P1001", "P1002", "P1017", "P2024"]);
export function isDatabaseUnavailable(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof err.code === "string" &&
    DB_UNAVAILABLE_CODES.has(err.code)
  );
}

export async function buildApp(o: BuildAppOptions): Promise<FastifyInstance> {
  const { env, healthDeps = defaultHealthDeps, logger = true } = o;
  const app = Fastify({
    logger: logger
      ? {
          level: env.LOG_LEVEL,
          redact: [
            "req.headers.authorization",
            "req.headers.cookie",
            'req.headers["x-api-key"]',
            "req.query.access_token",
          ],
          ...(env.NODE_ENV === "development"
            ? { transport: { target: "pino-pretty", options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" } } }
            : {}),
        }
      : false,
    genReqId: () => crypto.randomUUID(),
    requestIdHeader: "x-request-id",
    trustProxy: env.APP_ENV === "production" || env.APP_ENV === "staging",
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Rule 1 / ADR-011: bigint is always serialized as a decimal string (routes without a response schema).
  app.setReplySerializer((payload) => stringifyJson(payload));
  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
    // P7.5: the API serves JSON only, so nothing may load or frame from it. /docs (Swagger UI) needs its
    // own scripts and styles and is left to helmet's defaults minus CSP.
    if (!req.url.startsWith("/docs")) {
      reply.header(
        "content-security-policy",
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
    }
  });

  // Set before any plugin is registered: Fastify error handlers are inherited at registration time.
  app.setErrorHandler<FastifyError | AppError>((err, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "request validation failed",
          requestId: req.id,
          details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
        },
      });
    }
    // P7.6: the database being unreachable is transient (failover, restart): 503 tells clients to retry.
    if (isDatabaseUnavailable(err)) {
      req.log.warn({ code: (err as { code?: unknown }).code }, "database unavailable"); // oxlint-disable-line typescript/no-unsafe-type-assertion -- reading an optional field for the log
      return reply.code(503).send({
        error: {
          code: "DATABASE_UNAVAILABLE",
          message: "database temporarily unavailable, retry shortly",
          requestId: req.id,
        },
      });
    }
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500 && !(err instanceof AppError)) req.log.error(err);
    return reply.code(status).send({
      error: {
        code: err.code ?? (status === 429 ? "RATE_LIMITED" : "INTERNAL"),
        message: status >= 500 && !(err instanceof AppError) ? "Internal error" : err.message,
        requestId: req.id,
        ...(err instanceof AppError && err.details !== undefined ? { details: err.details } : {}),
      },
    });
  });
  const jwt = new JwtService(env.JWT_SECRET, env.JWT_ACCESS_TTL_SECONDS, env.JWT_SECRET_PREVIOUS);
  if (jwt.ephemeral)
    app.log.warn("JWT_SECRET not set: using a random per-process key (sessions end on restart; dev/test only)");
  if (!o.redis) throw new Error("buildApp needs a Redis connection");
  const deps: AppDeps = {
    env,
    db: o.db,
    redis: o.redis,
    jwt,
    refresh: new RefreshStore(o.redis, env.REFRESH_TTL_SECONDS),
    chains: o.chains ?? chainResolverFromEnv(),
    executionQueue: o.executionQueue,
  };
  app.decorate("deps", deps);

  await app.register(helmet, { contentSecurityPolicy: false }); // API only; /docs needs inline assets
  await app.register(cors, { origin: env.CORS_ORIGINS, credentials: true });
  await app.register(cookie);
  registerRequestTracing(app);
  registerPrincipalResolver(app, { jwt, db: o.db });
  // After the principal resolver (registration order = hook order): limits key on the user when known.
  await app.register(rateLimit, {
    global: o.rateLimit !== false,
    max: o.rateLimit === false ? 1_000_000 : (o.rateLimit?.max ?? 300),
    timeWindow: o.rateLimit === false ? "1 minute" : (o.rateLimit?.timeWindow ?? "1 minute"),
    ...(o.rateLimit === false ? {} : { redis: o.redis }),
    nameSpace: "ratelimit:",
    // P7.6: if Redis is down, serve the request rather than turn every endpoint into a 500 (fail open:
    // availability over throttling during an outage; auth, scopes and per-route checks still apply).
    skipOnError: true,
    keyGenerator: (req) => (req.principal ? `u:${req.principal.userId}` : `ip:${req.ip}`),
    errorResponseBuilder: (req, ctx) => ({
      statusCode: 429,
      error: { code: "RATE_LIMITED", message: `rate limit exceeded, retry in ${ctx.after}`, requestId: req.id },
    }),
  });
  registerAudit(app, o.db);

  await app.register(swagger, {
    openapi: {
      info: {
        title: "Artha API",
        version: "1.0.0",
        description:
          "REST v1 (BUILD_PLAN §16). Amounts are decimal strings in base units; USD values are decimal strings. Errors: { error: { code, message, requestId } }.",
      },
      tags: [
        "system",
        "auth",
        "reference",
        "opportunities",
        "execution",
        "trades",
        "strategies",
        "account",
        "admin",
      ].map((name) => ({ name })),
      components: {
        securitySchemes: {
          bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
          apiKey: { type: "apiKey", in: "header", name: "X-API-Key" },
        },
      },
      security: [{ bearer: [] }, { apiKey: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  const startedAt = Date.now();
  await app.register(
    async (api) => {
      await api.register(systemRoutes, { env, healthDeps, startedAt });
      await api.register(authRoutes, { deps });
      await api.register(referenceRoutes, { deps });
      await api.register(opportunityRoutes, { deps });
      await api.register(executeRoutes, { deps });
      await api.register(tradeRoutes, { deps });
      await api.register(strategyRoutes, { deps });
      await api.register(accountRoutes, { deps });
      await api.register(adminRoutes, { deps });
    },
    { prefix: "/api/v1" },
  );

  app.decorate("gateway", null);
  if (o.subscriber) {
    await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
    const gw = await registerGateway(app, { jwt, db: o.db, subscriber: o.subscriber });
    app.gateway = gw;
    app.addHook("onClose", async () => gw.close());
  }

  app.setNotFoundHandler((req, reply) =>
    reply
      .code(404)
      .send({ error: { code: "NOT_FOUND", message: `Route ${req.method} ${req.url} not found`, requestId: req.id } }),
  );
  return app;
}
