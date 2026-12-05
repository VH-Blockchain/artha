import { type Address, type Hex, keccak256, type TransactionSerializableEIP1559 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Env } from "@arb/config";

/**
 * The platform operator key (ADR-010): signs automated executeArb transactions on executors whose owners
 * authorized it, within the limits they set on-chain. It never holds user funds and can never withdraw.
 *  - development/test: OPERATOR_KEY_SOURCE=env-dev-only + OPERATOR_PRIVATE_KEY (anvil key);
 *  - staging/production: KMS (Phase 8): no plaintext key in the process.
 */
export interface OperatorSigner {
  address: Address;
  /** Returns the signed raw transaction. */
  signTransaction(tx: TransactionSerializableEIP1559): Promise<Hex>;
}

export function operatorSignerFromEnv(
  env: Pick<Env, "OPERATOR_KEY_SOURCE" | "OPERATOR_PRIVATE_KEY">,
): OperatorSigner | null {
  if (env.OPERATOR_KEY_SOURCE === "env-dev-only") {
    if (!env.OPERATOR_PRIVATE_KEY) return null;
    const account = privateKeyToAccount(env.OPERATOR_PRIVATE_KEY as Hex); // oxlint-disable-line typescript/no-unsafe-type-assertion -- validated by the env schema regex
    return { address: account.address, signTransaction: (tx) => account.signTransaction(tx) };
  }
  // KMS signer lands with the Phase 8 deployment work (OPERATOR_KMS_KEY_ID). Until then: no automated signing.
  return null;
}

/** Hash of a signed raw tx (known before broadcast, so the DB row can be written first). */
export const txHashOf = (raw: Hex): Hex => keccak256(raw);
