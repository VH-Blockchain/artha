// P7.8 load test: 500 concurrent WebSocket clients + 100 HTTP req/s against the API.
// Run through `pnpm --filter @arb/e2e load` (starts the stack and keeps prices moving), or point it at any API:
//   k6 run -e API=http://127.0.0.1:4100 -e CHAIN=31338 e2e/load/api-ws.k6.js
import http from "k6/http";
import ws from "k6/ws";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";

const API = __ENV.API || "http://127.0.0.1:4100";
const WS = API.replace(/^http/, "ws") + "/ws";
const CHAIN = __ENV.CHAIN || "31338";
const DURATION = __ENV.DURATION || "60s";

const wsMessages = new Counter("ws_messages");
const wsOppEvents = new Counter("ws_opportunity_events");
const wsSubscribeMs = new Trend("ws_subscribe_ack_ms", true);

export const options = {
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
  scenarios: {
    websockets: {
      executor: "ramping-vus",
      exec: "wsClient",
      startVUs: 0,
      stages: [
        { duration: "15s", target: 500 }, // ramp to 500 sockets
        { duration: DURATION, target: 500 }, // hold
        { duration: "5s", target: 0 },
      ],
      gracefulRampDown: "10s",
    },
    http: {
      executor: "constant-arrival-rate",
      exec: "httpClient",
      rate: 100,
      timeUnit: "1s",
      duration: DURATION,
      startTime: "15s", // once the sockets are up
      preAllocatedVUs: 50,
      maxVUs: 200,
    },
  },
  thresholds: {
    "http_req_failed{scenario:http}": ["rate<0.01"],
    "http_req_duration{scenario:http}": ["p(95)<300", "p(99)<800"],
    ws_connecting: ["p(95)<1000"],
    checks: ["rate>0.99"],
  },
};

const PATHS = [
  `/api/v1/opportunities?chainId=${CHAIN}&limit=50`,
  `/api/v1/opportunities?chainId=${CHAIN}&sort=recent&limit=20`,
  "/api/v1/networks",
  `/api/v1/tokens?chainId=${CHAIN}`,
  `/api/v1/pools?chainId=${CHAIN}`,
  "/api/v1/health",
];

export function httpClient() {
  const path = PATHS[Math.floor(Math.random() * PATHS.length)];
  const res = http.get(`${API}${path}`, { tags: { name: path.split("?")[0] } });
  check(res, {
    "status 200 (or 503 health)": (r) => r.status === 200 || (r.status === 503 && path.endsWith("/health")),
  });
}

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function wsClient() {
  const res = ws.connect(WS, {}, (socket) => {
    let sentAt = 0;
    socket.on("open", () => {
      sentAt = Date.now();
      socket.send(JSON.stringify({ op: "subscribe", channels: [`opportunities:${CHAIN}`, "system"] }));
      socket.setInterval(() => socket.send(JSON.stringify({ op: "ping" })), 25000);
    });
    socket.on("message", (raw) => {
      wsMessages.add(1);
      const m = parseJson(raw);
      if (!m) return;
      if (sentAt && (m.event === "subscribed" || m.op === "subscribed" || m.type === "subscribed")) {
        wsSubscribeMs.add(Date.now() - sentAt);
        sentAt = 0;
      }
      if (typeof m.event === "string" && m.event.startsWith("opportunity.")) wsOppEvents.add(1);
    });
    socket.setTimeout(() => socket.close(1000), 60000);
  });
  check(res, { "ws upgraded (101)": (r) => r && r.status === 101 });
}
