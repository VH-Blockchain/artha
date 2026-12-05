import {
  type Address,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  type Hex,
  hexToBigInt,
  keccak256,
  toFunctionSelector,
  toHex,
} from "viem";
import { ERC20_ABI, TRANSFER_PROBE_ABI } from "./abis";
import { TRANSFER_PROBE_RUNTIME } from "./transfer-probe";

/**
 * TokenSafetyService (P2.12). Read-only checks on a token that is NOT on the registry allowlist,
 * run before any pool holding it is used. Nothing is broadcast: the transfer test injects
 * TransferProbe code at an address that already holds the token (a pool) via eth_call state override.
 *
 * Blocking (safe = false): bad decimals, transfer fails, fee-on-transfer, rebasing-like behaviour.
 * Informational: blacklist functions and upgradeable proxies, which describe USDC/USDT too. They
 * are recorded so the UI and risk scoring can show them, but they do not reject a token by themselves.
 */
export interface TokenRiskFlags {
  checkedAt: string;
  blockNumber: string;
  safe: boolean;
  decimals: number | null;
  decimalsOk: boolean;
  transferOk: boolean | null;
  feeOnTransfer: boolean | null;
  /** Fee measured by the probe, in bps of the amount sent (rounded up). */
  transferFeeBps: number | null;
  rebasingSuspect: boolean;
  blacklistable: boolean;
  upgradeableProxy: boolean;
  implementation: Address | null;
  reasons: string[];
}

/** The read surface this service needs; RpcPool.client() satisfies it. */
export interface SafetyClient {
  call(args: {
    to: Address;
    data: Hex;
    blockNumber?: bigint;
    stateOverride?: Array<{ address: Address; code: Hex }>;
  }): Promise<{ data?: Hex | undefined }>;
  getCode(args: { address: Address; blockNumber?: bigint }): Promise<Hex | undefined>;
  getStorageAt(args: { address: Address; slot: Hex; blockNumber?: bigint }): Promise<Hex | undefined>;
}

/** EIP-1967 implementation slot: bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1). */
export const EIP1967_IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** Pre-1967 ZeppelinOS slot, keccak256('org.zeppelinos.proxy.implementation'), still used by USDC's FiatTokenProxy. */
export const ZOS_IMPLEMENTATION_SLOT: Hex = keccak256(toHex("org.zeppelinos.proxy.implementation"));

/** Functions whose presence means an admin can freeze holders (USDC, USDT, many scam tokens). */
export const BLACKLIST_SELECTORS = [
  "isBlacklisted(address)",
  "isBlackListed(address)",
  "blacklist(address)",
  "addBlackList(address)",
  "blacklisted(address)",
  "isBlocked(address)",
  "freeze(address)",
].map((sig) => toFunctionSelector(`function ${sig}`));

/** Rebasing / reflection token entry points (stETH, AMPL, reflection forks). */
export const REBASING_SELECTORS = [
  "rebase(uint256,int256)",
  "sharesOf(address)",
  "getSharesByPooledEth(uint256)",
  "tokenFromReflection(uint256)",
  "reflectionFromToken(uint256,bool)",
].map((sig) => toFunctionSelector(`function ${sig}`));

/** Throwaway recipient for the probe (no code, no special casing by tokens). */
export const PROBE_RECIPIENT: Address = "0x00000000000000000000000000000000DeaDBeef";

/** True when the runtime code contains `PUSH4 selector` (how solc dispatches). Heuristic only. */
export function codeHasSelector(code: Hex, selector: Hex): boolean {
  return code.toLowerCase().includes(`63${selector.slice(2).toLowerCase()}`);
}

const BPS = 10_000n;

export class TokenSafetyService {
  constructor(
    private readonly client: SafetyClient,
    private readonly opts: { maxDecimals?: number } = {},
  ) {}

