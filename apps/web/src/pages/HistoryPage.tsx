import type { ColumnDef } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import type { z } from "zod";
import type { TradeSchema } from "@arb/shared";
import { SignInRequired } from "../components/domain/WalletBar";
import { FundingBadge, KindValue, StatusBadge } from "../components/ui/badges";
import { DataTable, usdSort } from "../components/ui/DataTable";
import { Button, Field, PageHeader, Select } from "../components/ui/primitives";
import { useNetworks, useTrades } from "../hooks/queries";
import { useAuth } from "../lib/auth";
import { downloadCsv, toCsv } from "../lib/csv";
import { explorerTx, formatAmount, formatUsd, shortAddress } from "../lib/format";
import { pageMeta } from "../lib/pages";

type Trade = z.infer<typeof TradeSchema>;

/** History (P6.11): every execution with REALIZED results; CSV export of exactly what is shown. */
export function HistoryPage() {
  const meta = pageMeta("/history");
  const { session } = useAuth();
  const trades = useTrades();
  const networks = useNetworks();
  const [status, setStatus] = useState("");
  const netList = networks.data?.items;
  const rows = (trades.data?.items ?? []).filter((t) => !status || t.status === status);

  const columns = useMemo<Array<ColumnDef<Trade>>>(() => {
    const net = (id: number) => netList?.find((n) => n.chainId === id);
    return [
      {
        id: "time",
        header: "Time",
        accessorFn: (t) => t.createdAt,
        cell: ({ row: { original: t } }) => new Date(t.createdAt).toLocaleString(),
      },
      {
        id: "hash",
        header: "Tx hash",
        enableSorting: false,
        cell: ({ row: { original: t } }) => {
          const tx = t.transactions.at(-1);
          if (!tx) return <span className="text-muted">—</span>;
          const href = explorerTx(net(tx.chainId)?.explorerUrl, tx.hash);
          return href ? (
            <a className="font-mono text-accent" href={href} target="_blank" rel="noreferrer noopener">
              {shortAddress(tx.hash)}
            </a>
          ) : (
            <span className="font-mono">{shortAddress(tx.hash)}</span>
          );
        },
      },
      { id: "network", header: "Network", accessorFn: (t) => net(t.chainId)?.name ?? String(t.chainId) },
      {
        id: "route",
        header: "Route",
        accessorFn: (t) => `${[...t.route.tokens, t.startToken.symbol].join("→")} (${t.route.dexes.join(", ")})`,
      },
      {
        id: "mode",
        header: "Mode",
        accessorFn: (t) => t.mode,
        cell: ({ row: { original: t } }) => (
          <span className="flex items-center gap-2">
            {t.mode}
            <FundingBadge mode={t.fundingMode} />
          </span>
        ),
      },
      {
        id: "in",
        header: "Input",
        enableSorting: false,
        cell: ({ row: { original: t } }) =>
          t.profit ? `${formatAmount(t.profit.amountIn, t.startToken.decimals, 4)} ${t.startToken.symbol}` : "—",
      },
      {
        id: "out",
        header: "Output",
        enableSorting: false,
        cell: ({ row: { original: t } }) =>
          t.profit ? `${formatAmount(t.profit.amountOut, t.startToken.decimals, 4)} ${t.startToken.symbol}` : "—",
      },
      {
        id: "gas",
        header: "Gas",
        accessorFn: (t) => t.profit?.gasCostUsd,
        sortingFn: (a, b) => usdSort(a.original.profit?.gasCostUsd, b.original.profit?.gasCostUsd),
        cell: ({ row: { original: t } }) =>
          t.profit
            ? `${formatAmount(t.profit.gasCostNative, 18, 6)} ${net(t.chainId)?.nativeToken ?? ""} (${formatUsd(t.profit.gasCostUsd)})`
            : "—",
      },
      {
        id: "fee",
        header: "Flash fee",
        enableSorting: false,
        cell: ({ row: { original: t } }) =>
          t.profit ? `${formatAmount(t.profit.flashLoanFee, t.startToken.decimals)} ${t.startToken.symbol}` : "—",
      },
      {
        id: "profit",
        header: "Realized profit",
        accessorFn: (t) => t.profit?.netProfitUsd,
        sortingFn: (a, b) => usdSort(a.original.profit?.netProfitUsd, b.original.profit?.netProfitUsd),
        cell: ({ row: { original: t } }) =>
          t.profit ? (
            <KindValue kind="REALIZED">
              <span className={t.profit.netProfit.startsWith("-") ? "text-bad" : "text-good"}>
                {formatAmount(t.profit.netProfit, t.startToken.decimals)} {t.startToken.symbol} (
                {formatUsd(t.profit.netProfitUsd)})
              </span>
            </KindValue>
          ) : (
            <span className="text-muted">—</span>
          ),
      },
      {
        id: "status",
        header: "Status",
        accessorFn: (t) => t.status,
        cell: ({ row: { original: t } }) => (
          <span title={t.errorReason ?? undefined}>
            <StatusBadge status={t.status} />
          </span>
        ),
      },
    ];
  }, [netList]);

  function exportCsv() {
    const header = [
      "time",
      "tx_hash",
      "chain_id",
      "route",
      "dexes",
      "mode",
      "funding",
      "status",
      "token",
      "amount_in",
      "amount_out",
      "gas_native",
      "gas_usd",
      "flash_fee",
      "net_profit",
      "net_profit_usd",
      "result_kind",
      "error",
    ];
    const body = rows.map((t) => {
      const d = t.startToken.decimals;
      const p = t.profit;
      return [
        t.createdAt,
        t.transactions.at(-1)?.hash ?? "",
        t.chainId,
        [...t.route.tokens, t.startToken.symbol].join(">"),
        t.route.dexes.join("|"),
        t.mode,
        t.fundingMode,
        t.status,
        t.startToken.symbol,
        p ? formatAmount(p.amountIn, d, d).replaceAll(",", "") : "",
        p ? formatAmount(p.amountOut, d, d).replaceAll(",", "") : "",
        p ? formatAmount(p.gasCostNative, 18, 18).replaceAll(",", "") : "",
        p?.gasCostUsd ?? "",
        p ? formatAmount(p.flashLoanFee, d, d).replaceAll(",", "") : "",
        p ? formatAmount(p.netProfit, d, d).replaceAll(",", "") : "",
        p?.netProfitUsd ?? "",
        p ? "REALIZED" : "",
        t.errorReason ?? "",
      ];
    });
    downloadCsv(`trades-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(header, body));
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title={meta.title}
        subtitle={meta.summary}
        actions={
          session && (
            <Button variant="secondary" onClick={exportCsv} disabled={!rows.length}>
              Export CSV
            </Button>
          )
        }
      />
      {!session ? (
        <SignInRequired what="your transaction history" />
      ) : (
        <>
          <Field label="Status">
            {(id) => (
              <Select id={id} className="w-56" value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All</option>
                {["PENDING_SIGNATURE", "SUBMITTED", "CONFIRMED", "REVERTED", "DROPPED", "FAILED"].map((s) => (
                  <option key={s} value={s}>
                    {s.replaceAll("_", " ")}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <DataTable
            label="Transactions"
            data={rows}
            columns={columns}
            rowKey={(t) => t.id}
            filterPlaceholder="Search hash, route…"
            initialSort={[{ id: "time", desc: true }]}
            empty={trades.isLoading ? "Loading…" : "No transactions yet."}
          />
        </>
      )}
    </div>
  );
}
