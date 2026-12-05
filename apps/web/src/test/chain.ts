import { http, HttpResponse } from "msw";
import {
  type Abi,
  type Address,
  decodeFunctionData,
  defineChain,
  encodeFunctionResult,
  erc20Abi,
  type Hex,
  keccak256,
  multicall3Abi,
  numberToHex,
  toHex,
} from "viem";
import { mainnet } from "viem/chains";
import { z } from "zod";
import { arbExecutorAbi, executorFactoryAbi } from "@arb/contracts-sdk";

/**
 * A tiny in-memory JSON-RPC node for UI tests (MSW): enough of eth_* for wagmi reads (incl. multicall3),
 * the mock connector's eth_sendTransaction and receipts. Every sent tx is recorded for assertions.
 */
export const RPC_URL = "http://rpc.test/";
export const testChain = defineChain({ ...mainnet, rpcUrls: { default: { http: [RPC_URL] } } });
export const EXECUTOR: Address = "0x3333333333333333333333333333333333333333";

const Hex = z
  .string()
  .regex(/^0x[0-9a-fA-F]*$/)
  .transform((s) => s as Hex); // oxlint-disable-line typescript/no-unsafe-type-assertion -- regex-checked
const Addr = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((s) => s as Address); // oxlint-disable-line typescript/no-unsafe-type-assertion -- regex-checked
const CallParams = z.tuple([z.object({ to: Addr, data: Hex })]).rest(z.unknown());
const SendParams = z.tuple([z.object({ from: Addr, to: Addr, data: Hex })]).rest(z.unknown());
const RpcBody = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()).optional() });
type RpcReq = z.infer<typeof RpcBody>;

export interface SentTx {
  hash: Hex;
  from: Address;
  to: Address;
  data: Hex;
}

async function respond(b: RpcReq, handle: (method: string, params: unknown[]) => Promise<unknown>) {
  try {
    return { jsonrpc: "2.0", id: b.id, result: await handle(b.method, b.params ?? []) };
  } catch (e) {
    return { jsonrpc: "2.0", id: b.id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } };
  }
}

export function fakeNode(opts: {
  owner: Address;
  hasExecutor?: boolean;
  revert?: boolean;
  signer?: (data: Hex) => Promise<Hex>;
}) {
  const state = { allowance: 0n, sent: [] as SentTx[], block: 21_000_000n };
  const abis: Abi[] = [executorFactoryAbi, arbExecutorAbi, erc20Abi];

  function answer(data: Hex): Hex {
    for (const abi of abis) {
      try {
        const { functionName } = decodeFunctionData({ abi, data });
        const result = ((): unknown => {
          switch (functionName) {
            case "executorsOf":
              return opts.hasExecutor === false ? [] : [EXECUTOR];
            case "owner":
              return opts.owner;
            case "operator":
              return "0x0000000000000000000000000000000000000000";
            case "operatorExpiry":
              return 0n;
            case "paused":
              return false;
            case "balanceOf":
              return 10n ** 19n;
            case "allowance":
              return state.allowance;
            case "decimals":
              return 18;
            default:
              throw new Error(`unhandled ${functionName}`);
          }
        })();
        return encodeFunctionResult({ abi, functionName, result });
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("unhandled")) throw e;
      }
    }
    throw new Error(`unknown call ${data.slice(0, 10)}`);
  }

  const receipt = (tx: SentTx) => ({
    blockHash: keccak256(toHex(`block-${tx.hash}`)),
    blockNumber: numberToHex(state.block),
    contractAddress: null,
    cumulativeGasUsed: "0x30d40",
    effectiveGasPrice: "0x3b9aca00",
    from: tx.from,
    gasUsed: "0x2bf20",
    logs: [],
    logsBloom: `0x${"0".repeat(512)}`,
    status: opts.revert && tx.to === EXECUTOR ? "0x0" : "0x1",
    to: tx.to,
    transactionHash: tx.hash,
    transactionIndex: "0x0",
    type: "0x2",
  });

  async function handle(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case "eth_accounts":
      case "eth_requestAccounts":
        return [opts.owner];
      case "eth_chainId":
        return numberToHex(testChain.id);
      case "eth_blockNumber":
        state.block += 1n;
        return numberToHex(state.block);
      case "eth_gasPrice":
      case "eth_maxPriorityFeePerGas":
        return "0x3b9aca00";
      case "eth_estimateGas":
        return "0x30d40";
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_getBlockByNumber":
        return {
          number: numberToHex(state.block),
          hash: keccak256(toHex(`b${state.block}`)),
          baseFeePerGas: "0x3b9aca00",
          timestamp: numberToHex(Math.floor(Date.now() / 1000)),
          transactions: [],
          gasLimit: "0x1c9c380",
          gasUsed: "0x0",
        }; // float-ok: unix seconds
      case "eth_call": {
        const [call] = CallParams.parse(params);
        if (call.to.toLowerCase() === "0xca11bde05977b3631167028862be2a173976ca11") {
          const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data });
          const calls = Array.isArray(args[0]) ? args[0] : [];
          const results = calls.map((c: { callData: Hex }) => {
            try {
              return { success: true, returnData: answer(c.callData) };
            } catch {
              return { success: false, returnData: "0x" as const };
            }
          });
          return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
        }
        return answer(call.data);
      }
      case "eth_sendTransaction": {
        const [tx] = SendParams.parse(params);
        const hash = keccak256(toHex(`tx-${state.sent.length}-${tx.data}`));
        try {
          const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
          if (d.functionName === "approve") state.allowance = d.args[1];
        } catch {
          /* not an approval */
        }
        state.sent.push({ hash, from: tx.from, to: tx.to, data: tx.data });
        return hash;
      }
      case "eth_getTransactionReceipt": {
        const tx = state.sent.find((t) => t.hash === params[0]);
        return tx ? receipt(tx) : null;
      }
      case "eth_getTransactionByHash": {
        const tx = state.sent.find((t) => t.hash === params[0]);
        return tx
          ? {
              hash: tx.hash,
              from: tx.from,
              to: tx.to,
              input: tx.data,
              blockNumber: numberToHex(state.block),
              blockHash: keccak256(toHex("x")),
              nonce: "0x0",
              value: "0x0",
              gas: "0x30d40",
              type: "0x2",
              chainId: "0x1",
              transactionIndex: "0x0",
              maxFeePerGas: "0x3b9aca00",
              maxPriorityFeePerGas: "0x1",
              v: "0x0",
              r: "0x1",
              s: "0x1",
            }
          : null;
      }
      case "eth_sign": {
        if (!opts.signer) throw new Error("no signer");
        return opts.signer(Hex.parse(params[1]));
      }
      default:
        throw new Error(`method ${method} not supported`);
    }
  }

  const handler = http.post(RPC_URL, async ({ request }) => {
    const body = z.union([RpcBody, z.array(RpcBody)]).parse(await request.json());
    return HttpResponse.json(
      Array.isArray(body) ? await Promise.all(body.map((b) => respond(b, handle))) : await respond(body, handle),
    );
  });
  return { handler, state };
}