  /**
   * @param holder an address holding a meaningful balance of `token` (normally a pool containing it)
   */
  async check(token: Address, holder: Address, blockNumber: bigint): Promise<TokenRiskFlags> {
    token = getAddress(token);
    const reasons: string[] = [];
    const at = { blockNumber };

    const decimals = await this.readDecimals(token, blockNumber);
    const decimalsOk = decimals !== null && decimals <= (this.opts.maxDecimals ?? 36);
    if (!decimalsOk) reasons.push(decimals === null ? "DECIMALS_UNREADABLE" : "DECIMALS_OUT_OF_RANGE");

    const implementation = await this.implementationOf(token, blockNumber);

    const code = (await this.client.getCode({ address: token, ...at })) ?? "0x";
    const implCode = implementation ? ((await this.client.getCode({ address: implementation, ...at })) ?? "0x") : "0x";
    const anyHas = (sel: Hex) => codeHasSelector(code, sel) || codeHasSelector(implCode, sel);
    const blacklistable = BLACKLIST_SELECTORS.some(anyHas);
    let rebasingSuspect = REBASING_SELECTORS.some(anyHas);

    let transferOk: boolean | null = null;
    let feeOnTransfer: boolean | null = null;
    let transferFeeBps: number | null = null;
    const balance = await this.balanceOf(token, holder, blockNumber);
    if (balance !== null && balance > 0n) {
      const amount = balance / 100n > 0n ? balance / 100n : balance;
      const probe = await this.probe(token, holder, amount, blockNumber);
      if (!probe) {
        transferOk = false;
        reasons.push("TRANSFER_FAILED");
      } else {
        transferOk = true;
        feeOnTransfer = probe.received < amount;
        const fee = amount - (probe.received < amount ? probe.received : amount);
        transferFeeBps = Number((fee * BPS + amount - 1n) / amount); // float-ok: bps ≤ 10000, display
        if (feeOnTransfer) reasons.push("FEE_ON_TRANSFER");
        // Sender lost a different amount than it sent: balances are not plain storage (rebasing/reflection).
        if (probe.senderDelta !== amount || probe.received > amount) rebasingSuspect = true;
      }
    } else {
      reasons.push("NO_HOLDER_BALANCE");
    }
    if (rebasingSuspect) reasons.push("REBASING_SUSPECT");

    const safe = decimalsOk && transferOk === true && feeOnTransfer === false && !rebasingSuspect;
    return {
      checkedAt: new Date().toISOString(),
      blockNumber: blockNumber.toString(),
      safe,
      decimals,
      decimalsOk,
      transferOk,
      feeOnTransfer,
      transferFeeBps,
      rebasingSuspect,
      blacklistable,
      upgradeableProxy: implementation !== null,
      implementation,
      reasons,
    };
  }

  /** Implementation behind an EIP-1967 or ZeppelinOS proxy, else null. */
  private async implementationOf(token: Address, blockNumber: bigint): Promise<Address | null> {
    for (const slot of [EIP1967_IMPLEMENTATION_SLOT, ZOS_IMPLEMENTATION_SLOT]) {
      // oxlint-disable-next-line no-await-in-loop -- second read only when the first slot is empty
      const word = await this.client.getStorageAt({ address: token, slot, blockNumber });
      const v = word && word !== "0x" ? hexToBigInt(word) : 0n;
      if (v !== 0n && v < 1n << 160n) return getAddress(`0x${v.toString(16).padStart(40, "0")}`);
    }
    return null;
  }

  private async readDecimals(token: Address, blockNumber: bigint): Promise<number | null> {
    try {
      const r = await this.client.call({
        to: token,
        data: encodeFunctionData({ abi: ERC20_ABI, functionName: "decimals" }),
        blockNumber,
      });
      if (!r.data || r.data === "0x") return null;
      return decodeFunctionResult({ abi: ERC20_ABI, functionName: "decimals", data: r.data });
    } catch {
      return null;
    }
  }

  private async balanceOf(token: Address, who: Address, blockNumber: bigint): Promise<bigint | null> {
    try {
      const r = await this.client.call({
        to: token,
        data: encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [who] }),
        blockNumber,
      });
      if (!r.data || r.data === "0x") return null;
      return decodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", data: r.data });
    } catch {
      return null;
    }
  }

  /** eth_call TransferProbe.probe at `holder` with the probe code injected there. */
  async probe(
    token: Address,
    holder: Address,
    amount: bigint,
    blockNumber: bigint,
  ): Promise<{ received: bigint; senderDelta: bigint } | null> {
    try {
      const r = await this.client.call({
        to: holder,
        data: encodeFunctionData({
          abi: TRANSFER_PROBE_ABI,
          functionName: "probe",
          args: [token, PROBE_RECIPIENT, amount],
        }),
        blockNumber,
        stateOverride: [{ address: holder, code: TRANSFER_PROBE_RUNTIME }],
      });
      if (!r.data || r.data === "0x") return null;
      const [received, senderDelta] = decodeFunctionResult({
        abi: TRANSFER_PROBE_ABI,
        functionName: "probe",
        data: r.data,
      });
      return { received, senderDelta };
    } catch {
      return null;
    }
  }
}
