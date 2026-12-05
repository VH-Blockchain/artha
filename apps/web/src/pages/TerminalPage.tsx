import { useReducer, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { erc20Abi, maxUint256 } from "viem";
import {
  useAccount,
  useChainId,
  usePublicClient,
  useReadContract,
  useSendTransaction,
  useSwitchChain,
  useWriteContract,
} from "wagmi";
import { z } from "zod";
import {
  EXECUTION_MODE_COPY,
  type FundingMode,
  type OpportunityDetailSchema,
  SimulationResultSchema,
  type SimulationResult,
  TradeSchema,
  TxRequestSchema,
  UNLIMITED_APPROVAL_WARNING,
} from "@arb/shared";
import { CreateExecutorButton, ExecutorSummary } from "../components/domain/ExecutorPanel";
import { FundingModeSelector } from "../components/domain/FundingModeSelector";
import { SignReviewPanel } from "../components/domain/SignReviewPanel";
import { SignInRequired } from "../components/domain/WalletBar";
import { KindValue, ResultKindBadge } from "../components/ui/badges";
import { usdSort } from "../components/ui/DataTable";
import { useToast } from "../components/ui/overlay";
import {
  Button,
  Card,
  EmptyState,
  ExternalLink,
  Field,
  Input,
  PageHeader,
  Select,
  Stepper,
} from "../components/ui/primitives";
import { useExecutor, useTokenBalances } from "../hooks/executor";
import { useNetworks, useOpportunities, useOpportunity } from "../hooks/queries";
import { useNow } from "../hooks/useNow";
import { toAddress, toHex, ZERO_ADDRESS } from "../lib/address";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { explorerTx, formatAmount, formatUsd } from "../lib/format";
import { terminalFormSchema, toRaw } from "../lib/forms";
import { pageMeta } from "../lib/pages";
import { loadSettings } from "../lib/settings";
import { txReducer, walletErrorMessage } from "../lib/txMachine";

const STALE_AFTER_MS = 30_000;

/** " (InsufficientProfit)" from the API's decoded revert, or "" when unknown. */
function revertLabel(revert: unknown): string {
  if (typeof revert !== "object" || revert === null) return "";
  if ("name" in revert && typeof revert.name === "string") return ` (${revert.name})`;
  if ("message" in revert && typeof revert.message === "string") return ` (${revert.message.slice(0, 80)})`;
  return "";
}
const ManualExecuteSchema = z.object({
  kind: z.literal("manual"),
  trade: TradeSchema,
  txRequest: TxRequestSchema,
  simulation: SimulationResultSchema,
});

/**
 * Trading Terminal (P6.9). Order is fixed: choose → simulate (eth_call of the real tx) → review exactly what is
 * signed → approve (exact amount by default) → sign → pending → confirmed/reverted, with an explorer link.
 * The wallet always signs; the platform never holds a key for MANUAL trades.
 */
export function TerminalPage() {
  const meta = pageMeta("/terminal");
  const [params, setParams] = useSearchParams();
  const oppId = params.get("opportunity") ?? undefined;
  const { session } = useAuth();
  const { isConnected } = useAccount();
  const list = useOpportunities({ status: "ACTIVE", limit: 100 });
  const oppQ = useOpportunity(oppId);
  const o = oppQ.data;
  const networks = useNetworks();
  const net = networks.data?.items.find((n) => n.chainId === o?.chainId);

  return (
    <div className="space-y-6">
      <PageHeader title={meta.title} subtitle={meta.summary} />
      <Card title="1 · Opportunity">
        <div className="flex flex-wrap items-end gap-4">
          <Field label="Opportunity">
            {(id) => (
              <Select
                id={id}
                className="w-96"
                value={oppId ?? ""}
                onChange={(e) => setParams(e.target.value ? { opportunity: e.target.value } : {})}
              >
                <option value="">Choose an active opportunity…</option>
                {list.data?.items
                  .filter((x) => !x.isDemo)
                  .map((x) => (
                    <option key={x.id} value={x.id}>
                      {[...x.route.map((h) => h.tokenIn.symbol), x.startToken.symbol].join("→")} · {x.dexes.join("/")} ·{" "}
                      {formatUsd(x.netProfitUsd)}
                    </option>
                  ))}
              </Select>
            )}
          </Field>
          {o && (
            <span className="flex items-center gap-2 pb-2 text-sm">
              <span className="text-muted">{net?.name}</span>
              <KindValue kind={o.isDemo ? "DEMO" : o.resultKind}>{formatUsd(o.netProfitUsd)} est. net</KindValue>
              <Link className="text-accent" to={`/routes/${o.id}`}>
                View route
              </Link>
            </span>
          )}
        </div>
        {!oppId && (
          <p className="mt-3 text-sm text-muted">
            Tip: use “Trade” on the Opportunities page to land here with the row selected.
          </p>
        )}
        {oppQ.error && (
          <p role="alert" className="mt-3 text-sm text-bad">
            {oppQ.error.message}
          </p>
        )}
        {o?.isDemo && (
          <p className="mt-3 text-sm text-demo">🧪 Demo opportunity: it can be inspected but never executed.</p>
        )}
      </Card>
      {o && (!session || !isConnected) && <SignInRequired what="simulation and execution" />}
      {/* keyed: a different opportunity starts from fresh defaults and an idle transaction */}
      {o && session && isConnected && <TradePanel key={o.id} o={o} />}
      {!oppId && list.data?.items.length === 0 && (
        <EmptyState title="No active opportunities right now">They appear live on the Opportunities page.</EmptyState>
      )}
    </div>
  );
}

type Opportunity = z.infer<typeof OpportunityDetailSchema>;

function TradePanel({ o }: { o: Opportunity }) {
  const { address, isConnected } = useAccount();
  const walletChain = useChainId();
  const { switchChain, isPending: switching } = useSwitchChain();
  const toast = useToast();
  const networks = useNetworks();
  const net = networks.data?.items.find((n) => n.chainId === o.chainId);
  const exec = useExecutor(o.chainId);
  const [settings] = useState(loadSettings);
  const client = usePublicClient({ chainId: o.chainId });
  const { writeContractAsync } = useWriteContract();
  const { sendTransactionAsync } = useSendTransaction();
  const token = toAddress(o.startToken.address);

  const [amount, setAmount] = useState(() =>
    formatAmount(o.amountIn, o.startToken.decimals, o.startToken.decimals).replaceAll(",", ""),
  );
  const [slippageBps, setSlippageBps] = useState(String(settings.defaultSlippageBps));
  const [minProfitUsd, setMinProfitUsd] = useState(settings.defaultMinProfitUsd);
  const [funding, setFunding] = useState<FundingMode>(settings.defaultFunding);
  const [unlimited, setUnlimited] = useState(false);
  const [confirmUnlimited, setConfirmUnlimited] = useState(false);
  const [sim, setSim] = useState<{ result: SimulationResult; at: number; inputs: string } | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [tx, dispatch] = useReducer(txReducer, { step: "idle" });
  const now = useNow();
  const decimals = o.startToken.decimals;
  const form = terminalFormSchema(decimals).safeParse({ amount, slippageBps, minProfitUsd });
  const errors = form.success ? {} : Object.fromEntries(form.error.issues.map((i) => [String(i.path[0]), i.message]));
  const inputsKey = `${amount}|${slippageBps}|${minProfitUsd}|${funding}|${exec.executor ?? ""}`;
  const stale = !!sim && (now - sim.at > STALE_AFTER_MS || sim.inputs !== inputsKey || o.status !== "ACTIVE");
  const wrongNetwork = isConnected && walletChain !== o.chainId;
  const amountRaw = form.success ? toRaw(form.data.amount, decimals) : "0";

  const balances = useTokenBalances(o.chainId, address, [token]);
  const execBalances = useTokenBalances(o.chainId, exec.executor, [token]);
  const walletBal = balances.data?.[0]?.result;
  const execBal = execBalances.data?.[0]?.result;
  const allowance = useReadContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [address ?? ZERO_ADDRESS, exec.executor ?? ZERO_ADDRESS],
    chainId: o.chainId,
    query: { enabled: !!address && !!exec.executor && funding === "USER" },
  });
  const needsApproval = funding === "USER" && (allowance.data ?? 0n) < BigInt(amountRaw);
  const belowMin = !!sim && form.success && usdSort(sim.result.netProfitUsd ?? "-1", form.data.minProfitUsd) < 0;

  async function simulate() {
    if (!form.success) return;
    setSimulating(true);
    setSimError(null);
    try {
      const result = await api.post(`/opportunities/${o.id}/simulate`, SimulationResultSchema, {
        amountIn: amountRaw,
        fundingMode: funding,
        maxSlippageBps: form.data.slippageBps,
        minNetProfitUsd: form.data.minProfitUsd,
        ...(exec.executor ? { executorAddress: exec.executor } : {}),
      });
      setSim({ result, at: Date.now(), inputs: inputsKey });
    } catch (e) {
      setSimError(e instanceof Error ? e.message : String(e));
    } finally {
      setSimulating(false);
    }
  }

  async function sign() {
    if (!sim || !client || !exec.executor || !form.success) return;
    try {
      if (needsApproval) {
        dispatch({ type: "APPROVE_START" });
        const hash = await writeContractAsync({
          address: token,
          abi: erc20Abi,
          functionName: "approve",
          args: [exec.executor, unlimited ? maxUint256 : BigInt(amountRaw)],
          chainId: o.chainId,
        });
        dispatch({ type: "APPROVE_SENT", hash });
        const r = await client.waitForTransactionReceipt({ hash });
        if (r.status !== "success") throw new Error("approval reverted");
        await allowance.refetch();
        dispatch({ type: "APPROVE_DONE" });
      }
      dispatch({ type: "SIGN_START" });
      const ex = await api.post("/arbitrage/execute", ManualExecuteSchema, {
        opportunityId: o.id,
        mode: "MANUAL",
        fundingMode: funding,
        amountIn: amountRaw,
        maxSlippageBps: form.data.slippageBps,
        minNetProfitUsd: form.data.minProfitUsd,
        executorAddress: exec.executor,
      });
      const r = ex.txRequest;
      const hash = await sendTransactionAsync({
        chainId: r.chainId,
        to: toAddress(r.to),
        data: toHex(r.data),
        value: BigInt(r.value),
        gas: BigInt(r.gas),
        maxFeePerGas: BigInt(r.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(r.maxPriorityFeePerGas),
      });
      dispatch({ type: "SENT", hash });
      // Tell the API (tracker + REALIZED record); a failure here does not affect the on-chain tx.
      await api
        .patch(`/trades/${ex.trade.id}`, TradeSchema, { txHash: hash })
        .catch((e: unknown) => toast(`Trade saved without hash: ${walletErrorMessage(e)}`, "bad"));
      const receipt = await client.waitForTransactionReceipt({ hash });
      dispatch({
        type: "MINED",
        success: receipt.status === "success",
        blockNumber: receipt.blockNumber.toString(),
        reason: receipt.status === "success" ? undefined : "reverted on-chain (prices moved or min profit not met)",
      });
      toast(
        receipt.status === "success" ? "Trade confirmed" : "Trade reverted: only gas was spent",
        receipt.status === "success" ? "good" : "bad",
      );
    } catch (e) {
      dispatch({ type: "ERROR", error: walletErrorMessage(e) });
    }
  }

  const steps =
    needsApproval || tx.step === "approving"
      ? ["Approve", "Sign", "Pending", "Confirmed"]
      : ["Sign", "Pending", "Confirmed"];
  const offset = steps.length === 4 ? 1 : 0;
  const current =
    tx.step === "approving"
      ? 0
      : tx.step === "signing"
        ? offset
        : tx.step === "pending"
          ? offset + 1
          : tx.step === "confirmed"
            ? offset + 3
            : tx.step === "reverted"
              ? offset + 2
              : tx.step === "failed"
                ? tx.at === "approve"
                  ? 0
                  : offset
                : -1;
  const txHash = "hash" in tx ? tx.hash : undefined;
  const values = {
    amountIn: amount,
    token: o.startToken.symbol,
    gasCost: formatUsd(o.gasCostUsd),
    executorBalance: execBal === undefined ? "?" : formatAmount(execBal, decimals),
    network: net?.name ?? "",
  };

  return (
    <div className="space-y-6">
      {wrongNetwork && (
        <div
          role="alert"
          className="flex items-center justify-between rounded-xl border border-warn/40 bg-warn/10 p-4 text-sm text-warn"
        >
          Your wallet is on another network. This opportunity is on {net?.name ?? o.chainId}.
          <Button variant="secondary" disabled={switching} onClick={() => switchChain({ chainId: o.chainId })}>
            Switch to {net?.name ?? o.chainId}
          </Button>
        </div>
      )}
      <Card title="2 · Trade parameters">
        <p className="mb-4 text-sm text-muted">{EXECUTION_MODE_COPY.MANUAL.description}</p>
        <div className="grid gap-4 md:grid-cols-3">
          <Field
            label={`Amount (${o.startToken.symbol})`}
            error={errors["amount"]}
            hint={
              walletBal !== undefined
                ? `Wallet: ${formatAmount(walletBal, decimals)} ${o.startToken.symbol}`
                : undefined
            }
          >
            {(id) => <Input id={id} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
          </Field>
          <Field
            label="Max slippage (bps)"
            error={errors["slippageBps"]}
            hint={Number(slippageBps) > 100 ? "Above 1%: you may get a much worse price." : "50 bps = 0.5%"}
          >
            {(id) => (
              <Input id={id} inputMode="numeric" value={slippageBps} onChange={(e) => setSlippageBps(e.target.value)} />
            )}
          </Field>
          <Field
            label="Minimum net profit (USD)"
            error={errors["minProfitUsd"]}
            hint="Enforced on-chain: the transaction reverts rather than earn less."
          >
            {(id) => (
              <Input
                id={id}
                inputMode="decimal"
                value={minProfitUsd}
                onChange={(e) => setMinProfitUsd(e.target.value)}
              />
            )}
          </Field>
        </div>
        <div className="mt-6">
          <FundingModeSelector
            value={funding}
            onChange={setFunding}
            options={sim?.result.fundingOptions}
            execution="MANUAL"
            values={values}
          />
        </div>
        {!exec.loading && !exec.executor && (
          <div className="glass mt-4 flex items-center justify-between gap-4 rounded-2xl p-4 text-sm">
            <span>
              You need your own executor contract on {net?.name} to trade (you own it; only you can withdraw).
            </span>
            <CreateExecutorButton chainId={o.chainId} />
          </div>
        )}
        {exec.executor && (
          <div className="mt-4">
            <ExecutorSummary chainId={o.chainId} />
          </div>
        )}
        {funding === "INTERNAL" && execBal !== undefined && (
          <p className="mt-2 text-xs text-muted">
            Executor holds {formatAmount(execBal, decimals)} {o.startToken.symbol}.
          </p>
        )}
        <div className="mt-6 flex items-center gap-3">
          <Button onClick={() => void simulate()} disabled={!form.success || simulating || o.isDemo}>
            {simulating ? "Simulating…" : sim ? "Re-simulate" : "Simulate"}
          </Button>
          {sim && (
            <span className="text-xs text-muted">
              simulated {Math.round((now - sim.at) / 1000) /* float-ok: seconds display */}s ago at block{" "}
              {sim.result.blockNumber}
            </span>
          )}
        </div>
        {simError && (
          <p role="alert" className="mt-3 text-sm text-bad">
            Simulation failed: {simError}
          </p>
        )}
      </Card>

      {sim && (
        <Card title="3 · Review & sign">
          <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
            <ResultKindBadge kind={sim.result.resultKind} />
            {sim.result.onchain && !sim.result.onchain.ok && (
              <span className="text-bad">
                The on-chain simulation reverted{revertLabel(sim.result.onchain.revert)}: signing this would only cost
                gas. Prices may have moved; re-simulate.
              </span>
            )}
            {!sim.result.txRequest && !sim.result.onchain && (
              <span className="text-warn">ESTIMATED only: create an executor to simulate the real transaction.</span>
            )}
            {belowMin && <span className="text-warn">Below your minimum of {formatUsd(minProfitUsd)}.</span>}
          </div>
          {tx.step === "idle" || tx.step === "failed" ? (
            <SignReviewPanel
              sim={sim.result}
              routeLabel={`${[...o.route.map((h) => h.tokenIn.symbol), o.startToken.symbol].join(" → ")} via ${o.dexes.join(", ")}`}
              token={o.startToken.symbol}
              decimals={decimals}
              capitalLabel={
                funding === "USER"
                  ? `${amount} ${o.startToken.symbol} from your wallet`
                  : funding === "INTERNAL"
                    ? `${amount} ${o.startToken.symbol} from your executor`
                    : `flash loan of ${amount} ${o.startToken.symbol}`
              }
              needsApproval={needsApproval}
              stale={stale}
              isDemo={o.isDemo}
              nativeSymbol={net?.nativeToken ?? "ETH"}
              busy={false}
              onSign={() => {
                if (wrongNetwork) return switchChain({ chainId: o.chainId });
                if (belowMin || (sim.result.onchain && !sim.result.onchain.ok))
                  return toast("Not signing: the simulation is below your minimum or reverted.", "bad");
                void sign();
              }}
              onResimulate={() => void simulate()}
              onCancel={() => setSim(null)}
            />
          ) : null}
          {needsApproval && (tx.step === "idle" || tx.step === "failed") && (
            <div className="mt-3 text-sm">
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={unlimited}
                  onChange={(e) => (e.target.checked ? setConfirmUnlimited(true) : setUnlimited(false))}
                />
                Approve unlimited instead of exactly {amount} {o.startToken.symbol}
              </label>
              {confirmUnlimited && (
                <div
                  role="alertdialog"
                  aria-label="Unlimited approval warning"
                  className="mt-2 rounded-lg border border-bad/40 bg-bad/10 p-3"
                >
                  <p className="text-bad">{UNLIMITED_APPROVAL_WARNING}</p>
                  <div className="mt-2 flex gap-2">
                    <Button variant="secondary" onClick={() => setConfirmUnlimited(false)}>
                      Approve exactly
                    </Button>
                    <Button
                      variant="danger"
                      onClick={() => {
                        setUnlimited(true);
                        setConfirmUnlimited(false);
                      }}
                    >
                      I understand, approve unlimited
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          {tx.step !== "idle" && (
            <div className="mt-4 space-y-3">
              <Stepper steps={steps} current={current} failed={tx.step === "failed" || tx.step === "reverted"} />
              {tx.step === "approving" && <p className="text-sm text-muted">Confirm the approval in your wallet…</p>}
              {tx.step === "signing" && <p className="text-sm text-muted">Confirm the transaction in your wallet…</p>}
              {tx.step === "pending" && <p className="text-sm">Submitted. Waiting to be mined…</p>}
              {tx.step === "confirmed" && (
                <p className="text-sm text-good">
                  Confirmed in block {tx.blockNumber}. The realized profit appears in History once tracked.
                </p>
              )}
              {tx.step === "reverted" && (
                <p className="text-sm text-bad">Reverted: {tx.reason}. Your capital is untouched; gas was spent.</p>
              )}
              {tx.step === "failed" && (
                <p role="alert" className="text-sm text-bad">
                  {tx.error}
                </p>
              )}
              {txHash && (
                <p className="text-sm">
                  Transaction <ExternalLink href={explorerTx(net?.explorerUrl, txHash)}>{txHash}</ExternalLink>
                </p>
              )}
              {(tx.step === "confirmed" || tx.step === "reverted") && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    dispatch({ type: "RESET" });
                    setSim(null);
                  }}
                >
                  New trade
                </Button>
              )}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
