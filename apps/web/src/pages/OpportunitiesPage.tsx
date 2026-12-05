import type { ColumnDef } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { OpportunitySummary } from "@arb/shared";
import { ResultKindBadge, RiskBadge, StatusBadge } from "../components/ui/badges";
import { bigintSort, DataTable, usdSort } from "../components/ui/DataTable";
import { Button, Field, Input, PageHeader, Select } from "../components/ui/primitives";
import { useLiveOpportunities } from "../hooks/live";
import { type OpportunityFilters, useNetworks, useOpportunities } from "../hooks/queries";
import { useNow } from "../hooks/useNow";
import { formatAmount, formatBps, formatUsd, timeAgo } from "../lib/format";
import { pageMeta } from "../lib/pages";

/** "buy on A, sell on B" price of the route's first and last hop, as tokenOut per tokenIn (display). */
export function hopPrice(h: OpportunitySummary["route"][number]): string {
  if (h.amountIn === "0") return "—";
  // exact rational → fixed 6 decimals using bigint
  const num = BigInt(h.expectedOut) * 10n ** BigInt(h.tokenIn.decimals) * 1_000_000n;
  const den = BigInt(h.amountIn) * 10n ** BigInt(h.tokenOut.decimals);
  return formatAmount(num / den, 6, 6);
}

const SORTS = ["profit", "recent", "risk"] as const;

