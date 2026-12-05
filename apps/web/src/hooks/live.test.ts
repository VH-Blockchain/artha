import { describe, expect, it } from "vitest";
import { applyOpportunityEvent } from "./live";
import { opportunity } from "../test/fixtures";

const a = opportunity();
const b = opportunity({ id: "0e1d2c3b-4a59-4687-9a6b-5c4d3e2f1a00", netProfitUsd: "3" });

describe("applyOpportunityEvent (live table patching)", () => {
  it("new rows go on top; updates replace in place", () => {
    const page = { items: [a], nextCursor: null };
    expect(applyOpportunityEvent(page, "opportunity.new", b).items.map((o) => o.id)).toEqual([b.id, a.id]);
    const updated = applyOpportunityEvent(page, "opportunity.update", { ...a, netProfitUsd: "1.25" });
    expect(updated.items).toHaveLength(1);
    expect(updated.items[0]?.netProfitUsd).toBe("1.25");
  });
  it("expiry marks the row EXPIRED without removing it", () => {
    const page = { items: [a, b], nextCursor: null };
    const next = applyOpportunityEvent(page, "opportunity.expired", { id: a.id });
    expect(next.items.map((o) => o.status)).toEqual(["EXPIRED", "ACTIVE"]);
  });
  it("ignores malformed payloads", () => {
    const page = { items: [a], nextCursor: null };
    expect(applyOpportunityEvent(page, "opportunity.new", { id: "x" })).toBe(page);
  });
});
