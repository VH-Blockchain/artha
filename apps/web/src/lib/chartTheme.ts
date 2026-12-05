import type { CSSProperties } from "react";

/** Neon chart palette and shared Recharts styling (matches index.css tokens). */
export const NEON = {
  cyan: "#22d3ee",
  violet: "#a78bfa",
  magenta: "#f472b6",
  mint: "#34f5a4",
  amber: "#fbbf24",
  rose: "#fb7185",
  text: "#e2e8f0",
  muted: "#9aa3cf",
  grid: "rgba(148, 163, 255, 0.12)",
} as const;

export const AXIS = { stroke: NEON.muted, fontSize: 12, tickLine: false, axisLine: false } as const;

export const TOOLTIP_STYLE: CSSProperties = {
  background: "rgba(12, 15, 36, 0.92)",
  border: "1px solid rgba(148, 163, 255, 0.25)",
  borderRadius: 12,
  boxShadow: "0 12px 40px -12px rgba(34, 211, 238, 0.45)",
  backdropFilter: "blur(12px)",
  color: NEON.text,
};

/** A soft neon glow for chart strokes and bars. */
export const glow = (color: string): CSSProperties => ({ filter: `drop-shadow(0 0 6px ${color}88)` });
