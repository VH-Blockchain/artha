import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeRpc } from "./probe";

const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;

/** Ask the OS for a free port: a fixed port may already be used by another local node. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
    });
  });
}

describe("probeRpc", () => {
  it("reports an unreachable endpoint without throwing", async () => {
    const r = await probeRpc("http://127.0.0.1:1", undefined, 500);
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });

  describe.skipIf(!hasAnvil)("against a real anvil node", () => {
    let anvil: ChildProcess;
    let PORT = 0;
    beforeAll(async () => {
      PORT = await freePort();
      anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
      let exited: number | null = null;
      anvil.once("exit", (code) => (exited = code ?? -1));
      // Sequential polling is the point here: wait for readiness, one probe at a time.
      for (let i = 0; i < 50; i++) {
        if (exited !== null) throw new Error(`anvil exited early (code ${String(exited)})`);
        // Readiness requires OUR node: chainId must be anvil's 31337.
        // oxlint-disable-next-line no-await-in-loop -- readiness poll must be sequential
        if ((await probeRpc(`http://127.0.0.1:${PORT}`, 31337, 200)).ok) return;
        // oxlint-disable-next-line no-await-in-loop -- backoff between polls
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("anvil did not start");
    });
    afterAll(() => anvil?.kill());

    it("reads chainId 31337 and a block number", async () => {
      const r = await probeRpc(`http://127.0.0.1:${PORT}`, 31337);
      expect(r).toMatchObject({ ok: true, chainId: 31337 });
      expect(r.blockNumber).toMatch(/^\d+$/);
    });
    it("flags a chainId mismatch", async () => {
      const r = await probeRpc(`http://127.0.0.1:${PORT}`, 1);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/mismatch/);
    });
  });
});
