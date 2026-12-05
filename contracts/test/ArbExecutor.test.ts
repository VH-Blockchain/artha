// Transactions in the fixture and the revert tables must be sent in nonce order, one after another.
/* oxlint-disable no-await-in-loop */
/**
 * P4.8 Hardhat unit tests: ArbExecutor + adapters + flash modules + factory against mocks.
 * Run: pnpm --filter @arb/contracts test:hardhat
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { type Address, encodeAbiParameters, getAddress, maxUint256, parseEventLogs, zeroAddress } from "viem";

const { viem, networkHelpers } = await network.create();
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
const enc = {
  pair: (p: Address) => encodeAbiParameters([{ type: "address" }], [p]),
  fee: (f: number) => encodeAbiParameters([{ type: "uint24" }], [f]),
};
const Mode = { USER: 0, INTERNAL: 1, FLASH_BALANCER: 2, FLASH_AAVE: 3 } as const;

/** node:test's describe/it return promises by design; the floating-promise rule is off for these files. */
const deadline = async () => BigInt(await networkHelpers.time.latest()) + 600n;

async function deploy() {
  const [owner, operator, stranger, guardian] = await viem.getWalletClients();
  if (!owner || !operator || !stranger || !guardian) throw new Error("hardhat network needs 4 accounts");
  const publicClient = await viem.getPublicClient();
  const weth = await viem.deployContract("MockERC20", ["Wrapped Ether", "WETH", 18]);
  const usdc = await viem.deployContract("MockERC20", ["USD Coin", "USDC", 6]);
  const dai = await viem.deployContract("MockERC20", ["Dai", "DAI", 18]);
  const other = await viem.deployContract("MockERC20", ["Other", "OTH", 18]);

  // Two V2 "DEXs": WETH at $3000 on X, $3100 on Y. DAI/USDC on Y at 1:1.
  const fx = await viem.deployContract("MockV2Factory");
  const fy = await viem.deployContract("MockV2Factory");
  for (const f of [fx, fy]) {
    await weth.write.mint([f.address, 20_000n * E18]);
    await usdc.write.mint([f.address, 100_000_000n * E6]);
    await dai.write.mint([f.address, 100_000_000n * E18]);
  }
  await fx.write.createSeeded([weth.address, usdc.address, 10_000n * E18, 30_000_000n * E6]);
  await fy.write.createSeeded([weth.address, usdc.address, 10_000n * E18, 31_000_000n * E6]);
  await fy.write.createSeeded([dai.address, usdc.address, 3_000_000n * E18, 3_000_000n * E6]);
  const pairX = getAddress(await fx.read.getPair([weth.address, usdc.address]));
  const pairY = getAddress(await fy.read.getPair([weth.address, usdc.address]));
  const pairDaiUsdcY = getAddress(await fy.read.getPair([dai.address, usdc.address]));

  // "V3" WETH/DAI at $3050, 0.05%.
  const f3 = await viem.deployContract("MockV3Factory");
  await f3.write.createPool([weth.address, dai.address, 500]);
  const [t0] = BigInt(weth.address) < BigInt(dai.address) ? [weth.address] : [dai.address];
  const pool3 = await viem.getContractAt(
    "MockV3Pool",
    getAddress(await f3.read.pools([await keyOf(weth.address, dai.address, 500)])),
  );
  // price = token1 per token0 (1e18 fixed): DAI per WETH or WETH per DAI.
  await pool3.write.set([t0 === weth.address ? 3_050n * E18 : E18 / 3_050n, maxUint256]);
  await weth.write.mint([pool3.address, 10_000n * E18]);
  await dai.write.mint([pool3.address, 100_000_000n * E18]);

  const v2x = await viem.deployContract("UniswapV2Adapter", [fx.address, await fx.read.initCodeHash(), 30n]);
  const v2y = await viem.deployContract("UniswapV2Adapter", [fy.address, await fy.read.initCodeHash(), 30n]);
  const v3 = await viem.deployContract("UniswapV3Adapter", [f3.address, await f3.read.initCodeHash()]);

  const vault = await viem.deployContract("MockBalancerVault");
  const aavePool = await viem.deployContract("MockAavePool");
  for (const lender of [vault, aavePool]) {
    await usdc.write.mint([lender.address, 10_000_000n * E6]);
    await weth.write.mint([lender.address, 10_000n * E18]);
  }
  const balancer = await viem.deployContract("BalancerFlashLoan", [vault.address]);
  const aave = await viem.deployContract("AaveV3FlashLoan", [aavePool.address]);

  const impl = await viem.deployContract("ArbExecutor");
  const factory = await viem.deployContract("ExecutorFactory", [
    owner.account.address,
    impl.address,
    guardian.account.address,
  ]);
  await factory.write.setDefaults([
    {
      adapterIds: [1, 2, 3],
      adapters: [v2x.address, v2y.address, v3.address],
      tokens: [weth.address, usdc.address, dai.address],
      balancerModule: balancer.address,
      aaveModule: aave.address,
    },
  ]);
  const created = await factory.write.createExecutor();
  const receipt = await publicClient.waitForTransactionReceipt({ hash: created });
  const [ev] = parseEventLogs({ abi: factory.abi, logs: receipt.logs, eventName: "ExecutorCreated" });
  const executor = await viem.getContractAt("ArbExecutor", ev!.args.executor);

  // Owner funds: USDC for INTERNAL mode and for approvals in USER mode.
  await usdc.write.mint([owner.account.address, 1_000_000n * E6]);
  await usdc.write.approve([executor.address, maxUint256]);
  await executor.write.deposit([usdc.address, 200_000n * E6]);

  /** USDC → WETH on X (cheap) → USDC on Y (dear). */
  const twoHop = (minOut0 = 0n, minOut1 = 0n) => ({
    startToken: usdc.address,
    hops: [
      { adapterId: 1, tokenIn: usdc.address, tokenOut: weth.address, minAmountOut: minOut0, data: enc.pair(pairX) },
      { adapterId: 2, tokenIn: weth.address, tokenOut: usdc.address, minAmountOut: minOut1, data: enc.pair(pairY) },
    ],
  });
  /** USDC → WETH on X → DAI on V3 ($3050) → USDC on Y (1:1). */
  const triangle = () => ({
    startToken: usdc.address,
    hops: [
      { adapterId: 1, tokenIn: usdc.address, tokenOut: weth.address, minAmountOut: 0n, data: enc.pair(pairX) },
      { adapterId: 3, tokenIn: weth.address, tokenOut: dai.address, minAmountOut: 0n, data: enc.fee(500) },
      { adapterId: 2, tokenIn: dai.address, tokenOut: usdc.address, minAmountOut: 0n, data: enc.pair(pairDaiUsdcY) },
    ],
  });
  /** Expected 2-hop output from the adapters' own view functions. */
  const expectTwoHop = async (amountIn: bigint) => {
    const [r0x, r1x] = await (await viem.getContractAt("MockV2Pair", pairX)).read.getReserves();
    const [r0y, r1y] = await (await viem.getContractAt("MockV2Pair", pairY)).read.getReserves();
    const usdcIs0 = BigInt(usdc.address) < BigInt(weth.address);
    const [uX, wX] = usdcIs0 ? [r0x, r1x] : [r1x, r0x];
    const [uY, wY] = usdcIs0 ? [r0y, r1y] : [r1y, r0y];
    const mid = await v2x.read.getAmountOut([amountIn, uX, wX]);
    return v2y.read.getAmountOut([mid, wY, uY]);
  };
  return {
    owner,
    operator,
    stranger,
    guardian,
    publicClient,
    weth,
    usdc,
    dai,
    other,
    fx,
    pairX,
    pairY,
    v2x,
    v2y,
    v3,
    pool3,
    vault,
    aavePool,
    balancer,
    aave,
    impl,
    factory,
    executor,
    twoHop,
    triangle,
    expectTwoHop,
  };
}

