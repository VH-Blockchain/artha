/**
 * ProfitCalculator (P3.10). Everything here is exact bigint (golden rule 1). CI rejects any float
 * conversion or Math call anywhere under src/profit, with no escape hatch (scripts/check-golden-rules.sh).
 *
 * Units: amounts are raw start-token units; gas values are gas units and wei. The native→start
 * rate is a ratio `num/den` of raw start-token units per wei, taken from on-chain pool prices.
 */
export interface Ratio {
  num: bigint;
  den: bigint;
}

export interface ProfitInput {
  initialCapital: bigint;
  finalOutput: bigint;
  /** Per hop: LP fee (in that hop's tokenIn units) and expected output. */
  hops: ReadonlyArray<{ feeAmount: bigint; expectedOut: bigint; gas: bigint }>;
  executorOverheadGas: bigint;
  flashLoanOverheadGas: bigint;
  baseFeePerGas: bigint;
  priorityFeePerGas: bigint;
  /** L1 data fee in wei (L2s; 0 on L1). */
  l1DataFeeWei: bigint;
  nativeToStart: Ratio;
  flashLoanFee: bigint;
  otherCosts: bigint;
  /** Strategy floor, in start-token units. */
  minNetProfit: bigint;
  safetyFactorBps: bigint;
  maxSlippageBps: bigint;
  blockNumber: bigint;
  estimatedAt: Date;
}

export interface ProfitBreakdown {
  finalOutput: bigint;
  initialCapital: bigint;
  grossProfit: bigint;
  dexFees: bigint[];
  gasUnits: bigint;
  gasPriceWei: bigint;
  gasCostNative: bigint;
  gasCostInToken: bigint;
  flashLoanFee: bigint;
  otherCosts: bigint;
  netProfit: bigint;
  /** Truncated toward zero. */
  profitBps: bigint;
  minProfit: bigint;
  minOutPerHop: bigint[];
  blockNumber: bigint;
  estimatedAt: Date;
}

/** ceil(a·num/den) for a ≥ 0: costs round against us. */
function mulRatioUp(a: bigint, r: Ratio): bigint {
  if (r.den <= 0n) throw new RangeError("ratio denominator must be > 0");
  const p = a * r.num;
  return p === 0n ? 0n : (p - 1n) / r.den + 1n;
}

export function calculateProfit(i: ProfitInput): ProfitBreakdown {
  if (i.initialCapital <= 0n) throw new RangeError("initialCapital must be > 0");
  const grossProfit = i.finalOutput - i.initialCapital;
  const hopGas = i.hops.reduce((s, h) => s + h.gas, 0n);
  const gasUnits = hopGas + i.executorOverheadGas + i.flashLoanOverheadGas;
  const gasPriceWei = i.baseFeePerGas + i.priorityFeePerGas;
  const gasCostNative = gasUnits * gasPriceWei + i.l1DataFeeWei;
  const gasCostInToken = mulRatioUp(gasCostNative, i.nativeToStart);
  const netProfit = grossProfit - gasCostInToken - i.flashLoanFee - i.otherCosts;
  const profitBps = (netProfit * 10_000n) / i.initialCapital;
  const scaled = netProfit > 0n ? (netProfit * i.safetyFactorBps) / 10_000n : 0n;
  // The contract measures profit before gas (amountOut − amountIn − flash fee), so a *net* floor needs the
  // gas cost on top: the trade then reverts rather than net less than minNetProfit after gas.
  const floor = i.minNetProfit > 0n ? i.minNetProfit + gasCostInToken : 0n;
  const minProfit = scaled > floor ? scaled : floor;
  const keep = 10_000n - i.maxSlippageBps;
  return {
    finalOutput: i.finalOutput,
    initialCapital: i.initialCapital,
    grossProfit,
    dexFees: i.hops.map((h) => h.feeAmount),
    gasUnits,
    gasPriceWei,
    gasCostNative,
    gasCostInToken,
    flashLoanFee: i.flashLoanFee,
    otherCosts: i.otherCosts,
    netProfit,
    profitBps,
    minProfit,
    minOutPerHop: i.hops.map((h) => (h.expectedOut * keep) / 10_000n),
    blockNumber: i.blockNumber,
    estimatedAt: i.estimatedAt,
  };
}

/** JSON for ArbitrageOpportunity.breakdown: every amount as a decimal string. */
export function breakdownJson(b: ProfitBreakdown): Record<string, string | string[]> {
  return {
    finalOutput: b.finalOutput.toString(),
    initialCapital: b.initialCapital.toString(),
    grossProfit: b.grossProfit.toString(),
    dexFees: b.dexFees.map(String),
    gasUnits: b.gasUnits.toString(),
    gasPriceWei: b.gasPriceWei.toString(),
    gasCostNative: b.gasCostNative.toString(),
    gasCostInToken: b.gasCostInToken.toString(),
    flashLoanFee: b.flashLoanFee.toString(),
    otherCosts: b.otherCosts.toString(),
    netProfit: b.netProfit.toString(),
    profitBps: b.profitBps.toString(),
    minProfit: b.minProfit.toString(),
    minOutPerHop: b.minOutPerHop.map(String),
    blockNumber: b.blockNumber.toString(),
    estimatedAt: b.estimatedAt.toISOString(),
  };
}

/**
 * Raw start-token units per wei from USD prices (1e18 per whole token, derived from on-chain pools):
 * (pNative / 1e18 wei) / (pStart / 10^decStart).
 */
export function nativeToStartRatio(nativeUsd: bigint, startUsd: bigint, startDecimals: number): Ratio | null {
  if (nativeUsd <= 0n || startUsd <= 0n) return null;
  return { num: nativeUsd * 10n ** BigInt(startDecimals), den: startUsd * 10n ** 18n };
}
