import { useHealth } from "../lib/health";
import { Card } from "./ui/primitives";

function Row({ name, ok, detail }: { name: string; ok: boolean; detail?: string | undefined }) {
  return (
    <li className="flex items-start justify-between gap-4 border-b border-line/70 py-2.5 last:border-0">
      <span className="text-sm">{name}</span>
      <span className="flex flex-col items-end">
        <span className={`inline-flex items-center gap-1.5 text-xs font-semibold ${ok ? "text-good" : "text-bad"}`}>
          <span
            aria-hidden
            className={`h-2 w-2 rounded-full ${ok ? "animate-pulse-glow bg-good" : "bg-bad shadow-[0_0_10px_#fb7185]"}`}
          />
          {ok ? "up" : "down"}
        </span>
        {detail && (
          <span className="max-w-72 truncate text-xs text-muted" title={detail}>
            {detail}
          </span>
        )}
      </span>
    </li>
  );
}

export function HealthCard() {
  const { data, error, isLoading } = useHealth();
  return (
    <Card
      title="System status"
      actions={
        data && (
          <span
            className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${data.status === "ok" ? "bg-good/15 text-good" : "bg-warn/15 text-warn"}`}
          >
            {data.status.toUpperCase()}
          </span>
        )
      }
    >
      {isLoading && <p className="text-sm text-muted">Checking…</p>}
      {error && <p className="text-sm text-bad">API unreachable: {error.message}. Is the API running?</p>}
      {data && (
        <ul>
          <Row name="API" ok detail={`${data.appEnv} · up ${data.uptimeSec}s`} />
          <Row
            name="PostgreSQL"
            ok={data.checks.postgres.ok}
            detail={
              data.checks.postgres.ok ? `${data.checks.postgres.latencyMs ?? "?"} ms` : data.checks.postgres.error
            }
          />
          <Row
            name="Redis"
            ok={data.checks.redis.ok}
            detail={data.checks.redis.ok ? `${data.checks.redis.latencyMs ?? "?"} ms` : data.checks.redis.error}
          />
          <Row
            name="Worker"
            ok={data.checks.worker.ok}
            detail={
              data.checks.worker.ok
                ? data.checks.worker.lastBeatAt
                  ? `beat ${new Date(data.checks.worker.lastBeatAt).toLocaleTimeString()}`
                  : ""
                : data.checks.worker.error
            }
          />
          {data.checks.rpc.map((r) => (
            <Row
              key={r.chainId}
              name={`RPC · ${r.network}`}
              ok={r.ok}
              detail={r.ok ? `block ${r.blockNumber ?? "?"} · ${r.latencyMs ?? "?"} ms` : r.error}
            />
          ))}
        </ul>
      )}
    </Card>
  );
}
