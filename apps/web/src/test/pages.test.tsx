import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { demoOpportunity, opportunity, strategy } from "./fixtures";
import { API, server } from "./msw";
import { mockConfig, renderApp, TEST_ACCOUNT } from "./render";
import { signedIn } from "./session";

describe("Opportunities (P6.7)", () => {
  it("lists live opportunities with kind badges; demo rows are labeled and not tradable", async () => {
    renderApp("/opportunities");
    const table = await screen.findByRole("table", { name: "Opportunities" });
    await within(table).findByText("$27.50");
    expect(within(table).getAllByText("ESTIMATED").length).toBeGreaterThan(0);
    expect(within(table).getAllByText("🧪 DEMO").length).toBeGreaterThan(0);
    expect(within(table).getAllByRole("link", { name: "Trade" })).toHaveLength(1); // only the real row
    expect(within(table).getAllByText("uniswap-v2").length).toBeGreaterThan(0);
    expect(within(table).getAllByText("$2,500,000").length).toBeGreaterThan(0); // liquidity
  });

  it("patches rows from WebSocket events: new on top, expired greyed", async () => {
    const { ws } = renderApp("/opportunities");
    const table = await screen.findByRole("table", { name: "Opportunities" });
    await within(table).findByText("$27.50");
    await waitFor(() => expect(ws.channels()).toContain("opportunities:1"));
    const fresh = opportunity({ id: "0e1d2c3b-4a59-4687-9a6b-5c4d3e2f1a00", netProfitUsd: "123.45" });
    act(() => ws.emit("opportunities:1", "opportunity.new", fresh));
    expect(await within(table).findByText("$123.45")).toBeTruthy();
    act(() => ws.emit("opportunities:1", "opportunity.expired", { id: fresh.id }));
    await waitFor(() => expect(within(table).getAllByText("EXPIRED").length).toBe(1));
  });

  it("filters by min profit through the API query", async () => {
    let seen = "";
    server.use(
      http.get(`${API}/opportunities`, ({ request }) => {
        seen = new URL(request.url).search;
        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );
    renderApp("/opportunities");
    fireEvent.change(await screen.findByLabelText("Min net profit (USD)"), { target: { value: "10" } });
    await waitFor(() => expect(seen).toContain("minProfitUsd=10"));
  });
});

describe("Route Explorer (P6.8)", () => {
  it("shows hops with amounts and fees, the graph and the waterfall", async () => {
    renderApp(`/routes/${opportunity().id}`);
    const hops = await screen.findByRole("table", { name: "Route hops" });
    expect(within(hops).getByText("sushiswap-v2")).toBeTruthy();
    expect(within(hops).getAllByText("3,050 USDC")).toHaveLength(2); // out of hop 1, in of hop 2
    expect(within(hops).getAllByText("0.30%")).toHaveLength(2);
    expect(screen.getByRole("img", { name: "Route graph" })).toBeTruthy();
    expect(
      screen.getByRole("img", {
        name: /Profit waterfall: Gross 0.012 WETH, − Gas -0.003 WETH, − Flash fee 0 WETH, Net 0.009 WETH/,
      }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open in Trading Terminal" })).toBeTruthy();
  });

  it("a demo opportunity cannot be opened for trading", async () => {
    renderApp(`/routes/${demoOpportunity.id}`);
    await screen.findByRole("table", { name: "Route hops" });
    expect(screen.queryByRole("button", { name: "Open in Trading Terminal" })).toBeNull();
  });
});

describe("signed-out pages ask for a session instead of failing", () => {
  for (const [path, text] of [
    ["/history", /Sign in to see your transaction history/],
    ["/strategies", /Sign in to see your strategies/],
    ["/analytics", /Sign in to see your analytics/],
  ] as const) {
    it(path, async () => {
      renderApp(path);
      expect(await screen.findByText(text)).toBeTruthy();
    });
  }
});

describe("signed-in pages", () => {
  it("History shows REALIZED results and exports CSV", async () => {
    const config = mockConfig();
    await signedIn(config, TEST_ACCOUNT);
    renderApp("/history", { config });
    const table = await screen.findByRole("table", { name: "Transactions" });
    expect(await within(table).findByText(/0.0085 WETH \(\$25.93\)/)).toBeTruthy();
    expect(within(table).getByText("REALIZED")).toBeTruthy();
    expect(within(table).getByRole("link", { name: "0xabab…abab" }).getAttribute("href")).toBe(
      `https://etherscan.io/tx/0x${"ab".repeat(32)}`,
    );
    expect(screen.getByRole("button", { name: "Export CSV" })).toHaveProperty("disabled", false);
  });

  it("Analytics shows totals from the API", async () => {
    const config = mockConfig();
    await signedIn(config, TEST_ACCOUNT);
    renderApp("/analytics", { config });
    expect(await screen.findByText("50.0%")).toBeTruthy();
    expect(screen.getByText("$3,050.00")).toBeTruthy();
    expect(screen.getByText("1 of 2")).toBeTruthy();
  });

  it("Overview shows realized profit and volume", async () => {
    const config = mockConfig();
    await signedIn(config, TEST_ACCOUNT);
    renderApp("/", { config });
    expect(await screen.findByText("$3,050.00")).toBeTruthy();
    expect(screen.getAllByText("$25.93").length).toBeGreaterThan(0);
  });

  it("Strategies: start calls the API; emergency stop engages the kill switch", async () => {
    const config = mockConfig();
    await signedIn(config, TEST_ACCOUNT);
    const calls: string[] = [];
    server.use(
      http.post(`${API}/strategies/:id/start`, ({ params }) => {
        calls.push(`start:${String(params["id"])}`);
        return HttpResponse.json(strategy({ status: "ACTIVE" }));
      }),
      http.post(`${API}/me/kill-switch`, async ({ request }) => {
        const body = z.object({ enabled: z.boolean() }).parse(await request.json());
        calls.push(`kill:${body.enabled}`);
        return HttpResponse.json({
          enabled: body.enabled,
          reason: "emergency stop from dashboard",
          updatedAt: new Date().toISOString(),
          updatedBy: "u",
        });
      }),
    );
    renderApp("/strategies", { config });
    fireEvent.click(await screen.findByRole("button", { name: "Start" }));
    await waitFor(() => expect(calls).toContain(`start:${strategy().id}`));
    fireEvent.click(screen.getByRole("button", { name: "Emergency stop" }));
    await waitFor(() => expect(calls).toContain("kill:true"));
  });

  it("Strategies wizard: automated needs tokens and every acknowledgement before it can continue", async () => {
    const config = mockConfig();
    await signedIn(config, TEST_ACCOUNT);
    renderApp("/strategies", { config });
    fireEvent.click(await screen.findByRole("button", { name: "New strategy" }));
    const next = screen.getByRole("button", { name: "Next" });
    expect(next).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Bot" } });
    fireEvent.change(screen.getByLabelText("Network"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("radio", { name: /Automated/ }));
    expect(next).toHaveProperty("disabled", false);
    fireEvent.click(next);
    expect(screen.getByRole("radio", { name: /Use my wallet/ })).toHaveProperty("disabled", true); // MODE_NOT_ALLOWED
    expect(screen.getAllByText(/Automated strategies can't use your wallet directly/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty("disabled", true); // no tokens yet
  });

  it("Settings: creating an API key shows it exactly once", async () => {
    const config = mockConfig();
    await signedIn(config, TEST_ACCOUNT);
    server.use(
      http.post(`${API}/api-keys`, () =>
        HttpResponse.json(
          {
            id: "2b3c4d5e-6f70-4182-93a4-b5c6d7e8f901",
            prefix: "arb_ab12",
            scopes: ["read"],
            createdAt: new Date().toISOString(),
            lastUsedAt: null,
            revokedAt: null,
            key: "arb_ab12.secretvalue",
          },
          { status: 201 },
        ),
      ),
    );
    renderApp("/settings", { config });
    fireEvent.click(await screen.findByRole("button", { name: "Create key" }));
    expect(await screen.findByText("arb_ab12.secretvalue")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("arb_ab12.secretvalue")).toBeNull();
  });
});
