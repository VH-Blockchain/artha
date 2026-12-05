import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { AXIS, glow, NEON, TOOLTIP_STYLE } from "../../lib/chartTheme";
import { formatAmount } from "../../lib/format";

/**
 * Profit waterfall (P6.8): output − input = gross; − gas − flash fee = net. Bars are built from exact bigint
 * strings; only the chart geometry uses floats (display), never the labels.
 */
const labelOf = (payload: unknown) =>
  typeof payload === "object" && payload !== null && "label" in payload ? String(payload.label) : "";

export function ProfitWaterfall({
  breakdown,
  decimals,
  token,
}: {
  breakdown: Record<string, unknown>;
  decimals: number;
  token: string;
}) {
  const str = (k: string) => {
    const v = breakdown[k];
    return typeof v === "string" ? v : "0";
  };
  const gross = BigInt(str("grossProfit"));
  const gas = BigInt(str("gasCostInToken"));
  const flash = BigInt(str("flashLoanFee"));
  const net = BigInt(str("netProfit"));
  const steps: Array<{ name: string; raw: bigint; base: bigint; delta: bigint }> = [
    { name: "Gross", raw: gross, base: 0n, delta: gross },
    { name: "− Gas", raw: -gas, base: gross - gas, delta: gas },
    { name: "− Flash fee", raw: -flash, base: gross - gas - flash, delta: flash },
    { name: "Net", raw: net, base: 0n, delta: net },
  ];
  const unit = 10n ** BigInt(Math.max(0, decimals - 6)); // geometry in micro-units: safe for display floats
  const data = steps.map((s) => ({
    name: s.name,
    base: Number(s.base / unit), // float-ok: chart geometry only
    delta: Number((s.delta < 0n ? -s.delta : s.delta) / unit), // float-ok: chart geometry only
    label: `${formatAmount(s.raw, decimals)} ${token}`,
    negative: s.raw < 0n,
  }));
  return (
    <div
      className="h-64"
      role="img"
      aria-label={`Profit waterfall: ${data.map((d) => `${d.name} ${d.label}`).join(", ")}`}
    >
      <ResponsiveContainer>
        <BarChart data={data}>
          <CartesianGrid stroke={NEON.grid} vertical={false} />
          <XAxis dataKey="name" {...AXIS} />
          <YAxis {...AXIS} tickFormatter={() => ""} width={8} />
          <Tooltip
            formatter={(_v, _n, p) => [labelOf(p.payload), ""]}
            contentStyle={TOOLTIP_STYLE}
            cursor={{ fill: "rgba(34, 211, 238, 0.06)" }}
          />
          <Bar dataKey="base" stackId="w" fill="transparent" />
          <Bar dataKey="delta" stackId="w" radius={[8, 8, 0, 0]}>
            {data.map((d) => (
              <Cell
                key={d.name}
                fill={d.negative ? NEON.rose : d.name === "Net" ? NEON.mint : NEON.cyan}
                style={glow(d.negative ? NEON.rose : d.name === "Net" ? NEON.mint : NEON.cyan)}
              />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
