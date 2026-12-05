/**
 * Client-side settings (P6.13), stored in localStorage only: custom RPC URLs (used by the wallet
 * transports), execution defaults. Never secrets: an RPC URL with an API key stays in this browser.
 */
export interface ClientSettings {
  customRpc: Record<string, string>;
  defaultSlippageBps: number;
  defaultMinProfitUsd: string;
  defaultFunding: "USER" | "INTERNAL" | "FLASH_BALANCER" | "FLASH_AAVE";
  privateSubmission: boolean;
}

const KEY = "arb.settings.v1";
export const DEFAULT_SETTINGS: ClientSettings = {
  customRpc: {},
  defaultSlippageBps: 50,
  defaultMinProfitUsd: "1",
  defaultFunding: "FLASH_BALANCER",
  privateSubmission: true,
};

export function loadSettings(): ClientSettings {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null ? { ...DEFAULT_SETTINGS, ...v } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(s: ClientSettings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
}
