import { PROFIT_DISCLAIMER, type SimulationResult } from "@arb/shared";
import { formatAmount } from "../../lib/format";
import { ResultKindBadge } from "../ui/badges";
import { Button } from "../ui/primitives";

/**
 * "What you're about to sign" (docs/ux/capital-modes.md §5). Every value comes from the SIMULATED result.
 * Minimum profit and worst case are always visible; a stale simulation disables Sign; demo rows never sign.
 */
export function SignReviewPanel({
  sim,
  routeLabel,
  token,
  decimals,
  capitalLabel,
  needsApproval,
  stale,
  isDemo,
  nativeSymbol,
  busy,
  onSign,
  onResimulate,
  onCancel,
}: {
  sim: SimulationResult;
  routeLabel: string;
  token: string;
  decimals: number;
  capitalLabel: string;
  needsApproval: boolean;
  stale: boolean;
  isDemo: boolean;
  nativeSymbol: string;
  busy: boolean;
  onSign: () => void;
  onResimulate: () => void;
  onCancel: () => void;
}) {
  const gasWei = sim.breakdown["gasCostNative"];
  const worst = typeof gasWei === "string" ? `${formatAmount(gasWei, 18, 6)} ${nativeSymbol}` : "unknown";
  return (
    <section
      aria-labelledby="sign-h"
      className="glass relative overflow-hidden rounded-2xl border-accent/40 p-6 shadow-[0_0_50px_-18px_rgb(34_211_238_/_0.55)]"
    >
      <h3 id="sign-h" className="text-gradient mb-4 text-lg font-bold">
        What you're about to sign
      </h3>
      <ol className="mb-4 space-y-1 text-sm">
        {needsApproval && (
          <li>
            Step 1 of 2 · Approve exactly {formatAmount(sim.amountIn, decimals)} {token} for your executor
          </li>
        )}
        <li>{needsApproval ? "Step 2 of 2" : "Step 1 of 1"} · Execute arbitrage</li>
      </ol>
      <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
        <dt className="text-muted">Route</dt>
        <dd>{routeLabel}</dd>
        <dt className="text-muted">Capital</dt>
        <dd>{capitalLabel}</dd>
        <dt className="text-muted">Simulated</dt>
        <dd className="flex items-center gap-2">
          <span className="tabular-nums">
            {formatAmount(sim.netProfit, decimals)} {token} net
          </span>
          <ResultKindBadge kind={sim.resultKind} />
          <span className="text-xs text-muted">block {sim.blockNumber}</span>
        </dd>
        <dt className="text-muted">Minimum</dt>
        <dd>
          the contract reverts unless profit ≥ {formatAmount(sim.minProfit, decimals)} {token}
        </dd>
        <dt className="text-muted">Deadline</dt>
        <dd>
          {sim.deadline
            ? `reverts if not mined by ${new Date(Number(sim.deadline) * 1000).toLocaleTimeString()} (chain time: about a minute to confirm in your wallet, then two blocks)`
            : "set when the transaction is built"}
        </dd>
        <dt className="text-muted">Worst case</dt>
        <dd>transaction reverts, you pay gas ≈ {worst}</dd>
      </dl>
      <p role="note" className="mt-4 rounded-lg border border-warn/30 bg-warn/10 p-3 text-xs text-warn">
        ⚠ {PROFIT_DISCLAIMER}
      </p>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        {isDemo ? (
          <Button disabled>Demo only: execution disabled</Button>
        ) : stale ? (
          <Button variant="secondary" onClick={onResimulate}>
            Re-simulate (result is stale)
          </Button>
        ) : (
          <Button onClick={onSign} disabled={busy || !sim.txRequest}>
            {busy ? "Check your wallet…" : needsApproval ? "Approve & sign" : "Sign"}
          </Button>
        )}
      </div>
    </section>
  );
}
