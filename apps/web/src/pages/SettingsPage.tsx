import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type Address, erc20Abi, isAddress } from "viem";
import { useNow } from "../hooks/useNow";
import { toAddress } from "../lib/address";
import { useAccount, useChainId, useReadContract, useWriteContract } from "wagmi";
import { z } from "zod";
import { arbExecutorAbi } from "@arb/contracts-sdk";
import { type ApiKeyScope, CreatedApiKeySchema, FUNDING_CARDS, type FundingMode } from "@arb/shared";
import { CreateExecutorButton } from "../components/domain/ExecutorPanel";
import { SignInRequired } from "../components/domain/WalletBar";
import { useToast } from "../components/ui/overlay";
import { Button, Card, ExternalLink, Field, Input, PageHeader, Select } from "../components/ui/primitives";
import { useChainTx } from "../hooks/chainTx";
import { useExecutor, useTokenBalances } from "../hooks/executor";
import { keys, useApiKeys, useNetworks, useNotifications, useTokens } from "../hooks/queries";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { explorerAddress, formatAmount, shortAddress, timeAgo } from "../lib/format";
import { toRaw } from "../lib/forms";
import { pageMeta } from "../lib/pages";
import { type ClientSettings, loadSettings, saveSettings } from "../lib/settings";

/** Settings (P6.13): wallet, networks + custom RPC, defaults, executor controls, notifications, API keys. */
export function SettingsPage() {
  const meta = pageMeta("/settings");
  const { session } = useAuth();
  return (
    <div className="space-y-6">
      <PageHeader title={meta.title} subtitle={meta.summary} />
      <div className="grid gap-6 xl:grid-cols-2">
        <WalletCard />
        <DefaultsCard />
      </div>
      <ExecutorCard />
      <NetworksCard />
      {session ? (
        <div className="grid gap-6 xl:grid-cols-2">
          <NotificationsCard />
          <ApiKeysCard />
        </div>
      ) : (
        <SignInRequired what="notifications and API keys" />
      )}
    </div>
  );
}

function WalletCard() {
  const { address, connector } = useAccount();
  const chainId = useChainId();
  const networks = useNetworks();
  const { session } = useAuth();
  return (
    <Card title="Wallet">
      <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
        <dt className="text-muted">Address</dt>
        <dd className="font-mono">{address ?? "not connected"}</dd>
        <dt className="text-muted">Wallet</dt>
        <dd>{connector?.name ?? "—"}</dd>
        <dt className="text-muted">Network</dt>
        <dd>{networks.data?.items.find((n) => n.chainId === chainId)?.name ?? chainId}</dd>
        <dt className="text-muted">Session</dt>
        <dd>{session ? `signed in (${session.user.role})` : "not signed in"}</dd>
      </dl>
    </Card>
  );
}

const FUNDING_MODES: FundingMode[] = ["USER", "INTERNAL", "FLASH_BALANCER", "FLASH_AAVE"];

