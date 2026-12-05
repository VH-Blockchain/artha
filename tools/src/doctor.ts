/**
 * pnpm preflight [--phase N] [--offline] [--json]
 *
 * Checks tools, local services and credentials against what BUILD_PLAN phase N needs (§5).
 * Never prints secrets: URLs are redacted, keys truncated. Exit code 1 if anything fails.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { config as loadDotenv } from "dotenv";
import { findRepoRoot } from "@arb/config";
import { allChecks } from "./checks";
import { classify, errorText, type Ctx, type Group, type Result, type Status } from "./model";

export const CURRENT_PHASE = 1;

export function parseArgs(argv: string[]): { phase: number; offline: boolean; json: boolean } {
  const opts = { phase: CURRENT_PHASE, offline: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--offline") opts.offline = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--phase") {
      const v = argv[++i] ?? "";
      if (!/^[0-8]$/.test(v)) throw new Error(`--phase must be 0..8, got "${v}"`);
      opts.phase = Number.parseInt(v, 10);
    } else if (a !== "--") throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function exec(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 10_000 }, (err, stdout, stderr) =>
      resolve(err ? null : `${stdout}${stderr}`.trim()),
    );
  });
}

export async function runChecks(ctx: Ctx, phase: number): Promise<Result[]> {
  return Promise.all(
    allChecks.map(async (c): Promise<Result> => {
      let outcome;
      try {
        outcome = await c.run(ctx);
      } catch (err) {
        outcome = { kind: "invalid" as const, detail: `check crashed: ${errorText(err)}` };
      }
      const r: Result = {
        id: c.id,
        group: c.group,
        label: c.label,
        phase: c.phase,
        status: classify(c, outcome, phase),
        detail: outcome.detail,
      };
      if ("fix" in outcome && outcome.fix) r.fix = outcome.fix;
      return r;
    }),
  );
}

const ICON: Record<Status, string> = { pass: "✔", warn: "▲", fail: "✖", later: "○", skip: "·" };
const COLOR: Record<Status, string> = { pass: "32", warn: "33", fail: "31", later: "90", skip: "90" };
const TITLE: Record<Group, string> = {
  tools: "Tools (§5.1)",
  services: "Local services",
  credentials: "Accounts & credentials (§5.2)",
  hygiene: "Secret hygiene",
};

export function render(results: Result[], phase: number, color = process.stdout.isTTY): string {
  const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const lines = [c("1", `Artha · preflight · checking requirements up to Phase ${phase}`), ""];
  const groups: Group[] = ["tools", "services", "credentials", "hygiene"];
  for (const g of groups) {
    lines.push(c("1", TITLE[g]));
    for (const r of results.filter((x) => x.group === g)) {
      const tag = r.status === "later" ? ` (needed in Phase ${r.phase})` : "";
      lines.push(
        `  ${c(COLOR[r.status], ICON[r.status])} ${r.label.padEnd(50)} ${c(r.status === "pass" ? "90" : COLOR[r.status], r.detail + tag)}`,
      );
      if (r.fix && (r.status === "fail" || r.status === "warn")) lines.push(`      ${c("36", "→ " + r.fix)}`);
    }
    lines.push("");
  }
  const n = (s: Status) => results.filter((r) => r.status === s).length;
  lines.push(
    `${c("32", `${n("pass")} passed`)} · ${c("33", `${n("warn")} warnings`)} · ${c("31", `${n("fail")} failed`)} · ${n("later")} for later phases · ${n("skip")} optional not set`,
  );
  if (n("later")) lines.push(c("90", `Preview a later phase: pnpm preflight --phase ${Math.min(8, phase + 1)}`));
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repoRoot = findRepoRoot();
  loadDotenv({ path: join(repoRoot, ".env"), quiet: true });
  const results = await runChecks({ env: process.env, offline: opts.offline, exec, repoRoot }, opts.phase);
  console.log(opts.json ? JSON.stringify({ phase: opts.phase, results }, null, 2) : render(results, opts.phase));
  process.exitCode = results.some((r) => r.status === "fail") ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 2;
  });
}
