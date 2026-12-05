import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useWriteContract } from "wagmi";
import { arbExecutorAbi } from "@arb/contracts-sdk";
import { AUTOMATION_ACKNOWLEDGEMENTS, EXECUTION_MODE_COPY, KillSwitchStateSchema, StrategySchema } from "@arb/shared";
import { CreateExecutorButton, ExecutorSummary } from "../components/domain/ExecutorPanel";
import { FundingModeSelector } from "../components/domain/FundingModeSelector";
import { SignInRequired } from "../components/domain/WalletBar";
import { FundingBadge, KindValue, StatusBadge } from "../components/ui/badges";
import { useToast } from "../components/ui/overlay";
import { Button, Card, EmptyState, Field, Input, PageHeader, Select, Stepper } from "../components/ui/primitives";
import { useChainTx } from "../hooks/chainTx";
import { useExecutor } from "../hooks/executor";
import { keys, useKillSwitch, useNetworks, useStrategies, useTokens, useTrades } from "../hooks/queries";
import { maybeAddress } from "../lib/address";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { formatAmount, formatUsd, timeAgo } from "../lib/format";
import { type StrategyWizard, strategyWizardSchema, wizardToConfig, wizardToOperatorLimits } from "../lib/forms";
import { pageMeta } from "../lib/pages";

