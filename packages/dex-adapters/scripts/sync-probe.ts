/** Copies TransferProbe's runtime bytecode from contracts/out into src/transfer-probe.ts. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const artifact: unknown = JSON.parse(
  readFileSync(join(root, "../../contracts/out/TransferProbe.sol/TransferProbe.json"), "utf8"),
);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const deployed = isObj(artifact) ? artifact["deployedBytecode"] : undefined;
const code = isObj(deployed) ? deployed["object"] : undefined;
if (typeof code !== "string" || !/^0x[0-9a-f]+$/.test(code))
  throw new Error("forge artifact has no deployedBytecode; run pnpm forge:build");
const file = join(root, "src/transfer-probe.ts");
const src = readFileSync(file, "utf8").replace(/"0x[0-9a-f]+"/, `"${code}"`);
writeFileSync(file, src);
console.log("updated src/transfer-probe.ts");
