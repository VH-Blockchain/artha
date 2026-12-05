import { Background, Controls, type Edge, type Node, Position, ReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { OpportunitySummary } from "@arb/shared";
import { glow, NEON } from "../../lib/chartTheme";
import { formatAmount } from "../../lib/format";

/**
 * Route Explorer graph (P6.8). The cycle is drawn as a left-to-right path with the start token repeated at the
 * end (WETH → USDC → WETH), so every hop has its own edge and label, even for two-hop routes.
 */
const SPACING_X = 250;

export function RouteGraph({ route }: { route: OpportunitySummary["route"] }) {
  const tokens = [...route.map((h) => h.tokenIn), route.at(-1)?.tokenOut ?? route[0]!.tokenIn];
  const last = tokens.length - 1;
  const nodes: Node[] = tokens.map((t, i) => {
    const endpoint = i === 0 || i === last;
    return {
      id: `${i}`,
      position: { x: i * SPACING_X, y: i % 2 === 0 ? 0 : 110 },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      data: { label: `${t.symbol}${i === 0 ? " · start" : i === last ? " · end" : ""}` },
      style: {
        background: "linear-gradient(180deg, rgba(34, 40, 84, 0.92), rgba(14, 17, 38, 0.94))",
        color: NEON.text,
        border: endpoint ? `1.5px solid ${NEON.cyan}` : "1px solid rgba(167, 139, 250, 0.6)",
        boxShadow: endpoint ? "0 0 26px rgba(34, 211, 238, 0.5)" : "0 0 20px rgba(167, 139, 250, 0.35)",
        borderRadius: 14,
        padding: 10,
        width: 124,
        fontFamily: "var(--font-mono)",
        fontWeight: 600,
      },
    };
  });
  const edges: Edge[] = route.map((h, i) => {
    const color = i % 2 === 0 ? NEON.cyan : NEON.violet;
    return {
      id: `e${i}`,
      source: `${i}`,
      target: `${i + 1}`,
      type: "smoothstep",
      animated: true,
      label: `${h.dex} · ${formatAmount(h.expectedOut, h.tokenOut.decimals, 3)} ${h.tokenOut.symbol}`,
      style: { stroke: color, strokeWidth: 2, ...glow(color) },
      labelStyle: { fill: NEON.text, fontSize: 11, fontFamily: "var(--font-mono)" },
      labelBgStyle: { fill: "rgba(10, 12, 30, 0.94)", stroke: color, strokeWidth: 0.6 },
      labelBgPadding: [8, 5] as [number, number],
      labelBgBorderRadius: 8,
    };
  });
  return (
    <div
      className="h-[420px] overflow-hidden rounded-2xl border border-line bg-[rgb(5_6_15_/_0.6)]"
      aria-label="Route graph"
      role="img"
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1.25 }}
        proOptions={{ hideAttribution: true }}
        nodesDraggable={false}
        colorMode="dark"
      >
        <Background color="rgba(148, 163, 255, 0.25)" gap={22} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
