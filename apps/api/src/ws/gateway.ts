import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type { WebSocket } from "@fastify/websocket";
import type { Db } from "@arb/db";
import { getOpportunitySummaries } from "@arb/db";
import { stringifyJson, WsClientMessageSchema } from "@arb/shared";
import type { JwtService } from "../auth/jwt";
import { jsonSafe } from "../errors";
import { WS_REDIS_PREFIX } from "@arb/execution";

/**
 * WebSocket gateway `/ws` (P5.13).
 *  - Auth on connect: `Authorization: Bearer <jwt>` or `?access_token=<jwt>` (browsers can't set WS headers).
 *    Anonymous sockets may subscribe to public channels (opportunities:{chainId}, system). Private channels
 *    (executions|strategies|notifications:{userId}) need a JWT for that same user. A bad token closes 4401.
 *  - Fan-out across replicas: every replica psubscribes Redis `ws:*` (ready-made events) and `opps:*` (engine
 *    output, turned into opportunity.new/.update/.expired with summaries from Postgres, only if someone listens).
 *  - Heartbeat: server ping every 30 s; a socket that missed the previous pong is terminated.
 *  - Backpressure: when the socket buffer is above 1 MiB, messages queue per connection (max 500) and the
 *    oldest are dropped first; the queue drains every 100 ms. Clients resubscribe after reconnecting.
 */
const PUBLIC = /^(opportunities:\d+|system)$/;
const PRIVATE = /^(executions|strategies|notifications):([0-9a-f-]{36})$/;
export const WS_HEARTBEAT_MS = 30_000;
const MAX_BUFFERED = 1 << 20;
export const MAX_QUEUE = 500;

interface Conn {
  socket: WebSocket;
  userId: string | null;
  channels: Set<string>;
  queue: string[];
  alive: boolean;
  dropped: number;
}

export interface GatewayDeps {
  jwt: JwtService;
  db: Db | undefined;
  /** Dedicated subscriber connection (a Redis connection in subscribe mode can't run other commands). */
  subscriber: Redis;
  heartbeatMs?: number;
}

export interface Gateway {
  /** Local delivery (tests, and the Redis bridge). */
  deliver(channel: string, event: string, data: unknown): void;
  connections(): number;
  close(): Promise<void>;
}