/** Opportunities (P6.7): live table, every column from §5, filters, age indicator, auto-expiry. */
export function OpportunitiesPage() {
  const meta = pageMeta("/opportunities");
  const navigate = useNavigate();
  const networks = useNetworks();
  const [filters, setFilters] = useState<OpportunityFilters>({ status: "ACTIVE", sort: "profit" });
  const q = useOpportunities(filters);
  const now = useNow();
  const chainIds = useMemo(
    () =>
      filters.chainId
        ? [filters.chainId]
        : (networks.data?.items.filter((n) => n.verified || n.isLocal).map((n) => n.chainId) ?? []),
    [filters.chainId, networks.data],
  );
  useLiveOpportunities(chainIds);

  const netList = networks.data?.items;
  const columns = useMemo<Array<ColumnDef<OpportunitySummary>>>(() => {
    const netName = (id: number) => netList?.find((n) => n.chainId === id)?.name ?? String(id);
    return [
      {
        id: "pair",
        header: "Pair",
        accessorFn: (o) => o.route.map((h) => h.tokenIn.symbol).join("/"),
        cell: ({ row: { original: o } }) => (
          <span className="flex items-center gap-2">
            <span className="font-medium">
              {[...o.route.map((h) => h.tokenIn.symbol), o.startToken.symbol].join(" → ")}
            </span>
            {o.isDemo && <ResultKindBadge kind="DEMO" />}
          </span>
        ),
      },
      { id: "network", header: "Network", accessorFn: (o) => netName(o.chainId) },
      { id: "buy", header: "Buy on", accessorFn: (o) => o.route[0]?.dex ?? "" },
      { id: "sell", header: "Sell on", accessorFn: (o) => o.route.at(-1)?.dex ?? "" },
      {
        id: "buyPrice",
        header: "Buy price",
        enableSorting: false,
        cell: ({ row: { original: o } }) =>
          o.route[0] ? `${hopPrice(o.route[0])} ${o.route[0].tokenOut.symbol}` : "—",
      },
      {
        id: "sellPrice",
        header: "Sell price",
        enableSorting: false,
        cell: ({ row: { original: o } }) => {
          const h = o.route.at(-1);
          return h ? `${hopPrice(h)} ${h.tokenOut.symbol}` : "—";
        },
      },
      {
        id: "size",
        header: "Trade size",
        accessorFn: (o) => o.amountIn,
        sortingFn: (a, b) => bigintSort(a.original.amountIn, b.original.amountIn),
        cell: ({ row: { original: o } }) =>
          `${formatAmount(o.amountIn, o.startToken.decimals, 4)} ${o.startToken.symbol}`,
      },
      {
        id: "liq",
        header: "Liquidity",
        accessorFn: (o) => o.minLiquidityUsd,
        sortingFn: (a, b) => usdSort(a.original.minLiquidityUsd, b.original.minLiquidityUsd),
        cell: ({ row: { original: o } }) => formatUsd(o.minLiquidityUsd, 0),
      },
      {
        id: "gross",
        header: "Gross",
        accessorFn: (o) => o.grossProfit,
        sortingFn: (a, b) =>
          bigintSort(a.original.grossProfit.replace("-", ""), b.original.grossProfit.replace("-", "")),
        cell: ({ row: { original: o } }) =>
          `${formatAmount(o.grossProfit, o.startToken.decimals)} ${o.startToken.symbol}`,
      },
      {
        id: "net",
        header: "Est. net",
        accessorFn: (o) => o.netProfitUsd,
        sortingFn: (a, b) => usdSort(a.original.netProfitUsd, b.original.netProfitUsd),
        cell: ({ row: { original: o } }) => (
          <span className="flex items-center gap-2">
            <span className={o.netProfitUsd?.startsWith("-") ? "text-bad" : "text-good"}>
              {formatUsd(o.netProfitUsd)}
            </span>
            <ResultKindBadge kind={o.isDemo ? "DEMO" : o.resultKind} />
          </span>
        ),
      },
      {
        id: "pct",
        header: "Profit %",
        accessorFn: (o) => o.profitBps,
        cell: ({ row: { original: o } }) => formatBps(o.profitBps),
      },
      {
        id: "gas",
        header: "Gas",
        accessorFn: (o) => o.gasCostUsd,
        sortingFn: (a, b) => usdSort(a.original.gasCostUsd, b.original.gasCostUsd),
        cell: ({ row: { original: o } }) => formatUsd(o.gasCostUsd),
      },
      {
        id: "slip",
        header: "Price impact",
        accessorFn: (o) => o.priceImpactBps,
        cell: ({ row: { original: o } }) => formatBps(o.priceImpactBps),
      },
      {
        id: "risk",
        header: "Risk",
        accessorFn: (o) => o.riskScore,
        cell: ({ row: { original: o } }) => <RiskBadge score={o.riskScore} />,
      },
      {
        id: "age",
        header: "Age",
        accessorFn: (o) => o.detectedAt,
        cell: ({ row: { original: o } }) => {
          const left = new Date(o.expiresAt).getTime() - now;
          const expired = o.status !== "ACTIVE" || left <= 0;
          return (
            <span
              className={expired ? "text-muted line-through" : left < 10_000 ? "text-warn" : ""}
              title={`Expires ${new Date(o.expiresAt).toLocaleTimeString()}`}
            >
              {timeAgo(o.detectedAt, now)}
            </span>
          );
        },
      },
      {
        id: "status",
        header: "Status",
        accessorFn: (o) => o.status,
        cell: ({ row: { original: o } }) => (
          <StatusBadge
            status={o.status === "ACTIVE" && new Date(o.expiresAt).getTime() <= now ? "EXPIRED" : o.status}
          />
        ),
      },
      {
        id: "act",
        header: "",
        enableSorting: false,
        cell: ({ row: { original: o } }) => (
          <span className="flex gap-2" onClick={(e) => e.stopPropagation()}>
            <Link className="text-accent" to={`/routes/${o.id}`}>
              Route
            </Link>
            {!o.isDemo && o.status === "ACTIVE" && (
              <Link className="text-accent" to={`/terminal?opportunity=${o.id}`}>
                Trade
              </Link>
            )}
          </span>
        ),
      },
    ];
  }, [now, netList]);

  const set = (patch: Partial<OpportunityFilters>) => setFilters((f) => ({ ...f, ...patch }));
  return (
    <div className="space-y-5">
      <PageHeader
        title={meta.title}
        subtitle={meta.summary}
        actions={<span className="text-sm text-muted">{q.data ? `${q.data.items.length} shown` : ""}</span>}
      />
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Network">
          {(id) => (
            <Select
              id={id}
              value={filters.chainId ?? ""}
              onChange={(e) => set({ chainId: e.target.value ? Number(e.target.value) : undefined })}
            >
              <option value="">All networks</option>
              {networks.data?.items.map((n) => (
                <option key={n.chainId} value={n.chainId}>
                  {n.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Type">
          {(id) => (
            <Select id={id} value={filters.type ?? ""} onChange={(e) => set({ type: e.target.value || undefined })}>
              <option value="">Any</option>
              <option value="SIMPLE">Simple (2 hops)</option>
              <option value="TRIANGULAR">Triangular</option>
              <option value="MULTI_HOP">Multi-hop</option>
            </Select>
          )}
        </Field>
        <Field label="Min net profit (USD)">
          {(id) => (
            <Input
              id={id}
              inputMode="decimal"
              className="w-32"
              value={filters.minProfitUsd ?? ""}
              onChange={(e) =>
                set({
                  minProfitUsd: /^\d*\.?\d*$/.test(e.target.value) ? e.target.value || undefined : filters.minProfitUsd,
                })
              }
            />
          )}
        </Field>
        <Field label="DEX">
          {(id) => (
            <Input
              id={id}
              className="w-36"
              placeholder="e.g. uniswap-v3"
              value={filters.dex ?? ""}
              onChange={(e) => set({ dex: e.target.value || undefined })}
            />
          )}
        </Field>
        <Field label="Status">
          {(id) => (
            <Select id={id} value={filters.status ?? "ACTIVE"} onChange={(e) => set({ status: e.target.value })}>
              <option value="ACTIVE">Active</option>
              <option value="EXECUTED">Executed</option>
              <option value="EXPIRED">Expired</option>
            </Select>
          )}
        </Field>
        <Field label="Sort (server)">
          {(id) => (
            <Select
              id={id}
              value={filters.sort ?? "profit"}
              onChange={(e) => set({ sort: SORTS.find((x) => x === e.target.value) })}
            >
              <option value="profit">Profit</option>
              <option value="recent">Most recent</option>
              <option value="risk">Lowest risk</option>
            </Select>
          )}
        </Field>
        <Button variant="ghost" onClick={() => setFilters({ status: "ACTIVE", sort: "profit" })}>
          Reset
        </Button>
      </div>
      {q.error && (
        <p role="alert" className="text-sm text-bad">
          Could not load opportunities: {q.error.message}
        </p>
      )}
      <DataTable
        label="Opportunities"
        data={q.data?.items ?? []}
        columns={columns}
        rowKey={(o) => o.id}
        filterPlaceholder="Search token, DEX…"
        onRowClick={(o) => void navigate(`/routes/${o.id}`)}
        empty={
          q.isLoading
            ? "Loading…"
            : "No opportunities match. Profitable windows are rare and short: the list updates live."
        }
      />
      <p className="text-xs text-muted">
        Est. net is the engine's exact-math estimate after gas and fees (ESTIMATED) until simulated on-chain. Profit is
        not guaranteed.
      </p>
    </div>
  );
}
