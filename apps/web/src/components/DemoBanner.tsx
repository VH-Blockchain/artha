import { useHealth } from "../lib/health";

/** ADR-015: persistent banner whenever the backend runs with DEMO_MODE. */
export function DemoBanner() {
  const { data } = useHealth();
  if (!data?.demoMode) return null;
  return (
    <div
      role="status"
      className="relative z-30 border-b border-demo/40 bg-[repeating-linear-gradient(45deg,rgb(192_132_252_/_0.2),rgb(192_132_252_/_0.2)_12px,rgb(91_33_182_/_0.18)_12px,rgb(91_33_182_/_0.18)_24px)] px-4 py-1.5 text-center text-sm font-semibold text-violet-100 shadow-[0_0_30px_rgb(192_132_252_/_0.25)] backdrop-blur"
    >
      🧪 DEMO MODE: simulated opportunities are labeled DEMO and cannot be executed on real networks.
    </div>
  );
}
