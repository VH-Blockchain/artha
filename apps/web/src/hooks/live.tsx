import { type InfiniteData, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { OpportunitySummarySchema, type OpportunitySummary } from "@arb/shared";
import { authToken } from "../lib/api";
import { useAuth } from "../lib/auth";
import { defaultWsUrl, WsClient, type WsStatus } from "../lib/ws";
import { keys } from "./queries";

/**
 * Live data (P6.5): one WsClient for the app; events patch the React Query cache in place so tables update
 * without refetching. Opportunities: `.new` / `.update` upsert the row, `.expired` marks it EXPIRED (the row
 * stays visible, greyed, until the next refetch). Executions / strategies / notifications invalidate their queries.
 */
interface LiveState {
  client: WsClient;
  status: WsStatus;
}
const LiveCtx = createContext<LiveState | null>(null);

type OppPage = { items: OpportunitySummary[]; nextCursor: string | null };

export function LiveProvider({ children, client: injected }: { children: ReactNode; client?: WsClient }) {
  const client = useMemo(() => injected ?? new WsClient(defaultWsUrl()), [injected]);
  const [status, setStatus] = useState<WsStatus>(client.status);
  const qc = useQueryClient();
  const { session } = useAuth();

  useEffect(() => client.onStatus(setStatus), [client]);
  useEffect(() => {
    client.start(authToken.get());
    return authToken.subscribe((t) => client.start(t));
  }, [client]);
  useEffect(() => () => client.stop(), [client]);

  // Private channels for the signed-in user.
  useEffect(() => {
    if (!session) return undefined;
    const id = session.user.id;
    const offs = [
      client.subscribe(`executions:${id}`, () => {
        void qc.invalidateQueries({ queryKey: keys.trades });
        void qc.invalidateQueries({ queryKey: ["analytics"] });
      }),
      client.subscribe(`strategies:${id}`, () => void qc.invalidateQueries({ queryKey: keys.strategies })),
      client.subscribe(`notifications:${id}`, () => void qc.invalidateQueries({ queryKey: keys.notifications })),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [client, qc, session]);

  const value = useMemo(() => ({ client, status }), [client, status]);
  return <LiveCtx.Provider value={value}>{children}</LiveCtx.Provider>;
}

export function useLive(): LiveState {
  const ctx = useContext(LiveCtx);
  if (!ctx) throw new Error("useLive outside LiveProvider");
  return ctx;
}

/** Applies one opportunity event to every cached opportunities list (exported for tests). */
export function applyOpportunityEvent(page: OppPage, event: string, data: unknown): OppPage {
  if (event === "opportunity.expired") {
    const id = typeof data === "object" && data !== null && "id" in data ? data.id : null;
    return { ...page, items: page.items.map((o) => (o.id === id ? { ...o, status: "EXPIRED" } : o)) };
  }
  const parsed = OpportunitySummarySchema.safeParse(data);
  if (!parsed.success) return page;
  const o = parsed.data;
  const idx = page.items.findIndex((x) => x.id === o.id);
  if (idx >= 0) {
    const items = [...page.items];
    items[idx] = o;
    return { ...page, items };
  }
  return { ...page, items: [o, ...page.items] };
}

/** Subscribes the Opportunities page to `opportunities:{chainId}` for each chain shown. */
export function useLiveOpportunities(chainIds: number[]) {
  const { client } = useLive();
  const qc = useQueryClient();
  const key = chainIds.join(",");
  useEffect(() => {
    const ids = key ? key.split(",").map(Number) : [];
    const offs = ids.map((chainId) =>
      client.subscribe(`opportunities:${chainId}`, (e) => {
        qc.setQueriesData<OppPage | InfiniteData<OppPage>>({ queryKey: ["opportunities"] }, (old) =>
          old && "items" in old ? applyOpportunityEvent(old, e.event, e.data) : old,
        );
        if (e.event !== "opportunity.new") {
          const id = typeof e.data === "object" && e.data !== null && "id" in e.data ? String(e.data.id) : "";
          void qc.invalidateQueries({ queryKey: keys.opportunity(id) });
        }
      }),
    );
    return () => {
      for (const off of offs) off();
    };
  }, [client, qc, key]);
}
