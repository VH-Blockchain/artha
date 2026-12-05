import { useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { SignInRequired } from "../components/domain/WalletBar";
import { KindValue } from "../components/ui/badges";
import { Card, Field, PageHeader, Select, Stat, Tabs } from "../components/ui/primitives";
import { useAnalytics, useStrategies, useTrades } from "../hooks/queries";
import { useAuth } from "../lib/auth";
import { AXIS, glow, NEON, TOOLTIP_STYLE } from "../lib/chartTheme";
import { formatUsd } from "../lib/format";
import { pageMeta } from "../lib/pages";

/** USD decimal string → number for chart geometry only; labels always use the exact string. */
const plot = (usd: string | null | undefined) => (usd ? Number(usd) : 0); // float-ok: chart geometry only

const TOOLTIP = {
  contentStyle: TOOLTIP_STYLE,
  cursor: { fill: "rgba(34, 211, 238, 0.06)" },
  formatter: (v: unknown) => formatUsd(String(v)),
};

/** Bucket edges for the profit distribution (USD). */
export const HISTOGRAM_EDGES = [-100, -10, -1, 0, 1, 10, 100, 1000];
export function histogram(values: number[]): Array<{ bucket: string; trades: number }> {
  const e = HISTOGRAM_EDGES;
  const labels = ["< -$100", ...e.slice(0, -1).map((lo, i) => `$${lo}…$${e[i + 1]}`), `≥ $${e.at(-1)}`];
  const counts = labels.map(() => 0);
  for (const v of values) {
    let i = e.findIndex((edge) => v < edge);
    if (i === -1) i = e.length;
    counts[i]! += 1;
  }
  return labels.map((bucket, i) => ({ bucket, trades: counts[i]! }));
}

/** Analytics (P6.12): REALIZED results over time, success rate, gas, DEX/strategy performance, distribution. */
export function AnalyticsPage() {
  const meta = pageMeta("/analytics");
  const { session } = useAuth();
  const [period, setPeriod] = useState<"day" | "week" | "month">("day");
  const [strategyId, setStrategyId] = useState("");
  const a = useAnalytics(period, strategyId || undefined);
  const strategies = useStrategies();
  const trades = useTrades();
  const sName = (id: string | null) =>
    id ? (strategies.data?.items.find((s) => s.id === id)?.name ?? id.slice(0, 8)) : "Manual";

  const series = useMemo(
    () =>
      (a.data?.buckets ?? []).map((b) => ({
        start: new Date(b.start).toLocaleDateString(),
        net: plot(b.netProfitUsd),
        gas: plot(b.gasCostUsd),
        trades: b.trades,
      })),
    [a.data],
  );
  const dist = useMemo(
    () =>
      histogram(
        (trades.data?.items ?? [])
          .filter((t) => t.profit && (!strategyId || t.strategyId === strategyId))
          .map((t) => plot(t.profit?.netProfitUsd)),
      ),
    [trades.data, strategyId],
  );

  if (!session) {
    return (
      <div className="space-y-6">
        <PageHeader title={meta.title} subtitle={meta.summary} />
        <SignInRequired what="your analytics" />
      </div>
    );
  }
  const t = a.data?.totals;
  return (
    <div className="space-y-6">
      <PageHeader
        title={meta.title}
        subtitle={meta.summary}
        actions={
          <div className="flex items-end gap-3">
            <Field label="Strategy">
              {(id) => (
                <Select id={id} value={strategyId} onChange={(e) => setStrategyId(e.target.value)}>
                  <option value="">All</option>
                  {strategies.data?.items.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Tabs
              label="Period"
              value={period}
              onChange={setPeriod}
              items={[
                { value: "day", label: "Daily" },
                { value: "week", label: "Weekly" },
                { value: "month", label: "Monthly" },
              ]}
            />
          </div>
        }
      />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label="Net profit"
          value={t ? <KindValue kind="REALIZED">{formatUsd(t.netProfitUsd)}</KindValue> : "—"}
          tone={t?.netProfitUsd.startsWith("-") ? "bad" : "good"}
        />
        <Stat
          label="Success rate"
          value={t ? `${(t.successRate * 100).toFixed(1)}%` /* float-ok: ratio display */ : "—"}
          hint={t ? `${t.confirmed} of ${t.executions}` : undefined}
        />
        <Stat label="Gas spent" value={t ? formatUsd(t.gasCostUsd) : "—"} />
        <Stat label="Volume" value={t ? formatUsd(t.volumeUsd) : "—"} />
      </div>
      <Card title="Profit and gas over time (REALIZED, USD)">
        <div className="h-72" role="img" aria-label="Net profit and gas per period">
          <ResponsiveContainer>
            <LineChart data={series}>
              <CartesianGrid stroke={NEON.grid} vertical={false} />
              <XAxis dataKey="start" {...AXIS} />
              <YAxis {...AXIS} />
              <Tooltip {...TOOLTIP} />
              <Legend />
              <Line
                type="monotone"
                dataKey="net"
                name="Net profit"
                stroke={NEON.mint}
                strokeWidth={2.5}
                dot={false}
                style={glow(NEON.mint)}
              />
              <Line
                type="monotone"
                dataKey="gas"
                name="Gas"
                stroke={NEON.amber}
                strokeWidth={2.5}
                dot={false}
                style={glow(NEON.amber)}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
        {!series.length && <p className="text-sm text-muted">No realized trades in this period yet.</p>}
      </Card>
      <div className="grid gap-6 xl:grid-cols-3">
        <Card title="By DEX">
          <div className="h-64" role="img" aria-label="Net profit by DEX">
            <ResponsiveContainer>
              <BarChart data={(a.data?.byDex ?? []).map((d) => ({ name: d.dex, net: plot(d.netProfitUsd) }))}>
                <CartesianGrid stroke={NEON.grid} vertical={false} />
                <XAxis dataKey="name" {...AXIS} />
                <YAxis {...AXIS} />
                <Tooltip {...TOOLTIP} />
                <Bar dataKey="net" name="Net profit" fill={NEON.cyan} radius={[8, 8, 0, 0]} style={glow(NEON.cyan)} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
        <Card title="By strategy">
          <div className="h-64" role="img" aria-label="Net profit by strategy">
            <ResponsiveContainer>
              <BarChart
                data={(a.data?.byStrategy ?? []).map((s) => ({ name: sName(s.strategyId), net: plot(s.netProfitUsd) }))}
              >
                <CartesianGrid stroke={NEON.grid} vertical={false} />
                <XAxis dataKey="name" {...AXIS} />
                <YAxis {...AXIS} />
                <Tooltip {...TOOLTIP} />
                <Bar
                  dataKey="net"
                  name="Net profit"
                  fill={NEON.violet}
                  radius={[8, 8, 0, 0]}
                  style={glow(NEON.violet)}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
        <Card title="Profit distribution (per trade)">
          <div className="h-64" role="img" aria-label="Number of trades per profit bucket">
            <ResponsiveContainer>
              <BarChart data={dist}>
                <CartesianGrid stroke={NEON.grid} vertical={false} />
                <XAxis dataKey="bucket" {...AXIS} fontSize={10} />
                <YAxis allowDecimals={false} {...AXIS} />
                <Tooltip contentStyle={TOOLTIP.contentStyle} />
                <Bar
                  dataKey="trades"
                  name="Trades"
                  fill={NEON.magenta}
                  radius={[8, 8, 0, 0]}
                  style={glow(NEON.magenta)}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      </div>
    </div>
  );
}
