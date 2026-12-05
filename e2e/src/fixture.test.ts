import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { registryJson } from "./fixture.ts";

describe("local DEX fixture registry (chain 31338)", () => {
  it("matches the fixture plan and the built pair bytecode (run `pnpm --filter @arb/e2e registry` after changing either)", () => {
    const committed: unknown = JSON.parse(
      readFileSync(join(import.meta.dirname, "../../packages/config/networks/31338.json"), "utf8"),
    );
    expect(committed).toEqual(registryJson());
  });
});