/** Strategies (P6.10): list + start/stop, emergency stop (kill switch + on-chain pause), history, wizard. */
export function StrategiesPage() {
  const meta = pageMeta("/strategies");
  const { session } = useAuth();
  const strategies = useStrategies();
  const trades = useTrades();
  const kill = useKillSwitch();
  const qc = useQueryClient();
  const toast = useToast();
  const [wizard, setWizard] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  if (!session) {
    return (
      <div className="space-y-6">
        <PageHeader title={meta.title} subtitle={meta.summary} />
        <SignInRequired what="your strategies" />
      </div>
    );
  }

  async function setStatus(id: string, action: "start" | "stop") {
    try {
      await api.post(`/strategies/${id}/${action}`, StrategySchema);
      toast(action === "start" ? "Strategy started" : "Strategy stopped", "good");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
    await qc.invalidateQueries({ queryKey: keys.strategies });
  }

  async function toggleKill(enabled: boolean) {
    try {
      await api.post("/me/kill-switch", KillSwitchStateSchema, {
        enabled,
        reason: enabled ? "emergency stop from dashboard" : "released from dashboard",
      });
      toast(
        enabled
          ? "Emergency stop engaged: every strategy stopped, no new automated trades."
          : "Kill switch released. Start strategies again individually.",
        enabled ? "bad" : "good",
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
    await qc.invalidateQueries({ queryKey: keys.killSwitch });
    await qc.invalidateQueries({ queryKey: keys.strategies });
  }

  const history = trades.data?.items.filter((t) => t.strategyId && (!selected || t.strategyId === selected)) ?? [];
  return (
    <div className="space-y-6">
      <PageHeader
        title={meta.title}
        subtitle={meta.summary}
        actions={
          <div className="flex gap-2">
            {kill.data?.enabled ? (
              <Button variant="secondary" onClick={() => void toggleKill(false)}>
                Release kill switch
              </Button>
            ) : (
              <Button
                variant="danger"
                onClick={() => void toggleKill(true)}
                title="Stops every strategy and blocks new automated trades"
              >
                Emergency stop
              </Button>
            )}
            <Button onClick={() => setWizard(true)}>New strategy</Button>
          </div>
        }
      />
      {kill.data?.enabled && (
        <p role="alert" className="rounded-xl border border-bad/40 bg-bad/10 p-4 text-sm text-bad">
          Kill switch engaged{kill.data.reason ? `: ${kill.data.reason}` : ""}. Automated trading is blocked. For an
          instant on-chain stop, also pause your executor (Settings → Executor).
        </p>
      )}
      {wizard && <StrategyWizardCard onDone={() => setWizard(false)} />}
      <Card title="Your strategies">
        {strategies.data?.items.length ? (
          <ul className="divide-y divide-line">
            {strategies.data.items.map((s) => (
              <li
                key={s.id}
                className={`flex flex-wrap items-center justify-between gap-3 py-3 ${selected === s.id ? "bg-panel-2" : ""}`}
              >
                <button
                  type="button"
                  className="text-left"
                  onClick={() => setSelected(selected === s.id ? null : s.id)}
                  aria-pressed={selected === s.id}
                >
                  <div className="flex items-center gap-2 font-medium">
                    {s.name} <StatusBadge status={s.status} />
                  </div>
                  <div className="text-xs text-muted">
                    {EXECUTION_MODE_COPY[s.mode].title} · v{s.version} · min {formatUsd(s.config.minNetProfitUsd)} ·
                    slippage {s.config.maxSlippageBps} bps · networks {s.config.allowedNetworks.join(", ")} ·{" "}
                    {s.config.useFlashLoan ? "flash loans" : "own capital"}
                  </div>
                </button>
                <div className="flex gap-2">
                  {s.status === "ACTIVE" ? (
                    <Button variant="secondary" onClick={() => void setStatus(s.id, "stop")}>
                      Stop
                    </Button>
                  ) : (
                    <Button onClick={() => void setStatus(s.id, "start")} disabled={kill.data?.enabled}>
                      Start
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title="No strategies yet">
            Create one to have the platform watch for trades that match your rules.
          </EmptyState>
        )}
      </Card>
      <Card title={selected ? "Execution history (selected strategy)" : "Execution history (all strategies)"}>
        {history.length ? (
          <ul className="divide-y divide-line text-sm">
            {history.slice(0, 50).map((t) => (
              <li key={t.id} className="flex items-center justify-between py-2">
                <span className="flex items-center gap-2">
                  <StatusBadge status={t.status} />
                  <FundingBadge mode={t.fundingMode} />
                  <span>{t.route.tokens.join("→")}</span>
                  {t.errorReason && <span className="text-xs text-bad">{t.errorReason}</span>}
                </span>
                <span className="flex items-center gap-3">
                  {t.profit ? <KindValue kind="REALIZED">{formatUsd(t.profit.netProfitUsd)}</KindValue> : null}
                  <span className="text-xs text-muted">{timeAgo(t.createdAt)}</span>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">No strategy executions yet.</p>
        )}
      </Card>
    </div>
  );
}

const STEPS = ["Basics", "Funding & limits", "Authorization", "Review"];

function StrategyWizardCard({ onDone }: { onDone: () => void }) {
  const networks = useNetworks();
  const qc = useQueryClient();
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [v, setV] = useState<StrategyWizard>({
    name: "",
    mode: "SEMI_AUTO",
    chainId: 0,
    funding: "FLASH_BALANCER",
    tokens: [],
    dexes: [],
    minNetProfitUsd: "5",
    maxTradeSize: "1",
    maxGasGwei: "50",
    maxGasSpendDaily: "0.05",
    maxSlippageBps: 50,
    dailySpendLimitUsd: "100",
    expiryDays: 30,
    acknowledgements: AUTOMATION_ACKNOWLEDGEMENTS.map(() => false),
  });
  const set = (p: Partial<StrategyWizard>) => setV((x) => ({ ...x, ...p }));
  const tokens = useTokens(v.chainId || undefined);
  const exec = useExecutor(v.chainId || undefined);
  const net = networks.data?.items.find((n) => n.chainId === v.chainId);
  const { writeContractAsync } = useWriteContract();
  const { run, busy } = useChainTx(v.chainId || undefined);
  const [authorized, setAuthorized] = useState(false);
  const parsed = strategyWizardSchema.safeParse(v);
  const issues = parsed.success
    ? {}
    : Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message]));
  const automated = v.mode === "AUTOMATED";

  const stepOk = [
    !issues["name"] && !issues["chainId"],
    !issues["funding"] &&
      !issues["tokens"] &&
      !issues["maxTradeSize"] &&
      !["minNetProfitUsd", "maxGasGwei", "maxGasSpendDaily", "dailySpendLimitUsd", "maxSlippageBps"].some(
        (k) => issues[k],
      ),
    !automated || (!issues["acknowledgements"] && !!exec.executor && authorized),
    parsed.success,
  ];

  async function authorize() {
    const executor = exec.executor;
    const operator = maybeAddress(net?.operatorAddress);
    if (!parsed.success || !executor || !operator) return;
    const limits = wizardToOperatorLimits(parsed.data, BigInt(Math.floor(Date.now() / 1000))); // float-ok: unix seconds
    const ok = await run("Authorize operator", () =>
      writeContractAsync({
        address: executor,
        abi: arbExecutorAbi,
        functionName: "setOperator",
        args: [operator, limits],
        chainId: v.chainId,
      }),
    );
    if (ok) {
      setAuthorized(true);
      await exec.refetch();
    }
  }

  async function create() {
    if (!parsed.success) return;
    try {
      await api.post("/strategies", StrategySchema, {
        name: parsed.data.name,
        mode: parsed.data.mode,
        ...(exec.executor ? { executorAddress: exec.executor } : {}),
        config: wizardToConfig(parsed.data),
      });
      toast("Strategy created (stopped). Start it from the list when ready.", "good");
      await qc.invalidateQueries({ queryKey: keys.strategies });
      onDone();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
  }

  const first = v.tokens[0];
  return (
    <Card
      title="New strategy"
      actions={
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      }
    >
      <div className="mb-5">
        <Stepper steps={STEPS} current={step} />
      </div>
      {step === 0 && (
        <div className="grid gap-4 md:grid-cols-3">
          <Field label="Name" error={v.name ? issues["name"] : undefined}>
            {(id) => <Input id={id} value={v.name} onChange={(e) => set({ name: e.target.value })} />}
          </Field>
          <Field label="Network" error={v.chainId ? issues["chainId"] : undefined}>
            {(id) => (
              <Select
                id={id}
                value={v.chainId || ""}
                onChange={(e) => set({ chainId: Number(e.target.value), tokens: [] })}
              >
                <option value="">Choose…</option>
                {networks.data?.items
                  .filter((n) => n.verified || n.isLocal)
                  .map((n) => (
                    <option key={n.chainId} value={n.chainId}>
                      {n.name}
                    </option>
                  ))}
              </Select>
            )}
          </Field>
          <fieldset className="md:col-span-3">
            <legend className="mb-2 text-xs font-medium text-muted">Execution mode</legend>
            <div className="grid gap-3 md:grid-cols-3">
              {(["MANUAL", "SEMI_AUTO", "AUTOMATED"] as const).map((m) => (
                <label
                  key={m}
                  className={`cursor-pointer rounded-xl border p-4 text-sm ${v.mode === m ? "border-accent bg-accent/10" : "border-line"}`}
                >
                  <input
                    type="radio"
                    name="mode"
                    className="mr-2"
                    checked={v.mode === m}
                    onChange={() =>
                      set({
                        mode: m,
                        funding: m === "AUTOMATED" && v.funding === "USER" ? "FLASH_BALANCER" : v.funding,
                      })
                    }
                  />
                  <span className="font-semibold">{EXECUTION_MODE_COPY[m].title}</span>
                  <p className="mt-1 text-muted">{EXECUTION_MODE_COPY[m].description}</p>
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      )}
      {step === 1 && (
        <div className="space-y-5">
          <FundingModeSelector
            value={v.funding}
            onChange={(f) => set({ funding: f })}
            execution={v.mode}
            values={{
              amountIn: v.maxTradeSize,
              token: first?.symbol ?? "token",
              gasCost: "network gas",
              executorBalance: "?",
            }}
          />
          {issues["funding"] && (
            <p role="alert" className="text-sm text-bad">
              {issues["funding"]}
            </p>
          )}
          <fieldset>
            <legend className="mb-2 text-xs font-medium text-muted">
              Start tokens the strategy may trade {automated && "(required)"}
            </legend>
            <div className="flex max-h-40 flex-wrap gap-2 overflow-auto">
              {tokens.data?.items
                .filter((t) => t.isAllowlisted)
                .map((t) => {
                  const on = v.tokens.some((x) => x.address === t.address);
                  return (
                    <label
                      key={t.id}
                      className={`cursor-pointer rounded-full border px-3 py-1 text-sm ${on ? "border-accent bg-accent/10" : "border-line"}`}
                    >
                      <input
                        type="checkbox"
                        className="sr-only"
                        checked={on}
                        onChange={() =>
                          set({
                            tokens: on
                              ? v.tokens.filter((x) => x.address !== t.address)
                              : [...v.tokens, { address: t.address, symbol: t.symbol, decimals: t.decimals }],
                          })
                        }
                      />
                      {t.symbol}
                    </label>
                  );
                })}
              {!tokens.data?.items.length && <span className="text-sm text-muted">Choose a network first.</span>}
            </div>
            {issues["tokens"] && (
              <p role="alert" className="mt-1 text-xs text-bad">
                {issues["tokens"]}
              </p>
            )}
          </fieldset>
          <div className="grid gap-4 md:grid-cols-3">
            <Field label="Minimum net profit (USD)" error={issues["minNetProfitUsd"]}>
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={v.minNetProfitUsd}
                  onChange={(e) => set({ minNetProfitUsd: e.target.value })}
                />
              )}
            </Field>
            <Field
              label={`Max trade size${first ? ` (${first.symbol})` : ""}`}
              error={issues["maxTradeSize"]}
              hint="Per trade; the on-chain daily cap is 10× this."
            >
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={v.maxTradeSize}
                  onChange={(e) => set({ maxTradeSize: e.target.value })}
                />
              )}
            </Field>
            <Field label="Max slippage (bps)" error={issues["maxSlippageBps"]}>
              {(id) => (
                <Input
                  id={id}
                  inputMode="numeric"
                  value={v.maxSlippageBps}
                  onChange={(e) => set({ maxSlippageBps: Number(e.target.value) || 0 })}
                />
              )}
            </Field>
            <Field label="Max gas price (gwei)" error={issues["maxGasGwei"]}>
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={v.maxGasGwei}
                  onChange={(e) => set({ maxGasGwei: e.target.value })}
                />
              )}
            </Field>
            <Field label={`Daily gas budget (${net?.nativeToken ?? "native"})`} error={issues["maxGasSpendDaily"]}>
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={v.maxGasSpendDaily}
                  onChange={(e) => set({ maxGasSpendDaily: e.target.value })}
                />
              )}
            </Field>
            <Field label="Daily spend limit (USD)" error={issues["dailySpendLimitUsd"]}>
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={v.dailySpendLimitUsd}
                  onChange={(e) => set({ dailySpendLimitUsd: e.target.value })}
                />
              )}
            </Field>
          </div>
        </div>
      )}
      {step === 2 && (
        <div className="space-y-4 text-sm">
          {!automated ? (
            <p className="text-muted">
              {v.mode === "MANUAL" ? "Manual" : "Semi-automated"} strategies need no on-chain authorization: you sign
              every trade yourself.
            </p>
          ) : (
            <>
              <p>
                Automated trading gives the platform operator <strong>limited</strong> permission on{" "}
                <strong>your</strong> executor. The contract enforces these limits; the operator can never withdraw.
              </p>
              <div className="glass rounded-2xl p-4">
                {exec.executor ? <ExecutorSummary chainId={v.chainId} /> : <CreateExecutorButton chainId={v.chainId} />}
                <ul className="mt-3 list-disc space-y-1 pl-5 text-muted">
                  <li>
                    Operator:{" "}
                    <span className="font-mono">{net?.operatorAddress ?? "not configured on this network"}</span>
                  </li>
                  <li>
                    Expires after{" "}
                    <Input
                      aria-label="Authorization expiry (days)"
                      className="inline w-20"
                      inputMode="numeric"
                      value={v.expiryDays}
                      onChange={(e) => set({ expiryDays: Number(e.target.value) || 0 })}
                    />{" "}
                    days {issues["expiryDays"] && <span className="text-bad">{issues["expiryDays"]}</span>}
                  </li>
                  {v.tokens.map((t) => (
                    <li key={t.address}>
                      {t.symbol}: max {v.maxTradeSize} per trade,{" "}
                      {(() => {
                        try {
                          return formatAmount(
                            wizardToOperatorLimits(v, 0n).tokens.find((x) => x.token === t.address)!.dailyCap,
                            t.decimals,
                          );
                        } catch {
                          return "?";
                        }
                      })()}{" "}
                      per day
                    </li>
                  ))}
                </ul>
              </div>
              <fieldset className="space-y-2">
                <legend className="mb-1 font-medium">Before you continue</legend>
                {AUTOMATION_ACKNOWLEDGEMENTS.map((a, i) => (
                  <label key={a} className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={v.acknowledgements[i] ?? false}
                      onChange={(e) =>
                        set({ acknowledgements: v.acknowledgements.map((x, j) => (j === i ? e.target.checked : x)) })
                      }
                    />
                    {a}
                  </label>
                ))}
              </fieldset>
              <Button
                onClick={() => void authorize()}
                disabled={
                  !exec.executor ||
                  !net?.operatorAddress ||
                  !!issues["acknowledgements"] ||
                  !!issues["tokens"] ||
                  !!busy ||
                  authorized
                }
              >
                {authorized
                  ? "✓ Operator authorized"
                  : busy
                    ? "Authorizing…"
                    : "Authorize operator (signs setOperator)"}
              </Button>
            </>
          )}
        </div>
      )}
      {step === 3 && parsed.success && (
        <dl className="grid grid-cols-[12rem_1fr] gap-y-2 text-sm">
          <dt className="text-muted">Name</dt>
          <dd>{v.name}</dd>
          <dt className="text-muted">Mode</dt>
          <dd>{EXECUTION_MODE_COPY[v.mode].title}</dd>
          <dt className="text-muted">Network</dt>
          <dd>{net?.name}</dd>
          <dt className="text-muted">Funding</dt>
          <dd>
            <FundingBadge mode={v.funding} />
          </dd>
          <dt className="text-muted">Tokens</dt>
          <dd>{v.tokens.map((t) => t.symbol).join(", ") || "any allowlisted"}</dd>
          <dt className="text-muted">Limits</dt>
          <dd>
            min {formatUsd(v.minNetProfitUsd)}, max {v.maxTradeSize} {first?.symbol ?? ""}/trade, ≤ {v.maxGasGwei} gwei,{" "}
            {v.maxGasSpendDaily} {net?.nativeToken} gas/day, {formatUsd(v.dailySpendLimitUsd)}/day, {v.maxSlippageBps}{" "}
            bps slippage
          </dd>
        </dl>
      )}
      <div className="mt-6 flex justify-between">
        <Button variant="ghost" disabled={step === 0} onClick={() => setStep((s) => s - 1)}>
          Back
        </Button>
        {step < 3 ? (
          <Button disabled={!stepOk[step]} onClick={() => setStep((s) => s + 1)}>
            Next
          </Button>
        ) : (
          <Button disabled={!parsed.success} onClick={() => void create()}>
            Create strategy
          </Button>
        )}
      </div>
    </Card>
  );
}
