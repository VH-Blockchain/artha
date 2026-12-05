/**
 * Executor-facing constants and per-hop calldata (final with Phase 4: contracts/src/adapters).
 *
 *  - Hop.data for UniswapV2Adapter: abi.encode(address pair). The adapter checks the pair is the
 *    CREATE2 address of its factory.
 *  - Hop.data for UniswapV3Adapter: abi.encode(uint24 fee). The pool is computed from (tokens, fee).
 *  - adapterId: per DEX, from the network registry (`dexes[].adapterId`).
 *
 * Gas per hop, calibrated on a mainnet fork in P4.12 (contracts/test-foundry/fork/ForkArb.t.sol
 * test_fork_gasBudgets, which asserts these stay at or above the measured values; see docs/performance.md).
 * Used to price candidates; execution itself is simulated with eth_call/estimateGas (golden rule 2).
 */
export const HOP_GAS = {
  UNISWAP_V2: 90_000n,
  UNISWAP_V3_BASE: 100_000n,
  UNISWAP_V3_PER_TICK: 25_000n,
} as const;
