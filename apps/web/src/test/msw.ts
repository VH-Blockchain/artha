import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { analytics, detail, demoOpportunity, health, network, opportunity, strategy, trade } from "./fixtures";

/** Default API: signed out (refresh → 401). Tests override per case with server.use(...). */
export const API = "*/api/v1";
export const handlers = [
  // Chain RPC stub (unit tests never reach a node): the mock wallet's account, errors for everything else.
  http.post("http://rpc.test/", async ({ request }) => {
    const body: unknown = await request.json().catch(() => null);
    const id = typeof body === "object" && body !== null && "id" in body ? body.id : 1;
    const method = typeof body === "object" && body !== null && "method" in body ? body.method : "";
    if (method === "eth_accounts")
      return HttpResponse.json({ jsonrpc: "2.0", id, result: ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8"] });
    return HttpResponse.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "not available in tests" } });
  }),
  http.get(`${API}/health`, () => HttpResponse.json(health, { status: 503 })),
  http.get(`${API}/networks`, () => HttpResponse.json({ items: [network] })),
  http.post(`${API}/auth/refresh`, () =>
    HttpResponse.json({ error: { code: "UNAUTHORIZED", message: "no session", requestId: "t" } }, { status: 401 }),
  ),
  http.get(`${API}/opportunities`, () =>
    HttpResponse.json({ items: [opportunity(), demoOpportunity], nextCursor: null }),
  ),
  http.get(`${API}/opportunities/:id`, ({ params }) =>
    HttpResponse.json(detail(params["id"] === demoOpportunity.id ? demoOpportunity : opportunity())),
  ),
  http.get(`${API}/trades`, () => HttpResponse.json({ items: [trade()], nextCursor: null })),
  http.get(`${API}/analytics`, () => HttpResponse.json(analytics)),
  http.get(`${API}/strategies`, () => HttpResponse.json({ items: [strategy()] })),
  http.get(`${API}/me/kill-switch`, () =>
    HttpResponse.json({ enabled: false, reason: null, updatedAt: null, updatedBy: null }),
  ),
  http.get(`${API}/notifications`, () => HttpResponse.json({ items: [], nextCursor: null })),
  http.get(`${API}/api-keys`, () => HttpResponse.json({ items: [] })),
  http.get(`${API}/tokens`, () => HttpResponse.json({ items: [], nextCursor: null })),
];
export const server = setupServer(...handlers);
