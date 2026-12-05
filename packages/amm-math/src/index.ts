/**
 * Pure, exact AMM math (golden rule 1: bigint only, no RPC, no floats). Results match the on-chain
 * contracts wei for wei: V2 vs the deployed UniswapV2Router02, V3 vs @uniswap/v3-sdk (tests).
 */
export * from "./errors";
export * as v2 from "./v2";
export * from "./v3/constants";
export { mulDiv, mulDivRoundingUp, divRoundingUp } from "./v3/full-math";
export { mostSignificantBit, leastSignificantBit } from "./v3/bit-math";
export * from "./v3/tick-math";
export * from "./v3/sqrt-price-math";
export * from "./v3/swap-math";
export * from "./v3/swap";
