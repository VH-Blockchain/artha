/**
 * Doctor check model. A check reports the raw outcome; `classify` turns it into a final status
 * using the phase the developer is targeting, so the same check list works from Phase 1 to 8.
 */

export type Group = "tools" | "services" | "credentials" | "hygiene";

/** What the check observed. */
export type Outcome =
  | { kind: "ok"; detail: string }
  | { kind: "warn"; detail: string; fix?: string }
  | { kind: "missing"; detail: string; fix?: string } // not installed / not configured
  | { kind: "invalid"; detail: string; fix?: string }; // configured but wrong → always a failure

export type Status = "pass" | "warn" | "fail" | "later" | "skip";

export interface Check {
  id: string;
  group: Group;
  label: string;
  /** First BUILD_PLAN phase that needs this. */
  phase: number;
  /** Optional checks never fail the run, only warn. */
  optional?: boolean;
  /** Needs network access to third-party endpoints (skipped with --offline). */
  network?: boolean;
  run(ctx: Ctx): Promise<Outcome>;
}

export interface Ctx {
  env: NodeJS.ProcessEnv;
  offline: boolean;
  exec(cmd: string, args: string[]): Promise<string | null>;
  repoRoot: string;
}

export interface Result {
  id: string;
  group: Group;
  label: string;
  phase: number;
  status: Status;
  detail: string;
  fix?: string;
}

export function classify(check: Pick<Check, "phase" | "optional">, outcome: Outcome, targetPhase: number): Status {
  if (outcome.kind === "ok") return "pass";
  if (outcome.kind === "warn") return "warn";
  if (outcome.kind === "invalid") return "fail"; // set but broken: fix it now, whatever the phase
  if (check.optional) return "skip"; // missing + optional
  return check.phase > targetPhase ? "later" : "fail";
}

/** Message of any thrown value, first line only. */
export function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split("\n")[0] ?? msg;
}

/** Compare dotted versions numerically: -1, 0, 1. Missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => parseNumber(x));
  const pb = b.split(".").map((x) => parseNumber(x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** First x.y.z (or x.y) found in a tool's --version output. */
export function extractVersion(output: string): string | null {
  return /(\d+\.\d+(?:\.\d+)?)/.exec(output)?.[1] ?? null;
}

function parseNumber(s: string): number {
  const n = /^\d+/.exec(s)?.[0];
  return n === undefined ? 0 : Number.parseInt(n, 10); // version parts, not money
}
