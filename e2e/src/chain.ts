/* oxlint-disable no-console -- CLI */
import { startAnvil } from "./anvil.ts";
import { DEFAULT_PORT, deployFixture } from "./fixture.ts";

/**
 * `pnpm --filter @arb/e2e chain`: the local DEX fixture for demos without any external RPC. Starts anvil on
 * 8546 (chain 31338), deploys everything, and keeps running. Then run the stack with RPC_URLS_31338.
 */
const port = Number(process.env["E2E_ANVIL_PORT"] ?? DEFAULT_PORT);
const anvil = await startAnvil(port);
await deployFixture(`http://127.0.0.1:${port}`, (m) => console.log(m));
console.log(`\nlocal DEX fixture ready: RPC_URLS_31338=http://127.0.0.1:${port}  (Ctrl-C to stop)`);
process.on("SIGINT", () => {
  anvil.kill("SIGTERM");
  process.exit(0);
});
