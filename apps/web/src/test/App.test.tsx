import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PAGES } from "../lib/pages";
import { renderApp } from "./render";

describe("App shell", () => {
  it("renders all 8 pages in the navigation", () => {
    renderApp("/");
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(within(nav).getAllByRole("link")).toHaveLength(8);
    for (const p of PAGES) expect(within(nav).getByRole("link", { name: p.title })).toBeTruthy();
  });

  it("shows live health on Overview, including a degraded dependency", async () => {
    renderApp("/");
    expect(await screen.findByText("DEGRADED")).toBeTruthy();
    expect(screen.getByText("password authentication failed")).toBeTruthy();
  });

  it("shows the DEMO banner when the backend runs in demo mode (ADR-015)", async () => {
    renderApp("/opportunities");
    expect(await screen.findByText(/DEMO MODE/)).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Opportunities" })).toBeTruthy();
  });

  it("every page renders its heading", async () => {
    for (const p of PAGES) {
      const { unmount } = renderApp(p.path);
      // oxlint-disable-next-line no-await-in-loop -- one app at a time, by design
      expect(await screen.findByRole("heading", { level: 1, name: p.title })).toBeTruthy();
      unmount();
    }
  });
});
