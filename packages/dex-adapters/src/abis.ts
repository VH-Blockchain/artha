import { parseAbi, toEventSelector } from "viem";

/** Uniswap V2 (also SushiSwap V2: same code). */
export const V2_FACTORY_ABI = parseAbi([
  "function getPair(address tokenA, address tokenB) view returns (address pair)",
  "event PairCreated(address indexed token0, address indexed token1, address pair, uint256 allPairsLength)",
]);
export const V2_PAIR_ABI = parseAbi([
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function factory() view returns (address)",
]);
export const V2_ROUTER_ABI = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
]);

/** Uniswap V3 core + QuoterV2. */
export const V3_FACTORY_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)",
]);
export const V3_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function tickSpacing() view returns (int24)",
  "function fee() view returns (uint24)",
  "function factory() view returns (address)",
  "function tickBitmap(int16 wordPosition) view returns (uint256)",
  "function ticks(int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)",
]);
/** QuoterV2 is non-view (it reverts internally to return data); declared view because we only eth_call it. */
export const V3_QUOTER_V2_ABI = parseAbi([
  "struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }",
  "function quoteExactInputSingle(QuoteExactInputSingleParams params) view returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

export const ERC20_ABI = parseAbi([
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function balanceOf(address) view returns (uint256)",
]);

export const TRANSFER_PROBE_ABI = parseAbi([
  "function probe(address token, address to, uint256 amount) returns (uint256 received, uint256 senderDelta)",
]);

/** Events that change pool state (price-monitor refreshes only pools that emitted one, P2.14). */
export const STATE_CHANGE_TOPICS = {
  V2_SYNC: toEventSelector("Sync(uint112,uint112)"),
  V3_SWAP: toEventSelector("Swap(address,address,int256,int256,uint160,uint128,int24)"),
  V3_MINT: toEventSelector("Mint(address,address,int24,int24,uint128,uint256,uint256)"),
  V3_BURN: toEventSelector("Burn(address,int24,int24,uint128,uint256,uint256)"),
} as const;