export async function registerGateway(app: FastifyInstance, deps: GatewayDeps): Promise<Gateway> {
  const conns = new Set<Conn>();
  const byChannel = new Map<string, Set<Conn>>();

  const flush = (c: Conn) => {
    while (c.queue.length && c.socket.bufferedAmount < MAX_BUFFERED && c.socket.readyState === c.socket.OPEN) {
      c.socket.send(c.queue.shift()!);
    }
  };
  const send = (c: Conn, payload: string) => {
    if (c.socket.readyState !== c.socket.OPEN) return;
    if (!c.queue.length && c.socket.bufferedAmount < MAX_BUFFERED) {
      c.socket.send(payload);
      return;
    }
    c.queue.push(payload);
    while (c.queue.length > MAX_QUEUE) {
      c.queue.shift(); // drop oldest
      c.dropped++;
    }
  };
  const reply = (c: Conn, event: string, data: unknown, channel = "control") =>
    send(c, stringifyJson({ channel, event, data, ts: new Date().toISOString() }));

  const deliver = (channel: string, event: string, data: unknown) => {
    const subs = byChannel.get(channel);
    if (!subs?.size) return;
    const payload = stringifyJson({ channel, event, data: jsonSafe(data), ts: new Date().toISOString() });
    for (const c of subs) send(c, payload);
  };

  const subscribe = (c: Conn, channel: string): string | null => {
    const priv = PRIVATE.exec(channel);
    if (!PUBLIC.test(channel) && !priv) return "UNKNOWN_CHANNEL";
    if (priv && (!c.userId || priv[2] !== c.userId)) return "FORBIDDEN_CHANNEL";
    c.channels.add(channel);
    let set = byChannel.get(channel);
    if (!set) byChannel.set(channel, (set = new Set()));
    set.add(c);
    return null;
  };
  const unsubscribe = (c: Conn, channel: string) => {
    c.channels.delete(channel);
    byChannel.get(channel)?.delete(c);
  };

  // ── Redis bridge ──
  await deps.subscriber.psubscribe(`${WS_REDIS_PREFIX}*`, "opps:*");
  deps.subscriber.on("pmessage", (_pattern: string, redisChannel: string, message: string) => {
    void (async () => {
      try {
        const m: unknown = JSON.parse(message);
        if (typeof m !== "object" || m === null) return;
        if (redisChannel.startsWith(WS_REDIS_PREFIX)) {
          if ("event" in m && typeof m.event === "string") {
            deliver(redisChannel.slice(WS_REDIS_PREFIX.length), m.event, "data" in m ? m.data : null);
          }
          return;
        }
        // Engine output: opps:{chainId} → { blockNumber, upserted[], created?[], expired[] }
        const chainId = redisChannel.slice("opps:".length);
        const channel = `opportunities:${chainId}`;
        if (!byChannel.get(channel)?.size || !deps.db) return;
        const ids = (k: string): string[] => {
          const v = k in m ? (m as Record<string, unknown>)[k] : undefined; // oxlint-disable-line typescript/no-unsafe-type-assertion -- `in` checked
          return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
        };
        const created = new Set(ids("created"));
        for (const s of await getOpportunitySummaries(deps.db, ids("upserted"))) {
          deliver(channel, created.has(s.id) ? "opportunity.new" : "opportunity.update", s);
        }
        for (const id of ids("expired")) deliver(channel, "opportunity.expired", { id });
      } catch (err) {
        app.log.warn({ err, redisChannel }, "ws bridge: bad message");
      }
    })();
  });

  const drain = setInterval(() => {
    for (const c of conns) flush(c);
  }, 100);
  const heartbeat = setInterval(() => {
    for (const c of conns) {
      if (!c.alive) {
        c.socket.terminate();
        continue;
      }
      c.alive = false;
      c.socket.ping();
    }
  }, deps.heartbeatMs ?? WS_HEARTBEAT_MS);
  drain.unref();
  heartbeat.unref();

  app.get("/ws", { websocket: true, schema: { hide: true } }, async (socket, req) => {
    const header = req.headers.authorization;
    const query: unknown = req.query;
    const queryToken =
      typeof query === "object" && query !== null && "access_token" in query && typeof query.access_token === "string"
        ? query.access_token
        : null;
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : queryToken;
    let userId: string | null = null;
    if (token) {
      try {
        userId = (await deps.jwt.verify(token)).sub;
      } catch {
        socket.close(4401, "invalid token");
        return;
      }
    }
    const c: Conn = { socket, userId, channels: new Set(), queue: [], alive: true, dropped: 0 };
    conns.add(c);
    socket.on("pong", () => {
      c.alive = true;
    });
    socket.on("message", (raw) => {
      let parsed;
      try {
        const text = Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");
        parsed = WsClientMessageSchema.safeParse(JSON.parse(text));
      } catch {
        parsed = null;
      }
      if (!parsed?.success) {
        reply(c, "error", { code: "BAD_MESSAGE" });
        return;
      }
      const msg = parsed.data;
      if (msg.op === "ping") return reply(c, "pong", {});
      if (msg.op === "unsubscribe") {
        unsubscribe(c, msg.channel);
        return reply(c, "unsubscribed", { channel: msg.channel });
      }
      for (const ch of [...(msg.channel ? [msg.channel] : []), ...(msg.channels ?? [])]) {
        const err = subscribe(c, ch);
        reply(c, err ? "error" : "subscribed", err ? { code: err, channel: ch } : { channel: ch });
      }
    });
    socket.on("close", () => {
      for (const ch of c.channels) byChannel.get(ch)?.delete(c);
      conns.delete(c);
    });
    reply(c, "welcome", { authenticated: userId !== null, userId });
  });

  return {
    deliver,
    connections: () => conns.size,
    close: async () => {
      clearInterval(drain);
      clearInterval(heartbeat);
      for (const c of conns) c.socket.close(1001, "server shutting down");
      await deps.subscriber.punsubscribe().catch(() => undefined);
    },
  };
}
