import { Link, useNavigate, useParams } from "react-router";
import { ProfitWaterfall } from "../components/domain/ProfitWaterfall";
import { RouteGraph } from "../components/domain/RouteGraph";
import { KindValue, ResultKindBadge, RiskBadge, StatusBadge } from "../components/ui/badges";
import { Button, Card, EmptyState, PageHeader, Select, Stat } from "../components/ui/primitives";
import { useNetworks, useOpportunities, useOpportunity } from "../hooks/queries";
import { explorerAddress, formatAmount, formatBps, formatUsd, shortAddress } from "../lib/format";
import { pageMeta } from "../lib/pages";

/** Route Explorer (P6.8): graph, per-hop amounts and fees, impact/risk indicators, profit waterfall. */
export function RouteExplorerPage() {
  const meta = pageMeta("/routes");
  const { id } = useParams();
  const navigate = useNavigate();
  const list = useOpportunities({ status: "ACTIVE", limit: 50 });
  const q = useOpportunity(id);
  const networks = useNetworks();
  const o = q.data;
  const net = networks.data?.items.find((n) => n.chainId === o?.chainId);
  const kind = o?.isDemo ? "DEMO" : (o?.resultKind ?? "ESTIMATED");

  return (
    <div className="space-y-6">
      <PageHeader
        title={meta.title}
        subtitle={meta.summary}
        actions={
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted">Opportunity</span>
            <Select
              aria-label="Choose opportunity"
              className="w-80"
              value={id ?? ""}
              onChange={(e) => void navigate(`/routes/${e.target.value}`)}
            >
              <option value="">Choose…</option>
              {list.data?.items.map((x) => (
                <option key={x.id} value={x.id}>
                  {[...x.route.map((h) => h.tokenIn.symbol), x.startToken.symbol].join("→")} ·{" "}
                  {formatUsd(x.netProfitUsd)} · {x.dexes.join("/")}
                </option>
              ))}
            </Select>
          </label>
        }
      />
      {!id && (
        <EmptyState title="Pick an opportunity">Select one above, or click a row on the Opportunities page.</EmptyState>
      )}
      {q.error && (
        <p role="alert" className="text-bad">
          {q.error.message}
        </p>
      )}
      {o && (
        <>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <StatusBadge status={o.status} />
            <ResultKindBadge kind={kind} />
            <span className="text-muted">
              {net?.name ?? o.chainId} · block {o.blockNumber} · {o.type}
            </span>
            {!o.isDemo && o.status === "ACTIVE" && (
              <Link to={`/terminal?opportunity=${o.id}`} className="ml-auto">
                <Button>Open in Trading Terminal</Button>
              </Link>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
            <Stat
              label="Input"
              value={`${formatAmount(o.amountIn, o.startToken.decimals, 4)} ${o.startToken.symbol}`}
            />
            <Stat
              label="Output"
              value={`${formatAmount(o.expectedOut, o.startToken.decimals, 4)} ${o.startToken.symbol}`}
            />
            <Stat
              label="Est. net"
              value={<KindValue kind={kind}>{formatUsd(o.netProfitUsd)}</KindValue>}
              tone={o.netProfitUsd?.startsWith("-") ? "bad" : "good"}
              hint={`${formatAmount(o.netProfit, o.startToken.decimals)} ${o.startToken.symbol}`}
            />
            <Stat
              label="Price impact"
              value={formatBps(o.priceImpactBps)}
              tone={o.priceImpactBps > 100 ? "warn" : undefined}
              hint={`slippage allowance ${formatBps(o.slippageBps)}`}
            />
            <Stat
              label="Risk"
              value={<RiskBadge score={o.riskScore} />}
              hint={`thinnest pool ${formatUsd(o.minLiquidityUsd, 0)}`}
            />
          </div>
          <div className="grid gap-6 xl:grid-cols-5">
            <Card title="Route" className="xl:col-span-3">
              <RouteGraph route={o.route} />
            </Card>
            <Card title="Profit waterfall" className="xl:col-span-2">
              <ProfitWaterfall
                breakdown={{
                  grossProfit: o.grossProfit,
                  gasCostInToken:
                    typeof o.breakdown["gasCostInToken"] === "string" ? o.breakdown["gasCostInToken"] : "0",
                  flashLoanFee: o.flashLoanFee,
                  netProfit: o.netProfit,
                }}
                decimals={o.startToken.decimals}
                token={o.startToken.symbol}
              />
              <p className="mt-2 text-xs text-muted">
                Gas {formatUsd(o.gasCostUsd)} ({formatAmount(o.gasCostNative, 18, 6)} {net?.nativeToken ?? "native"}).
                Flash fee shown for the default funding mode.
              </p>
            </Card>
          </div>
          <Card title="Hops">
            <table className="w-full text-left text-sm" aria-label="Route hops">
              <thead className="text-xs uppercase text-muted">
                <tr>
                  <th scope="col" className="py-2">
                    #
                  </th>
                  <th scope="col">DEX</th>
                  <th scope="col">Pool</th>
                  <th scope="col">In</th>
                  <th scope="col">Expected out</th>
                  <th scope="col">Min out</th>
                  <th scope="col">Fee</th>
                </tr>
              </thead>
              <tbody>
                {o.route.map((h) => {
                  const href = explorerAddress(net?.explorerUrl, h.pool);
                  return (
                    <tr key={h.hopIndex} className="border-t border-line">
                      <td className="py-2">{h.hopIndex + 1}</td>
                      <td>{h.dex}</td>
                      <td className="font-mono">
                        {href ? (
                          <a className="text-accent" href={href} target="_blank" rel="noreferrer noopener">
                            {shortAddress(h.pool)}
                          </a>
                        ) : (
                          shortAddress(h.pool)
                        )}
                      </td>
                      <td className="tabular-nums">
                        {formatAmount(h.amountIn, h.tokenIn.decimals)} {h.tokenIn.symbol}
                      </td>
                      <td className="tabular-nums">
                        {formatAmount(h.expectedOut, h.tokenOut.decimals)} {h.tokenOut.symbol}
                      </td>
                      <td className="tabular-nums">
                        {formatAmount(h.minOut, h.tokenOut.decimals)} {h.tokenOut.symbol}
                      </td>
                      <td>{formatBps(h.feeBps)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </div>
  );
}
