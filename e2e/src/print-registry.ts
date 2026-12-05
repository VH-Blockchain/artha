/* oxlint-disable no-console -- CLI */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { registryJson } from "./fixture.ts";

/** Regenerates packages/config/networks/31338.json from the fixture plan and the built pair bytecode. */
const file = join(import.meta.dirname, "../../packages/config/networks/31338.json");
writeFileSync(file, `${JSON.stringify(registryJson(), null, 2)}\n`);
console.log(`wrote ${file}`);