async function keyOf(a: Address, b: Address, fee: number) {
  const { keccak256 } = await import("viem");
  const [t0, t1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, fee]));
}

const fixture = () => networkHelpers.loadFixture(deploy);

describe("ArbExecutor", () => {
  describe("execution", () => {
    it("2-hop V2/V2 INTERNAL: profit equals the adapters' math and stays in the executor", async () => {
      const { executor, usdc, twoHop, expectTwoHop, owner } = await fixture();
      const amountIn = 20_000n * E6;
      const out = await expectTwoHop(amountIn);
      assert.ok(out > amountIn, "fixture must be profitable");
      const before = await usdc.read.balanceOf([executor.address]);
      const tx = executor.write.executeArb([twoHop(), amountIn, out - amountIn, await deadline(), Mode.INTERNAL]);
      await viem.assertions.emitWithArgs(tx, executor, "ArbExecuted", [
        await routeHash(twoHop()),
        getAddress(usdc.address),
        amountIn,
        out,
        out - amountIn,
        getAddress(owner.account.address),
      ]);
      assert.equal(await usdc.read.balanceOf([executor.address]), before + out - amountIn);
    });

    it("USER mode pulls the principal and returns principal + profit to the caller", async () => {
      const { executor, usdc, twoHop, expectTwoHop, owner } = await fixture();
      const amountIn = 10_000n * E6;
      const out = await expectTwoHop(amountIn);
      const before = await usdc.read.balanceOf([executor.address]);
      const ownerBefore = await usdc.read.balanceOf([owner.account.address]);
      await executor.write.executeArb([twoHop(), amountIn, 1n, await deadline(), Mode.USER]);
      assert.equal(await usdc.read.balanceOf([owner.account.address]), ownerBefore + out - amountIn);
      assert.equal(await usdc.read.balanceOf([executor.address]), before);
    });

    it("3-hop triangular V2 → V3 → V2", async () => {
      const { executor, usdc, triangle } = await fixture();
      const before = await usdc.read.balanceOf([executor.address]);
      await executor.write.executeArb([triangle(), 5_000n * E6, 1n, await deadline(), Mode.INTERNAL]);
      assert.ok((await usdc.read.balanceOf([executor.address])) > before);
    });

    it("flash loans: Balancer (fee 0) and Aave (5 bps) repay and keep the net profit", async () => {
      const { executor, usdc, twoHop, expectTwoHop, vault, aavePool } = await fixture();
      const amountIn = 20_000n * E6;
      const out = await expectTwoHop(amountIn);
      const b0 = await usdc.read.balanceOf([executor.address]);
      await executor.write.executeArb([twoHop(), amountIn, 1n, await deadline(), Mode.FLASH_BALANCER]);
      const b1 = await usdc.read.balanceOf([executor.address]);
      assert.equal(b1 - b0, out - amountIn);
      assert.equal(await usdc.read.balanceOf([vault.address]), 10_000_000n * E6);

      const out2 = await expectTwoHop(amountIn); // pools moved after the first trade
      const premium = (amountIn * 5n + 5_000n) / 10_000n;
      await executor.write.executeArb([twoHop(), amountIn, 1n, await deadline(), Mode.FLASH_AAVE]);
      assert.equal((await usdc.read.balanceOf([executor.address])) - b1, out2 - amountIn - premium);
      assert.equal(await usdc.read.balanceOf([aavePool.address]), 10_000_000n * E6 + premium);
    });

    it("flash fees are quoted like the lenders charge them", async () => {
      const { balancer, aave, vault, usdc } = await fixture();
      await vault.write.setFee([10n ** 15n]); // 0.1%
      assert.equal(await balancer.read.flashFee([usdc.address, 1_001n]), 2n); // mulUp
      assert.equal(await aave.read.flashFee([usdc.address, 1_000n]), 1n); // 0.5 → half up
      assert.equal(await balancer.read.maxFlashLoan([usdc.address]), 10_000_000n * E6);
      assert.equal(await aave.read.maxFlashLoan([usdc.address]), maxUint256);
    });
  });

  describe("reverts", () => {
    it("min profit, per-hop min out (adapter and executor), deadline", async () => {
      const { executor, v2x, twoHop, expectTwoHop } = await fixture();
      const amountIn = 20_000n * E6;
      const profit = (await expectTwoHop(amountIn)) - amountIn;
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(), amountIn, profit + 1n, await deadline(), Mode.INTERNAL]),
        executor,
        "InsufficientProfit",
      );
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(maxUint256), amountIn, 0n, await deadline(), Mode.INTERNAL]),
        v2x,
        "InsufficientOutput",
      );
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([
          twoHop(),
          amountIn,
          0n,
          BigInt(await networkHelpers.time.latest()) - 1n,
          Mode.INTERNAL,
        ]),
        executor,
        "DeadlineExpired",
      );
    });

    it("a lying adapter cannot fake output: the executor measures balances", async () => {
      const { executor, usdc, weth, pairY } = await fixture();
      const liar = await viem.deployContract("MaliciousAdapter");
      await executor.write.setAdapter([9, liar.address]);
      const route = {
        startToken: usdc.address,
        hops: [
          { adapterId: 9, tokenIn: usdc.address, tokenOut: weth.address, minAmountOut: 1n, data: "0x" as const },
          { adapterId: 2, tokenIn: weth.address, tokenOut: usdc.address, minAmountOut: 0n, data: enc.pair(pairY) },
        ],
      };
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([route, 1_000n * E6, 0n, await deadline(), Mode.INTERNAL]),
        executor,
        "HopOutputTooLow",
      );
    });

    it("unlisted token or adapter, broken route shapes, missing flash module", async () => {
      const { executor, usdc, other, twoHop } = await fixture();
      const d = await deadline();
      const r = twoHop();
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([
          { ...r, hops: [{ ...r.hops[0]!, adapterId: 7 }, r.hops[1]!] },
          E6,
          0n,
          d,
          Mode.INTERNAL,
        ]),
        executor,
        "AdapterNotAllowed",
      );
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([
          {
            startToken: usdc.address,
            hops: [
              { ...r.hops[0]!, tokenOut: other.address },
              { ...r.hops[1]!, tokenIn: other.address },
            ],
          },
          E6,
          0n,
          d,
          Mode.INTERNAL,
        ]),
        executor,
        "TokenNotAllowed",
      );
      for (const bad of [
        { startToken: usdc.address, hops: [] },
        { startToken: usdc.address, hops: [r.hops[0]!] }, // does not return to start
        { startToken: usdc.address, hops: [r.hops[1]!, r.hops[0]!] }, // discontinuous
        { startToken: usdc.address, hops: [r.hops[0]!, r.hops[1]!, r.hops[0]!, r.hops[1]!, r.hops[0]!] }, // > 4
      ]) {
        await viem.assertions.revertWithCustomError(
          executor.write.executeArb([bad, E6, 0n, d, Mode.INTERNAL]),
          executor,
          "InvalidRoute",
        );
      }
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([r, 0n, 0n, d, Mode.INTERNAL]),
        executor,
        "InvalidRoute",
      );
      await executor.write.setFlashModule([Mode.FLASH_AAVE, zeroAddress]);
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([r, E6, 0n, d, Mode.FLASH_AAVE]),
        executor,
        "FlashModuleNotSet",
      );
      await viem.assertions.revertWithCustomError(
        executor.write.setFlashModule([Mode.USER, zeroAddress]),
        executor,
        "InvalidConfig",
      );
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([r, 10n ** 12n * E6, 0n, d, Mode.INTERNAL]),
        executor,
        "InsufficientBalance",
      );
    });

    it("look-alike pools are rejected by the adapters", async () => {
      const { executor, usdc, weth, v2x, v3, twoHop } = await fixture();
      const fake = await viem.deployContract("FakePool");
      const r = twoHop();
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([
          { ...r, hops: [{ ...r.hops[0]!, data: enc.pair(fake.address) }, r.hops[1]!] },
          E6,
          0n,
          await deadline(),
          Mode.INTERNAL,
        ]),
        v2x,
        "PoolNotFromFactory",
      );
      const noPool = {
        adapterId: 3,
        tokenIn: usdc.address,
        tokenOut: weth.address,
        minAmountOut: 0n,
        data: enc.fee(3000),
      };
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([{ ...r, hops: [noPool, r.hops[1]!] }, E6, 0n, await deadline(), Mode.INTERNAL]),
        v3,
        "PoolNotFromFactory",
      );
      await viem.assertions.revertWithCustomError(
        fake.write.stealViaCallback([v3.address, weth.address, 1n]),
        v3,
        "UnauthorizedCallback",
      );
    });

    it("V3 partial fills revert (the adapter never keeps tokens)", async () => {
      const { executor, triangle, pool3, v3 } = await fixture();
      await pool3.write.set([await pool3.read.price(), 10n ** 15n]);
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([triangle(), 5_000n * E6, 0n, await deadline(), Mode.INTERNAL]),
        v3,
        "PartialFill",
      );
    });

    it("pause: owner or guardian (via factory); only the owner unpauses", async () => {
      const { executor, factory, twoHop, stranger, guardian } = await fixture();
      await viem.assertions.revertWithCustomError(
        executor.write.pause({ account: stranger.account }),
        executor,
        "NotAuthorized",
      );
      await viem.assertions.revertWithCustomError(
        factory.write.guardianPause([executor.address], { account: stranger.account }),
        factory,
        "NotGuardian",
      );
      await viem.assertions.revertWithCustomError(
        factory.write.guardianPause([stranger.account.address], { account: guardian.account }),
        factory,
        "UnknownExecutor",
      );
      await factory.write.guardianPause([executor.address], { account: guardian.account });
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(), E6, 0n, await deadline(), Mode.INTERNAL]),
        executor,
        "EnforcedPause",
      );
      await viem.assertions.revertWithCustomError(
        executor.write.unpause({ account: guardian.account }),
        executor,
        "OwnableUnauthorizedAccount",
      );
      await executor.write.unpause();
      await executor.write.pause();
      await executor.write.unpause();
    });
  });

  describe("roles and funds", () => {
    it("operator trades only within its limits, never with USER funding, and loses access when revoked or expired", async () => {
      const { executor, usdc, operator, stranger, twoHop } = await fixture();
      const op = { account: operator.account };
      const now = BigInt(await networkHelpers.time.latest());
      const tx = executor.write.setOperator([
        operator.account.address,
        {
          expiry: now + 86_400n,
          tokens: [{ token: usdc.address, maxTradeSize: 10_000n * E6, dailyCap: 25_000n * E6 }],
        },
      ]);
      await viem.assertions.emit(tx, executor, "OperatorSet");
      const d = await deadline();
      await executor.write.executeArb([twoHop(), 10_000n * E6, 0n, d, Mode.INTERNAL], op);
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(), 10_001n * E6, 0n, d, Mode.INTERNAL], op),
        executor,
        "LimitExceeded",
      );
      await executor.write.executeArb([twoHop(), 10_000n * E6, 0n, d, Mode.FLASH_BALANCER], op);
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(), 5_001n * E6, 0n, d, Mode.INTERNAL], op),
        executor,
        "LimitExceeded",
      );
      const [maxTrade, cap, spent] = await executor.read.operatorLimit([usdc.address]);
      assert.deepEqual([maxTrade, cap, spent], [10_000n * E6, 25_000n * E6, 20_000n * E6]);
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(), E6, 0n, d, Mode.USER], op),
        executor,
        "NotAuthorized",
      );
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(), E6, 0n, d, Mode.INTERNAL], { account: stranger.account }),
        executor,
        "NotAuthorized",
      );

      await networkHelpers.time.increase(86_400); // next UTC day resets the counter … and the expiry has passed
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(), E6, 0n, await deadline(), Mode.INTERNAL], op),
        executor,
        "NotAuthorized",
      );
      const now2 = BigInt(await networkHelpers.time.latest());
      await executor.write.setOperator([
        operator.account.address,
        {
          expiry: now2 + 86_400n,
          tokens: [{ token: usdc.address, maxTradeSize: 10_000n * E6, dailyCap: 25_000n * E6 }],
        },
      ]);
      await executor.write.executeArb([twoHop(), 10_000n * E6, 0n, await deadline(), Mode.INTERNAL], op);
      await viem.assertions.emit(executor.write.revokeOperator(), executor, "OperatorRevoked");
      await viem.assertions.revertWithCustomError(
        executor.write.executeArb([twoHop(), E6, 0n, await deadline(), Mode.INTERNAL], op),
        executor,
        "NotAuthorized",
      );
      await viem.assertions.revertWithCustomError(
        executor.write.setOperator([zeroAddress, { expiry: 0n, tokens: [] }]),
        executor,
        "InvalidConfig",
      );
    });

    it("only the owner moves funds or configuration; the operator cannot withdraw", async () => {
      const { executor, usdc, operator, stranger, owner } = await fixture();
      for (const who of [operator, stranger]) {
        const a = { account: who.account };
        await viem.assertions.revertWithCustomError(
          executor.write.withdraw([usdc.address, 1n, who.account.address], a),
          executor,
          "OwnableUnauthorizedAccount",
        );
        await viem.assertions.revertWithCustomError(
          executor.write.rescueERC20([usdc.address, who.account.address, 1n], a),
          executor,
          "OwnableUnauthorizedAccount",
        );
        await viem.assertions.revertWithCustomError(
          executor.write.rescueNative([who.account.address, 0n], a),
          executor,
          "OwnableUnauthorizedAccount",
        );
        await viem.assertions.revertWithCustomError(
          executor.write.setAdapter([1, who.account.address], a),
          executor,
          "OwnableUnauthorizedAccount",
        );
        await viem.assertions.revertWithCustomError(
          executor.write.setAllowedToken([usdc.address, false], a),
          executor,
          "OwnableUnauthorizedAccount",
        );
        await viem.assertions.revertWithCustomError(
          executor.write.deposit([usdc.address, 1n], a),
          executor,
          "OwnableUnauthorizedAccount",
        );
      }
      await viem.assertions.emitWithArgs(
        executor.write.withdraw([usdc.address, 5n, owner.account.address]),
        executor,
        "Withdrawn",
        [getAddress(usdc.address), 5n, getAddress(owner.account.address)],
      );
      await viem.assertions.emit(
        executor.write.rescueERC20([usdc.address, owner.account.address, 5n]),
        executor,
        "Rescued",
      );
      await viem.assertions.emit(executor.write.rescueNative([owner.account.address, 0n]), executor, "Rescued");
      await viem.assertions.emit(executor.write.setAllowedToken([usdc.address, true]), executor, "TokenAllowed");
    });

    it("ownership: two-step transfer, no renounce, clone initialized once, implementation locked", async () => {
      const { executor, impl, stranger, owner, factory } = await fixture();
      await executor.write.transferOwnership([stranger.account.address]);
      assert.equal(await executor.read.owner(), getAddress(owner.account.address));
      await executor.write.acceptOwnership({ account: stranger.account });
      assert.equal(await executor.read.owner(), getAddress(stranger.account.address));
      await viem.assertions.revertWithCustomError(
        executor.read.renounceOwnership({ account: stranger.account.address }),
        executor,
        "RenounceDisabled",
      );
      const cfg = { adapterIds: [], adapters: [], tokens: [], balancerModule: zeroAddress, aaveModule: zeroAddress };
      await viem.assertions.revertWithCustomError(
        executor.write.initialize([owner.account.address, cfg]),
        executor,
        "AlreadyInitialized",
      );
      await viem.assertions.revertWithCustomError(
        impl.write.initialize([owner.account.address, cfg]),
        impl,
        "AlreadyInitialized",
      );
      assert.equal(await executor.read.factory(), getAddress(factory.address));
    });

    it("factory: clones per user, copies defaults, admin-only configuration", async () => {
      const { factory, stranger, executor, owner, v2x } = await fixture();
      const mine = await factory.read.executorsOf([owner.account.address]);
      assert.deepEqual(mine, [getAddress(executor.address)]);
      assert.equal(await factory.read.isExecutor([executor.address]), true);
      assert.equal(await executor.read.adapters([1]), getAddress(v2x.address));
      await viem.assertions.emit(
        factory.write.createExecutor({ account: stranger.account }),
        factory,
        "ExecutorCreated",
      );
      const theirs = await factory.read.executorsOf([stranger.account.address]);
      assert.equal(theirs.length, 1);
      const theirAddress = theirs[0];
      assert.ok(theirAddress);
      const theirExec = await viem.getContractAt("ArbExecutor", theirAddress);
      assert.equal(await theirExec.read.owner(), getAddress(stranger.account.address));
      const cfg = { adapterIds: [1], adapters: [], tokens: [], balancerModule: zeroAddress, aaveModule: zeroAddress };
      await viem.assertions.revertWithCustomError(factory.write.setDefaults([cfg]), factory, "InvalidConfig");
      await viem.assertions.revertWithCustomError(
        factory.write.setGuardian([stranger.account.address], { account: stranger.account }),
        factory,
        "OwnableUnauthorizedAccount",
      );
      await viem.assertions.emit(factory.write.setGuardian([stranger.account.address]), factory, "GuardianSet");
      assert.equal((await factory.read.defaults()).adapters.length, 3);
    });
  });
});

interface RouteArg {
  startToken: Address;
  hops: Array<{ adapterId: number; tokenIn: Address; tokenOut: Address; minAmountOut: bigint; data: `0x${string}` }>;
}

async function routeHash(route: RouteArg) {
  const { keccak256 } = await import("viem");
  return keccak256(
    encodeAbiParameters(
      [
        {
          type: "tuple",
          components: [
            { name: "startToken", type: "address" },
            {
              name: "hops",
              type: "tuple[]",
              components: [
                { name: "adapterId", type: "uint8" },
                { name: "tokenIn", type: "address" },
                { name: "tokenOut", type: "address" },
                { name: "minAmountOut", type: "uint256" },
                { name: "data", type: "bytes" },
              ],
            },
          ],
        },
      ],
      [route],
    ),
  );
}
