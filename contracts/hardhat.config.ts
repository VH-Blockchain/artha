import hardhatNetworkHelpers from "@nomicfoundation/hardhat-network-helpers";
import hardhatNodeTestRunner from "@nomicfoundation/hardhat-node-test-runner";
import hardhatViem from "@nomicfoundation/hardhat-viem";
import hardhatViemAssertions from "@nomicfoundation/hardhat-viem-assertions";
import { defineConfig } from "hardhat/config";

// ADR-005: Hardhat (build, deploy, TS tests) + Foundry (fuzz/invariant/fork) share ./src.
// Test mocks (test/mocks) are compiled as sources so the TS tests can deploy them.
export default defineConfig({
  plugins: [hardhatViem, hardhatNodeTestRunner, hardhatViemAssertions, hardhatNetworkHelpers],
  solidity: {
    profiles: {
      default: { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 10_000 } } },
      production: { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 10_000 } } },
    },
  },
  paths: {
    sources: { solidity: ["./src", "./test/mocks"] },
    tests: { solidity: "./test-foundry", nodejs: "./test" },
  },
  networks: {
    // A local test node (e.g. Foundry's, plain or --fork-url) for scripts/deploy/local.ts. No keys here: golden rule 4.
    localhost: { type: "http", chainType: "l1", url: process.env["LOCAL_RPC_URL"] ?? "http://127.0.0.1:8545" },
  },
});
