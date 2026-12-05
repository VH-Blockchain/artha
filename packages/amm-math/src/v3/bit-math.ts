import { require } from "../errors";

/** BitMath.mostSignificantBit: index of the highest set bit. x > 0. */
export function mostSignificantBit(x: bigint): number {
  require(x > 0n, "MSB_ZERO");
  return x.toString(2).length - 1;
}

/** BitMath.leastSignificantBit: index of the lowest set bit. x > 0. */
export function leastSignificantBit(x: bigint): number {
  require(x > 0n, "LSB_ZERO");
  return (x & -x).toString(2).length - 1;
}
