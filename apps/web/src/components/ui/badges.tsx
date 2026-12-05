import type { ReactNode } from "react";
import { FUNDING_CARDS, type FundingMode } from "@arb/shared";

/**
 * Result-kind badges (P6.2, golden rule 3): every profit figure carries its kind. ESTIMATED amber, SIMULATED blue,
 * REALIZED green, DEMO striped violet with the 🧪 marker (ADR-015).
 */
export type ResultKind = "ESTIMATED" | "SIMULATED" | "REALIZED" | "DEMO";

const KIND: Record<ResultKind, { cls: string; label: string; title: string }> = {
  ESTIMATED: {
    cls: "bg-warn/10 text-warn border-warn/45 shadow-[0_0_12px_rgb(251_191_36_/_0.2)]",
    label: "ESTIMATED",
    title: "Engine estimate at detection (exact AMM math, not yet simulated on-chain)",
  },
  SIMULATED: {
    cls: "bg-sim/10 text-sim border-sim/45 shadow-[0_0_12px_rgb(96_165_250_/_0.25)]",
    label: "SIMULATED",
    title: "eth_call of the real transaction at the latest block",
  },
  REALIZED: {
    cls: "bg-good/10 text-good border-good/45 shadow-[0_0_12px_rgb(52_245_164_/_0.25)]",
    label: "REALIZED",
    title: "From the mined transaction receipt",
  },
  DEMO: {
    cls: "border-demo/60 text-violet-100 bg-[repeating-linear-gradient(45deg,rgb(192_132_252_/_0.22),rgb(192_132_252_/_0.22)_6px,rgb(192_132_252_/_0.08)_6px,rgb(192_132_252_/_0.08)_12px)] shadow-[0_0_12px_rgb(192_132_252_/_0.3)]",
    label: "🧪 DEMO",
    title: "Demo data: not a real opportunity, cannot be executed",
  },
};

export function ResultKindBadge({ kind }: { kind: ResultKind }) {
  const k = KIND[kind];
  return (
    <span
      title={k.title}
      className={`inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wider ${k.cls}`}
    >
      {k.label}
    </span>
  );
}

/** A figure with its kind, side by side. */
export function KindValue({ kind, children }: { kind: ResultKind; children: ReactNode }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="tabular-nums">{children}</span>
      <ResultKindBadge kind={kind} />
    </span>
  );
}

const STATUS: Record<string, string> = {
  ACTIVE: "border-good/40 bg-good/10 text-good",
  EXECUTING: "border-sim/40 bg-sim/10 text-sim",
  EXECUTED: "border-good/40 bg-good/10 text-good",
  EXPIRED: "border-line bg-white/[0.03] text-muted",
  INVALIDATED: "border-bad/40 bg-bad/10 text-bad",
  PENDING_SIGNATURE: "border-warn/40 bg-warn/10 text-warn",
  SUBMITTED: "border-sim/40 bg-sim/10 text-sim",
  CONFIRMED: "border-good/40 bg-good/10 text-good",
  REVERTED: "border-bad/40 bg-bad/10 text-bad",
  DROPPED: "border-line bg-white/[0.03] text-muted",
  FAILED: "border-bad/40 bg-bad/10 text-bad",
  PAUSED: "border-warn/40 bg-warn/10 text-warn",
  STOPPED: "border-line bg-white/[0.03] text-muted",
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tracking-wide ${STATUS[status] ?? "border-line bg-white/[0.03] text-muted"}`}
    >
      {status === "ACTIVE" && <span aria-hidden className="h-1.5 w-1.5 animate-pulse-glow rounded-full bg-good" />}
      {status.replaceAll("_", " ")}
    </span>
  );
}

export function FundingBadge({ mode }: { mode: FundingMode }) {
  const c = FUNDING_CARDS[mode];
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-panel-2 px-2 py-0.5 text-xs" title={c.title}>
      <span aria-hidden>{c.icon}</span>
      {c.shortLabel}
    </span>
  );
}

export function RiskBadge({ score }: { score: number }) {
  const cls = score >= 60 ? "bg-bad/15 text-bad" : score >= 30 ? "bg-warn/15 text-warn" : "bg-good/15 text-good";
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${cls}`}
      title="Risk score 0 (low) to 100 (high)"
    >
      {score}
    </span>
  );
}