function DefaultsCard() {
  const toast = useToast();
  const [s, setS] = useState<ClientSettings>(loadSettings);
  const valid =
    Number.isInteger(s.defaultSlippageBps) &&
    s.defaultSlippageBps >= 1 &&
    s.defaultSlippageBps <= 1000 &&
    /^\d+(\.\d+)?$/.test(s.defaultMinProfitUsd);
  return (
    <Card title="Execution defaults">
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Default max slippage (bps)" error={valid ? undefined : "1–1000 bps and a numeric minimum"}>
          {(id) => (
            <Input
              id={id}
              inputMode="numeric"
              value={s.defaultSlippageBps}
              onChange={(e) => setS({ ...s, defaultSlippageBps: Number(e.target.value) || 0 })}
            />
          )}
        </Field>
        <Field label="Default minimum profit (USD)">
          {(id) => (
            <Input
              id={id}
              inputMode="decimal"
              value={s.defaultMinProfitUsd}
              onChange={(e) => setS({ ...s, defaultMinProfitUsd: e.target.value })}
            />
          )}
        </Field>
        <Field label="Default funding mode">
          {(id) => (
            <Select
              id={id}
              value={s.defaultFunding}
              onChange={(e) =>
                setS({ ...s, defaultFunding: FUNDING_MODES.find((m) => m === e.target.value) ?? s.defaultFunding })
              }
            >
              {FUNDING_MODES.map((m) => (
                <option key={m} value={m}>
                  {FUNDING_CARDS[m].title}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <label className="flex items-center gap-2 pt-5 text-sm">
          <input
            type="checkbox"
            checked={s.privateSubmission}
            onChange={(e) => setS({ ...s, privateSubmission: e.target.checked })}
          />
          Prefer private submission (where the network supports it)
        </label>
      </div>
      <div className="mt-4 flex justify-end">
        <Button
          disabled={!valid}
          onClick={() => {
            saveSettings(s);
            toast("Defaults saved in this browser", "good");
          }}
        >
          Save
        </Button>
      </div>
    </Card>
  );
}

function NetworksCard() {
  const networks = useNetworks();
  const toast = useToast();
  const [s, setS] = useState<ClientSettings>(loadSettings);
  const bad = Object.entries(s.customRpc).filter(([, u]) => u && !/^(https?|wss?):\/\//.test(u));
  return (
    <Card title="Networks & custom RPC">
      <p className="mb-3 text-sm text-muted">
        Custom RPC URLs are used by your wallet connection only and stay in this browser. Reload after saving.
      </p>
      <table className="w-full text-left text-sm" aria-label="Networks">
        <thead className="text-xs uppercase text-muted">
          <tr>
            <th scope="col" className="py-2">
              Network
            </th>
            <th scope="col">Chain id</th>
            <th scope="col">Status</th>
            <th scope="col">DEXes</th>
            <th scope="col">Flash loans</th>
            <th scope="col">Custom RPC</th>
          </tr>
        </thead>
        <tbody>
          {networks.data?.items.map((n) => (
            <tr key={n.chainId} className="border-t border-line">
              <td className="py-2">{n.name}</td>
              <td>{n.chainId}</td>
              <td>
                {n.verified ? (
                  <span className="text-good">verified</span>
                ) : n.isLocal ? (
                  <span className="text-sim">local</span>
                ) : (
                  <span className="text-muted">unverified</span>
                )}
              </td>
              <td>{n.dexCount}</td>
              <td>{n.flashLoanProviders.join(", ") || "—"}</td>
              <td>
                <Input
                  aria-label={`Custom RPC for ${n.name}`}
                  placeholder="https://…"
                  value={s.customRpc[String(n.chainId)] ?? ""}
                  onChange={(e) =>
                    setS({ ...s, customRpc: { ...s.customRpc, [String(n.chainId)]: e.target.value.trim() } })
                  }
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {bad.length > 0 && (
        <p role="alert" className="mt-2 text-sm text-bad">
          RPC URLs must start with http(s):// or ws(s)://
        </p>
      )}
      <div className="mt-4 flex justify-end">
        <Button
          disabled={bad.length > 0}
          onClick={() => {
            saveSettings({ ...loadSettings(), customRpc: s.customRpc });
            toast("Saved. Reload the page to use the new RPC URLs.", "good");
          }}
        >
          Save RPC URLs
        </Button>
      </div>
    </Card>
  );
}

function ExecutorCard() {
  const chainId = useChainId();
  const { address } = useAccount();
  const exec = useExecutor(chainId);
  const tokens = useTokens(chainId);
  const allow = (tokens.data?.items ?? []).filter((t) => t.isAllowlisted).slice(0, 20);
  const execBal = useTokenBalances(
    chainId,
    exec.executor,
    allow.map((t) => toAddress(t.address)),
  );
  const { writeContractAsync } = useWriteContract();
  const { run, busy } = useChainTx(chainId);
  const [wToken, setWToken] = useState("");
  const [wAmount, setWAmount] = useState("");
  const isOwner = !!address && !!exec.owner && address.toLowerCase() === exec.owner.toLowerCase();
  const now = BigInt(Math.floor(useNow(30_000) / 1000)); // float-ok: unix seconds
  const operatorLive =
    !!exec.operator &&
    exec.operator !== "0x0000000000000000000000000000000000000000" &&
    (exec.operatorExpiry ?? 0n) > now;
  const executor = exec.executor;
  const write = (label: string, functionName: "pause" | "unpause" | "revokeOperator") =>
    executor &&
    void run(label, () => writeContractAsync({ address: executor, abi: arbExecutorAbi, functionName, chainId })).then(
      () => exec.refetch(),
    );
  const wt = allow.find((t) => t.address === wToken);
  let wRaw: bigint | null = null;
  try {
    wRaw = wt && wAmount ? BigInt(toRaw(wAmount, wt.decimals)) : null;
  } catch {
    wRaw = null;
  }

  return (
    <Card title={`Executor (${exec.network?.name ?? chainId})`}>
      {!address ? (
        <p className="text-sm text-muted">Connect a wallet to manage your executor.</p>
      ) : exec.loading ? (
        <p className="text-sm text-muted">Reading…</p>
      ) : !executor ? (
        <div className="flex items-center justify-between text-sm">
          <span>You have no executor on this network. It holds your trading capital; only you can withdraw.</span>
          <CreateExecutorButton chainId={chainId} />
        </div>
      ) : (
        <div className="space-y-5 text-sm">
          <dl className="grid grid-cols-[10rem_1fr] gap-y-2">
            <dt className="text-muted">Address</dt>
            <dd>
              <ExternalLink href={explorerAddress(exec.network?.explorerUrl, executor)}>{executor}</ExternalLink>
            </dd>
            <dt className="text-muted">Owner</dt>
            <dd className="font-mono">
              {exec.owner ? shortAddress(exec.owner) : "?"} {isOwner && <span className="text-good">(you)</span>}
            </dd>
            <dt className="text-muted">Operator</dt>
            <dd>
              {operatorLive ? (
                <>
                  {shortAddress(exec.operator!)} until{" "}
                  {new Date(Number(exec.operatorExpiry!) * 1000).toLocaleString() /* float-ok: timestamp */}
                </>
              ) : (
                "none (no automated trading)"
              )}
            </dd>
            <dt className="text-muted">State</dt>
            <dd>
              {exec.paused ? (
                <span className="font-semibold text-warn">PAUSED: no trades can execute</span>
              ) : (
                <span className="text-good">active</span>
              )}
            </dd>
          </dl>
          <div className="flex flex-wrap gap-2">
            {exec.paused ? (
              <Button disabled={!isOwner || !!busy} onClick={() => write("Unpause", "unpause")}>
                Unpause
              </Button>
            ) : (
              <Button
                variant="danger"
                disabled={!!busy}
                onClick={() => write("Pause", "pause")}
                title="Instant on-chain stop for every trade from this executor"
              >
                Pause (instant stop)
              </Button>
            )}
            <Button
              variant="secondary"
              disabled={!isOwner || !operatorLive || !!busy}
              onClick={() => write("Revoke operator", "revokeOperator")}
            >
              Revoke operator
            </Button>
          </div>
          <div>
            <h3 className="mb-2 font-semibold">Balances & withdraw</h3>
            <table className="w-full text-left" aria-label="Executor balances">
              <thead className="text-xs uppercase text-muted">
                <tr>
                  <th scope="col" className="py-1">
                    Token
                  </th>
                  <th scope="col">Executor balance</th>
                  <th scope="col">Your wallet's approval</th>
                </tr>
              </thead>
              <tbody>
                {allow.map((t, i) => {
                  const bal = execBal.data?.[i]?.result;
                  return (
                    <tr key={t.id} className="border-t border-line">
                      <td className="py-1.5">{t.symbol}</td>
                      <td className="tabular-nums">{bal === undefined ? "…" : formatAmount(bal, t.decimals)}</td>
                      <td>
                        <AllowanceCell
                          chainId={chainId}
                          token={toAddress(t.address)}
                          owner={address}
                          spender={executor}
                          decimals={t.decimals}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <Field label="Token">
                {(id) => (
                  <Select id={id} value={wToken} onChange={(e) => setWToken(e.target.value)}>
                    <option value="">Choose…</option>
                    {allow.map((t) => (
                      <option key={t.id} value={t.address}>
                        {t.symbol}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="Amount" error={wAmount && wRaw === null ? "Invalid amount" : undefined}>
                {(id) => (
                  <Input id={id} inputMode="decimal" value={wAmount} onChange={(e) => setWAmount(e.target.value)} />
                )}
              </Field>
              <Button
                disabled={!isOwner || !wt || !wRaw || !!busy}
                onClick={() => {
                  if (!wt || !wRaw) return;
                  const amt = wRaw;
                  void run("Withdraw", () =>
                    writeContractAsync({
                      address: executor,
                      abi: arbExecutorAbi,
                      functionName: "withdraw",
                      args: [toAddress(wt.address), amt, address],
                      chainId,
                    }),
                  ).then(() => execBal.refetch());
                }}
              >
                Withdraw to my wallet
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}

function AllowanceCell({
  chainId,
  token,
  owner,
  spender,
  decimals,
}: {
  chainId: number;
  token: Address;
  owner: Address;
  spender: Address;
  decimals: number;
}) {
  const { writeContractAsync } = useWriteContract();
  const { run, busy } = useChainTx(chainId);
  const [value, setValue] = useState<bigint | null>(null);
  const r = useTokenAllowance(chainId, token, owner, spender);
  const a = value ?? r.data;
  if (a === undefined) return <span className="text-muted">…</span>;
  if (a === 0n) return <span className="text-muted">none</span>;
  return (
    <span className="flex items-center gap-2">
      <span className="tabular-nums">{a > 10n ** 60n ? "unlimited" : formatAmount(a, decimals)}</span>
      <Button
        variant="ghost"
        disabled={!!busy}
        onClick={() =>
          void run("Revoke approval", () =>
            writeContractAsync({
              address: token,
              abi: erc20Abi,
              functionName: "approve",
              args: [spender, 0n],
              chainId,
            }),
          ).then((ok) => ok && setValue(0n))
        }
      >
        Revoke
      </Button>
    </span>
  );
}

function useTokenAllowance(chainId: number, token: Address, owner: Address, spender: Address) {
  return useReadContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [owner, spender],
    chainId,
    query: { enabled: isAddress(spender) },
  });
}

function NotificationsCard() {
  const n = useNotifications();
  const qc = useQueryClient();
  const unread = n.data?.items.filter((x) => !x.readAt).length ?? 0;
  return (
    <Card
      title={`Notifications${unread ? ` (${unread} unread)` : ""}`}
      actions={
        <Button
          variant="ghost"
          disabled={!unread}
          onClick={() =>
            void api
              .post("/notifications/read", z.object({ updated: z.number() }), {})
              .then(() => qc.invalidateQueries({ queryKey: keys.notifications }))
          }
        >
          Mark all read
        </Button>
      }
    >
      {n.data?.items.length ? (
        <ul className="max-h-80 divide-y divide-line overflow-auto text-sm">
          {n.data.items.map((x) => (
            <li key={x.id} className={`py-2 ${x.readAt ? "text-muted" : ""}`}>
              <div className="flex justify-between">
                <span className="font-medium">{x.type.replaceAll("_", " ").replaceAll(".", " ")}</span>
                <span className="text-xs text-muted">{timeAgo(x.createdAt)}</span>
              </div>
              {typeof x.payload === "object" && x.payload !== null && "message" in x.payload && (
                <p className="text-xs">{String(x.payload.message)}</p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">No notifications.</p>
      )}
    </Card>
  );
}

const SCOPES: ApiKeyScope[] = ["read", "simulate", "strategy:write"];
function ApiKeysCard() {
  const keysQ = useApiKeys();
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ApiKeyScope[]>(["read"]);
  const [created, setCreated] = useState<string | null>(null);
  async function create() {
    try {
      const k = await api.post("/api-keys", CreatedApiKeySchema, { name: name || undefined, scopes });
      setCreated(k.key);
      setName("");
      await qc.invalidateQueries({ queryKey: keys.apiKeys });
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "bad");
    }
  }
  async function revoke(id: string) {
    await api
      .del(`/api-keys/${id}`, z.object({ ok: z.literal(true) }))
      .catch((e: unknown) => toast(e instanceof Error ? e.message : String(e), "bad"));
    await qc.invalidateQueries({ queryKey: keys.apiKeys });
  }
  return (
    <Card title="API keys">
      {created && (
        <div role="status" className="mb-4 rounded-lg border border-good/40 bg-good/10 p-3 text-sm">
          <p className="font-semibold">Copy your key now: it is shown only once.</p>
          <code className="mt-1 block break-all font-mono text-xs">{created}</code>
          <div className="mt-2 flex gap-2">
            <Button variant="secondary" onClick={() => void navigator.clipboard?.writeText(created)}>
              Copy
            </Button>
            <Button variant="ghost" onClick={() => setCreated(null)}>
              Done
            </Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Name (optional)">
          {(id) => <Input id={id} value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <fieldset className="flex gap-3 pb-2 text-sm">
          <legend className="sr-only">Scopes</legend>
          {SCOPES.map((s) => (
            <label key={s} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={scopes.includes(s)}
                onChange={(e) => setScopes(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))}
              />
              {s}
            </label>
          ))}
        </fieldset>
        <Button disabled={!scopes.length} onClick={() => void create()}>
          Create key
        </Button>
      </div>
      <ul className="mt-4 divide-y divide-line text-sm">
        {keysQ.data?.items.map((k) => (
          <li key={k.id} className="flex items-center justify-between py-2">
            <span>
              <span className="font-mono">{k.prefix}…</span> <span className="text-muted">{k.scopes.join(", ")}</span>
              <span className="ml-2 text-xs text-muted">
                {k.lastUsedAt ? `used ${timeAgo(k.lastUsedAt)}` : "never used"}
              </span>
            </span>
            {k.revokedAt ? (
              <span className="text-xs text-muted">revoked</span>
            ) : (
              <Button variant="ghost" onClick={() => void revoke(k.id)}>
                Revoke
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
