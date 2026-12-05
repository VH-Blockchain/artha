/**
 * Flash-loan funding (P3.9). Fees are read on-chain by the worker (they change by governance) and
 * passed in. Each provider's rounding is reproduced exactly:
 *  - Balancer V2: fee = mulUp(amount, flashLoanFeePercentage), with the percentage as an 18-decimal
 *    fixed-point number (0 today).
 *  - Aave V3: premium = percentMul(amount, FLASHLOAN_PREMIUM_TOTAL), in bps rounded half up (5 = 0.05%).
 */
export type FundingMode = "USER" | "FLASH_BALANCER" | "FLASH_AAVE";

export type FlashProvider =
  | { key: "balancer-v2"; feeWad: bigint; overheadGas: bigint }
  | { key: "aave-v3"; premiumBps: bigint; overheadGas: bigint };

export function flashFee(p: FlashProvider, amount: bigint): bigint {
  if (p.key === "balancer-v2") {
    const product = amount * p.feeWad;
    return product === 0n ? 0n : (product - 1n) / 10n ** 18n + 1n;
  }
  return (amount * p.premiumBps + 5_000n) / 10_000n;
}

export function fundingModeOf(p: FlashProvider): FundingMode {
  return p.key === "balancer-v2" ? "FLASH_BALANCER" : "FLASH_AAVE";
}

export interface FundingChoice {
  mode: FundingMode;
  fee: bigint;
  overheadGas: bigint;
}

/**
 * Cheapest flash loan for `amount`. Cost = fee + overhead gas, priced in the start token. The
 * user-funded alternative has no fee and no overhead, and the breakdown reports it separately.
 */
export function cheapestFlash(
  providers: readonly FlashProvider[],
  amount: bigint,
  gasPriceInStart: (gas: bigint) => bigint,
): FundingChoice | null {
  let best: (FundingChoice & { cost: bigint }) | null = null;
  for (const p of providers) {
    const fee = flashFee(p, amount);
    const cost = fee + gasPriceInStart(p.overheadGas);
    if (!best || cost < best.cost) best = { mode: fundingModeOf(p), fee, overheadGas: p.overheadGas, cost };
  }
  return best && { mode: best.mode, fee: best.fee, overheadGas: best.overheadGas };
}
