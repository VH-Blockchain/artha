/** Thrown where the Solidity code would revert. `reason` mirrors the require string where one exists. */
export class AmmMathError extends Error {
  constructor(readonly reason: string) {
    super(`amm-math: ${reason}`);
    this.name = "AmmMathError";
  }
}

export function require(cond: boolean, reason: string): asserts cond {
  if (!cond) throw new AmmMathError(reason);
}
