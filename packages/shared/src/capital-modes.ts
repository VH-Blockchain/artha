import type { ExecutionMode, FundingMode } from "./enums";

/**
 * Canonical capital-mode copy (docs/ux/capital-modes.md §3–§7). The single source for the Trading Terminal,
 * the strategy wizard and the API, so every screen answers the same five questions before a signature:
 * whose money, what is granted, who signs, worst case, how to stop.
 * Placeholders in {braces} are filled by the UI with live values.
 */
export interface FundingCard {
  title: string;
  oneLiner: string;
  youProvide: string;
  youApprove: string;
  youSign: string;
  ifItFails: string;
  fees: string;
  bestFor: string;
  extraNote?: string;
  icon: string;
  shortLabel: string;
}

export const FUNDING_CARDS: Record<FundingMode, FundingCard> = {
  USER: {
    title: "Use my wallet",
    oneLiner: "Your tokens are used for this trade and returned in the same transaction, together with any profit.",
    youProvide: "{amountIn} {token} from your wallet",
    youApprove: "A one-time approval of exactly {amountIn} {token} to your executor contract",
    youSign: "Every trade",
    ifItFails:
      "The whole transaction reverts and your tokens stay in your wallet. You still pay the gas (≈ {gasCost}).",
    fees: "Network gas + DEX fees (already included in the estimate)",
    bestFor: "Small trades, users who hold the start token",
    icon: "👛",
    shortLabel: "Wallet",
  },
  INTERNAL: {
    title: "Use my executor balance",
    oneLiner: "Uses tokens you've deposited into your own executor contract. Only you can withdraw them.",
    youProvide: "Funds previously deposited (balance: {executorBalance} {token})",
    youApprove: "Nothing for this trade (you approved the deposit earlier)",
    youSign: "Every trade (Manual / Semi-auto), or nobody (Automated: the platform operator signs within your limits)",
    ifItFails: "Reverts, and the funds stay in your executor. Gas is paid by whoever signed.",
    fees: "Network gas + DEX fees",
    bestFor: "Frequent trading, automated strategies",
    icon: "🏦",
    shortLabel: "Executor",
  },
  FLASH_BALANCER: {
    title: "Borrow with a flash loan (Balancer)",
    oneLiner:
      "Borrows {amountIn} {token} and repays it in the same transaction. If repayment isn't possible, nothing happens.",
    youProvide: "No capital, only gas",
    youApprove: "Nothing",
    youSign: "Every trade (Manual / Semi-auto), or the operator (Automated)",
    ifItFails:
      "Reverts, and you owe nothing to the lender. Whoever signs pays the gas: you in Manual / Semi-auto, the platform operator in Automated.",
    fees: "Flash-loan fee: {flashFee} (read from the provider contract) + gas + DEX fees",
    bestFor: "Trades larger than your balance",
    extraNote: "Higher gas than wallet-funded (≈ +{flashGasOverhead}), so smaller opportunities may not cover it.",
    icon: "⚡",
    shortLabel: "Flash loan",
  },
  FLASH_AAVE: {
    title: "Borrow with a flash loan (Aave)",
    oneLiner:
      "Borrows {amountIn} {token} and repays it in the same transaction. If repayment isn't possible, nothing happens.",
    youProvide: "No capital, only gas",
    youApprove: "Nothing",
    youSign: "Every trade (Manual / Semi-auto), or the operator (Automated)",
    ifItFails:
      "Reverts, and you owe nothing to the lender. Whoever signs pays the gas: you in Manual / Semi-auto, the platform operator in Automated.",
    fees: "Flash-loan fee: {flashFee} (read from the provider contract) + gas + DEX fees",
    bestFor: "Trades larger than your balance",
    extraNote: "Higher gas than wallet-funded (≈ +{flashGasOverhead}), so smaller opportunities may not cover it.",
    icon: "⚡",
    shortLabel: "Flash loan",
  },
};

export const EXECUTION_MODE_COPY: Record<ExecutionMode, { title: string; description: string }> = {
  MANUAL: {
    title: "Manual",
    description: "You pick an opportunity and sign the transaction yourself. Nothing happens without your signature.",
  },
  SEMI_AUTO: {
    title: "Semi-automated",
    description:
      "The platform watches for trades that match your rules and sends you a proposal. You still review and sign each one.",
  },
  AUTOMATED: {
    title: "Automated",
    description:
      "The platform submits trades for you, but only from your own executor and only within limits enforced by the smart contract. The platform can never withdraw your funds. You can pause or revoke at any time.",
  },
};

/** §7: disabled-reason codes from the simulate API → user-facing message. */
export const FUNDING_REASON_COPY: Record<string, string> = {
  NO_EXECUTOR: "You don't have an executor on this network yet. Create one (one-time).",
  INSUFFICIENT_BALANCE: "Not enough {token} in your wallet for this trade size.",
  INSUFFICIENT_EXECUTOR_BALANCE: "Your executor doesn't hold enough {token}. Deposit or choose another option.",
  PROVIDER_NOT_ON_NETWORK: "This flash-loan provider isn't configured on this network.",
  TOKEN_NOT_SUPPORTED_BY_PROVIDER: "This provider can't lend {token}.",
  PROVIDER_LIQUIDITY_TOO_LOW: "The provider can't lend this much {token} right now.",
  UNPROFITABLE_WITH_FEES: "With the flash-loan fee and extra gas this trade is estimated below your minimum.",
  MODE_NOT_ALLOWED:
    "Automated strategies can't use your wallet directly. Deposit to your executor or use a flash loan.",
  WRONG_NETWORK: "Switch your wallet to {network}.",
};

/** §2: valid (execution, funding) combinations; invalid ones are shown disabled with this reason. */
export function fundingAllowed(
  execution: ExecutionMode,
  funding: FundingMode,
): { ok: true } | { ok: false; reason: string } {
  if (execution === "AUTOMATED" && funding === "USER")
    return { ok: false, reason: FUNDING_REASON_COPY["MODE_NOT_ALLOWED"]! };
  return { ok: true };
}

/** §5: always shown with a profit figure before signing (REQ-PRF-04). */
export const PROFIT_DISCLAIMER =
  "Profit is not guaranteed. Prices can move before your transaction is mined. Private submission reduces, but does not eliminate, front-running risk.";

/** §5 approval rules (REQ-CON-11). */
export const UNLIMITED_APPROVAL_WARNING =
  "Any bug or compromise in the approved contract could drain this token from your wallet. Approve exactly instead?";

/** §6 Section C: mandatory acknowledgements before an automated strategy can start. */
export const AUTOMATION_ACKNOWLEDGEMENTS = [
  "I understand profits are estimates and trades may fail or lose money on gas.",
  "I understand the platform can submit trades only within the limits above, and can never withdraw my funds.",
  "I know how to stop it: Pause (instant, on-chain) or Revoke operator in Settings → Executor.",
] as const;

/** Fill {placeholders}; unknown keys are left visible so a missing value is noticed, never silently blank. */
export function fillCopy(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
}
