import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "./api";

/** /health (P1): not part of the shared contract because it is a liveness probe, validated here all the same. */
const Probe = z.object({ ok: z.boolean(), latencyMs: z.number().optional(), error: z.string().optional() });
export const HealthSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  appEnv: z.string(),
  demoMode: z.boolean(),
  uptimeSec: z.number(),
  checks: z.object({
    postgres: Probe,
    redis: Probe,
    worker: z.object({ ok: z.boolean(), lastBeatAt: z.string().optional(), error: z.string().optional() }),
    rpc: z.array(
      Probe.extend({
        chainId: z.number(),
        network: z.string(),
        blockNumber: z.union([z.string(), z.number()]).optional(),
      }),
    ),
  }),
});
export type Health = z.infer<typeof HealthSchema>;

export const useHealth = () =>
  useQuery({ queryKey: ["health"], queryFn: () => api.get("/health", HealthSchema), refetchInterval: 5_000 });
