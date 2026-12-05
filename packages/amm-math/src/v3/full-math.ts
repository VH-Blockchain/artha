import { require } from "../errors";
import { MAX_UINT256 } from "./constants";

/** FullMath.mulDiv: floor(a·b/d) with a 512-bit intermediate; reverts if d = 0 or the result overflows uint256. */
export function mulDiv(a: bigint, b: bigint, denominator: bigint): bigint {
  require(denominator > 0n, "MULDIV_DENOMINATOR_ZERO");
  const result = (a * b) / denominator;
  require(result <= MAX_UINT256, "MULDIV_OVERFLOW");
  return result;
}

/** FullMath.mulDivRoundingUp. */
export function mulDivRoundingUp(a: bigint, b: bigint, denominator: bigint): bigint {
  const result = mulDiv(a, b, denominator);
  if ((a * b) % denominator > 0n) {
    require(result < MAX_UINT256, "MULDIV_OVERFLOW");
    return result + 1n;
  }
  return result;
}

/** UnsafeMath.divRoundingUp: ceil(x/y). Callers never pass y = 0. */
export function divRoundingUp(x: bigint, y: bigint): bigint {
  return x / y + (x % y > 0n ? 1n : 0n);
}
