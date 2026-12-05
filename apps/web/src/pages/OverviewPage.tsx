import { Link } from "react-router";
import { useAccount, useBalance, useChainId } from "wagmi";
import { HealthCard } from "../components/HealthCard";
import { KindValue, StatusBadge } from "../components/ui/badges";
import { Card, PageHeader, Stat } from "../components/ui/primitives";
import { useExecutor } from "../hooks/executor";
import { useAnalytics, useNetworks, useOpportunities, useStrategies, useTrades } from "../hooks/queries";
import { useAuth } from "../lib/auth";
import { explorerTx, formatAmount, formatUsd, shortAddress, timeAgo } from "../lib/format";
import { pageMeta } from "../lib/pages";

/** Overview (P6.6): portfolio + platform activity. Profit figures are REALIZED (receipts) and say so. */
export function OverviewPage() {
  const meta = pageMeta("/");
  const { session } = useAuth();
  const { address } = useAccount();
  const chainId = useChainId();
  const balance = useBalance({ address, query: { enabled: !!address } });
  const exec = useExecutor(chainId);
  const execBalance = useBalance({ address: exec.executor, query: { enabled: !!exec.executor } });
  const opps = useOpportunities({ status: "ACTIVE", limit: 200 });
  const analytics = useAnalytics("day");
  const strategies = useStrategies();
  const trades = useTrades();
  const networks = useNetworks();
  const t = analytics.data?.totals;
  const active = strategies.data?.items.filter((s) => s.status === "ACTIVE").length;
  const explorer = (cid: number) => networks.data?.items.find((n) => n.chainId === cid)?.explorerUrl;

  return (
    <div className="space-y-6">
      <PageHeader title={meta.title} subtitle={meta.summary} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label="Wallet balance"
          value={
            balance.data ? `${formatAmount(balance.data.value, balance.data.decimals, 4)} ${balance.data.symbol}` : "—"
          }
          hint={address ? shortAddress(address) : "Connect a wallet"}
        />
        <Stat
          label="Executor balance"
          value={
            execBalance.data
              ? `${formatAmount(execBalance.data.value, execBalance.data.decimals, 4)} ${execBalance.data.symbol}`
              : "—"
          }
          hint={exec.executor ? shortAddress(exec.executor) : "No executor on this network"}
        />
        <Stat label="Opportunities detected" value={opps.data ? opps.data.items.length : "—"} hint="Active now, live" />
        <Stat
          label="Active strategies"
          value={session ? (active ?? "—") : "—"}
          hint={session ? `${strategies.data?.items.length ?? 0} total` : "Sign in"}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label="Total volume"
          value={t ? formatUsd(t.volumeUsd) : "—"}
          hint="Realized input, USD at detection price"
        />
        <Stat
          label="Realized profit"
          value={t ? <KindValue kind="REALIZED">{formatUsd(t.netProfitUsd)}</KindValue> : "—"}
          tone={t && t.netProfitUsd.startsWith("-") ? "bad" : "good"}
          hint={t ? `Gas spent ${formatUsd(t.gasCostUsd)}` : "Sign in to see your results"}
        />
        <Stat
          label="Successful trades"
          value={t ? t.confirmed : "—"}
          tone="good"
          hint={t ? `${Math.round(t.successRate * 100)}% success rate` /* float-ok: ratio display */ : undefined}
        />
        <Stat
          label="Failed trades"
          value={t ? t.failed : "—"}
          tone={t && t.failed > 0 ? "bad" : undefined}
          hint={t ? `${t.executions} executions` : undefined}
        />
      </div>
      <div className="grid gap-6 xl:grid-cols-3">
        <Card
          title="Recent transactions"
          className="xl:col-span-2"
          actions={
            <Link to="/history" className="text-sm text-accent">
              View all
            </Link>
          }
        >
          {!session ? (
            <p className="text-sm text-muted">Sign in to see your transactions.</p>
          ) : trades.data && trades.data.items.length > 0 ? (
            <ul className="divide-y divide-line">
              {trades.data.items.slice(0, 8).map((tr) => {
                const tx = tr.transactions[0];
                const href = tx ? explorerTx(explorer(tx.chainId), tx.hash) : null;
                return (
                  <li key={tr.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span className="flex items-center gap-2">
                      <StatusBadge status={tr.status} />
                      {tx ? (
                        href ? (
                          <a className="font-mono text-accent" href={href} target="_blank" rel="noreferrer noopener">
                            {shortAddress(tx.hash)}
                          </a>
                        ) : (
                          <span className="font-mono">{shortAddress(tx.hash)}</span>
                        )
                      ) : (
                        <span className="text-muted">no tx</span>
                      )}
                      <span className="text-muted">{tr.mode}</span>
                    </span>
                    <span className="flex items-center gap-3">
                      {tr.profit ? (
                        <KindValue kind="REALIZED">{formatUsd(tr.profit.netProfitUsd)}</KindValue>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                      <span className="text-xs text-muted">{timeAgo(tr.createdAt)}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-muted">No trades yet. Pick one on the Opportunities page.</p>
          )}
        </Card>
        <HealthCard />
      </div>
    </div>
  );
}
