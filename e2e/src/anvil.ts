import { type ChildProcess, spawn } from "node:child_process";
import { createPublicClient, http } from "viem";
import { FIXTURE_CHAIN_ID } from "./fixture.ts";

/** Plain anvil for the fixture chain (automine; a 1 s block time keeps confirmations and expiry moving). */
export async function startAnvil(port: number): Promise<ChildProcess> {
  // Never attach to a chain someone else is running on this port (e.g. `pnpm --filter @arb/e2e chain`):
  // the readiness probe below would succeed against it and the tests would run on the wrong state.
  const probe = createPublicClient({ transport: http(`http://127.0.0.1:${port}`, { retryCount: 0, timeout: 1_000 }) });
  if (
    await probe.getChainId().then(
      () => true,
      () => false,
    )
  ) {
    throw new Error(`port ${port} already serves a chain: stop it or set E2E_ANVIL_PORT to a free port`);
  }
  const proc = spawn(
    process.env["ANVIL_BIN"] ?? "anvil",
    ["--port", String(port), "--chain-id", String(FIXTURE_CHAIN_ID), "--block-time", "1", "--silent"],
    { stdio: "ignore" },
  );
  const client = createPublicClient({ transport: http(`http://127.0.0.1:${port}`) });
  for (let i = 0; i < 100; i++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- readiness poll
      await client.getChainId();
      return proc;
    } catch {
      // oxlint-disable-next-line no-await-in-loop -- readiness poll
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  proc.kill();
  throw new Error(`anvil did not start on port ${port}`);
}
