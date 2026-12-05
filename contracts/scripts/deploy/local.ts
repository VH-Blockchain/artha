/**
 * pnpm --filter @arb/contracts deploy:local   (= hardhat run scripts/deploy/local.ts --network localhost)
 *
 * Deploys to the local anvil (`pnpm anvil`, plain or `--fork-url`). On a mainnet fork the registry of chain 1
 * is used, so real DEX/flash-loan addresses are wired. Output: contracts/deployments/localhost-<chainId>.json
 * (git-ignored). Real networks get their own entry script and keystore-held keys in Phase 8.
 */
/* oxlint-disable no-console -- deployment CLI */
import { network } from "hardhat";
import { getAddress, type Address } from "viem";
import { deployCore, writeDeployment } from "./deploy-core.ts";

const conn = await network.create();
const { viem } = conn;
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
if (!deployer) throw new Error("no deployer account on this network");
const chainId = await publicClient.getChainId();
const admin = deployer.account.address;
const guardian: Address = process.env["GUARDIAN_ADDRESS"] ? getAddress(process.env["GUARDIAN_ADDRESS"]) : admin;

const dep = await deployCore(
  {
    // deploy-core passes only its own fixed contract names and matching constructor arguments.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    deployContract: async (name, args = []) => viem.deployContract(name as never, args as never),
    setDefaults: async (factory, cfg) => {
      const f = await viem.getContractAt("ExecutorFactory", factory);
      await publicClient.waitForTransactionReceipt({ hash: await f.write.setDefaults([cfg]) });
    },
  },
  {
    chainId,
    network: conn.networkName,
    admin,
    guardian,
    blockNumber: await publicClient.getBlockNumber(),
    log: console.log,
  },
);
for (const f of writeDeployment(dep, { writeRegistry: false })) console.log(`wrote ${f}`);
