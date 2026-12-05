import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import {
  AnalyticsSchema,
  ApiKeySchema,
  KillSwitchStateSchema,
  NetworkSchema,
  NotificationSchema,
  OpportunityDetailSchema,
  OpportunitySummarySchema,
  page,
  StrategySchema,
  TokenSchema,
  TradeSchema,
} from "@arb/shared";
import { api, qs } from "../lib/api";
import { useAuth } from "../lib/auth";

/** React Query hooks over the REST API (BUILD_PLAN §16). Keys are stable so WS events can patch the cache. */
export const keys = {
  networks: ["networks"] as const,
  opportunities: (f: OpportunityFilters) => ["opportunities", f] as const,
  opportunity: (id: string) => ["opportunity", id] as const,
  trades: ["trades"] as const,
  strategies: ["strategies"] as const,
  analytics: (period: string, strategyId?: string) => ["analytics", period, strategyId ?? null] as const,
  notifications: ["notifications"] as const,
  apiKeys: ["api-keys"] as const,
  tokens: (chainId?: number) => ["tokens", chainId ?? null] as const,
  killSwitch: ["me", "kill-switch"] as const,
};

export interface OpportunityFilters {
  chainId?: number | undefined;
  status?: string | undefined;
  type?: string | undefined;
  minProfitUsd?: string | undefined;
  token?: string | undefined;
  dex?: string | undefined;
  sort?: "profit" | "recent" | "risk" | undefined;
  limit?: number | undefined;
}

export const useNetworks = () =>
  useQuery({
    queryKey: keys.networks,
    queryFn: () => api.get("/networks", z.object({ items: z.array(NetworkSchema) })),
    staleTime: 60_000,
  });

export const useOpportunities = (f: OpportunityFilters) =>
  useQuery({
    queryKey: keys.opportunities(f),
    queryFn: () => api.get(`/opportunities${qs({ ...f, limit: f.limit ?? 200 })}`, page(OpportunitySummarySchema)),
    refetchInterval: 30_000, // WS keeps it fresh; this is a safety net
  });

export const useOpportunity = (id: string | undefined) =>
  useQuery({
    queryKey: keys.opportunity(id ?? ""),
    queryFn: () => api.get(`/opportunities/${id}`, OpportunityDetailSchema),
    enabled: !!id,
  });

export function useTrades() {
  const { session } = useAuth();
  return useQuery({
    queryKey: keys.trades,
    queryFn: () => api.get("/trades?limit=200", page(TradeSchema)),
    enabled: !!session,
  });
}

export function useStrategies() {
  const { session } = useAuth();
  return useQuery({
    queryKey: keys.strategies,
    queryFn: () => api.get("/strategies", z.object({ items: z.array(StrategySchema) })),
    enabled: !!session,
  });
}

export function useAnalytics(period: "day" | "week" | "month", strategyId?: string) {
  const { session } = useAuth();
  return useQuery({
    queryKey: keys.analytics(period, strategyId),
    queryFn: () => api.get(`/analytics${qs({ period, strategyId })}`, AnalyticsSchema),
    enabled: !!session,
  });
}

export function useNotifications() {
  const { session } = useAuth();
  return useQuery({
    queryKey: keys.notifications,
    queryFn: () => api.get("/notifications?limit=50", page(NotificationSchema)),
    enabled: !!session,
  });
}

export function useApiKeys() {
  const { session } = useAuth();
  return useQuery({
    queryKey: keys.apiKeys,
    queryFn: () => api.get("/api-keys", z.object({ items: z.array(ApiKeySchema) })),
    enabled: !!session,
  });
}

export function useKillSwitch() {
  const { session } = useAuth();
  return useQuery({
    queryKey: keys.killSwitch,
    queryFn: () => api.get("/me/kill-switch", KillSwitchStateSchema),
    enabled: !!session,
  });
}

export const useTokens = (chainId?: number) =>
  useQuery({
    queryKey: keys.tokens(chainId),
    queryFn: () => api.get(`/tokens${qs({ chainId, limit: 200 })}`, page(TokenSchema)),
    staleTime: 60_000,
  });
