// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ArbExecutor} from "../src/ArbExecutor.sol";
import {ExecutorFactory} from "../src/ExecutorFactory.sol";
import {IArbExecutor} from "../src/interfaces/IArbExecutor.sol";
import {UniswapV3Adapter} from "../src/adapters/UniswapV3Adapter.sol";
import {MaliciousAdapter} from "../test/mocks/Attackers.sol";
import {Fixture} from "./utils/Fixture.sol";

/// @notice Unit coverage of the executor, factory, adapters and flash modules (mirrors the Hardhat suite so
///         `forge coverage` measures every path: DoD ≥ 95% lines).
contract ExecutorUnitTest is Fixture {
    address internal operator = makeAddr("operator");
    address internal stranger = makeAddr("stranger");

    event ArbExecuted(
        bytes32 indexed routeHash,
        address indexed tokenIn,
        uint256 amountIn,
        uint256 amountOut,
        uint256 profit,
        address indexed caller
    );

    function setUp() public {
        setUpMarket();
    }

    function _exec(IArbExecutor.Route memory r, uint256 amountIn, uint256 minProfit, IArbExecutor.FundingMode mode)
        internal
        returns (uint256 out, uint256 profit)
    {
        return executor.executeArb(r, amountIn, minProfit, block.timestamp, mode);
    }

    function _expectedTwoHop(uint256 amountIn) internal view returns (uint256) {
        (uint112 x0, uint112 x1,) = MockPair(pairX).getReserves();
        (uint112 y0, uint112 y1,) = MockPair(pairY).getReserves();
        bool u0 = address(usdc) < address(weth);
        uint256 mid = v2x.getAmountOut(amountIn, u0 ? x0 : x1, u0 ? x1 : x0);
        return v2y.getAmountOut(mid, u0 ? y1 : y0, u0 ? y0 : y1);
    }

    // ───────────── execution modes ─────────────

    function test_internalEmitsAndKeepsProfit() public {
        uint256 out = _expectedTwoHop(20_000e6);
        uint256 before = usdc.balanceOf(address(executor));
        vm.expectEmit(address(executor));
        emit ArbExecuted(keccak256(abi.encode(twoHop())), address(usdc), 20_000e6, out, out - 20_000e6, owner);
        vm.prank(owner);
        (uint256 got, uint256 profit) = _exec(twoHop(), 20_000e6, 1, IArbExecutor.FundingMode.INTERNAL);
        assertEq(got, out);
        assertEq(usdc.balanceOf(address(executor)), before + profit);
    }

    function test_userModeReturnsEverythingToCaller() public {
        uint256 out = _expectedTwoHop(10_000e6);
        uint256 ownerBefore = usdc.balanceOf(owner);
        uint256 exBefore = usdc.balanceOf(address(executor));
        vm.prank(owner);
        _exec(twoHop(), 10_000e6, 0, IArbExecutor.FundingMode.USER);
        assertEq(usdc.balanceOf(owner), ownerBefore + out - 10_000e6);
        assertEq(usdc.balanceOf(address(executor)), exBefore);
    }

    function test_flashBalancerAndAave() public {
        uint256 out = _expectedTwoHop(20_000e6);
        uint256 b0 = usdc.balanceOf(address(executor));
        vm.prank(owner);
        _exec(twoHop(), 20_000e6, 0, IArbExecutor.FundingMode.FLASH_BALANCER);
        assertEq(usdc.balanceOf(address(executor)) - b0, out - 20_000e6);

        uint256 out2 = _expectedTwoHop(20_000e6);
        uint256 premium = (uint256(20_000e6) * 5 + 5000) / 10_000;
        uint256 b1 = usdc.balanceOf(address(executor));
        vm.prank(owner);
        _exec(twoHop(), 20_000e6, 0, IArbExecutor.FundingMode.FLASH_AAVE);
        assertEq(usdc.balanceOf(address(executor)) - b1, out2 - 20_000e6 - premium);
    }

    function test_triangle() public {
        uint256 before = usdc.balanceOf(address(executor));
        vm.prank(owner);
        _exec(triangle(), 5000e6, 1, IArbExecutor.FundingMode.INTERNAL);
        assertGt(usdc.balanceOf(address(executor)), before);
    }

    // ───────────── validation reverts ─────────────

    function test_validationReverts() public {
        IArbExecutor.Route memory r = twoHop();
        vm.startPrank(owner);

        vm.expectRevert(IArbExecutor.DeadlineExpired.selector);
        executor.executeArb(r, 1e6, 0, block.timestamp - 1, IArbExecutor.FundingMode.INTERNAL);

        vm.expectRevert(IArbExecutor.InvalidRoute.selector);
        _exec(r, 0, 0, IArbExecutor.FundingMode.INTERNAL);

        IArbExecutor.Route memory empty;
        empty.startToken = address(usdc);
        vm.expectRevert(IArbExecutor.InvalidRoute.selector);
        _exec(empty, 1e6, 0, IArbExecutor.FundingMode.INTERNAL);

        IArbExecutor.Route memory five = twoHop();
        five.hops = new IArbExecutor.Hop[](5);
        vm.expectRevert(IArbExecutor.InvalidRoute.selector);
        _exec(five, 1e6, 0, IArbExecutor.FundingMode.INTERNAL);

        IArbExecutor.Route memory open = twoHop();
        open.hops[1].tokenOut = address(dai);
        vm.expectRevert(IArbExecutor.InvalidRoute.selector); // does not return to start
        _exec(open, 1e6, 0, IArbExecutor.FundingMode.INTERNAL);

        IArbExecutor.Route memory gap = twoHop();
        gap.hops[1].tokenIn = address(dai);
        vm.expectRevert(IArbExecutor.InvalidRoute.selector); // discontinuous
        _exec(gap, 1e6, 0, IArbExecutor.FundingMode.INTERNAL);

        IArbExecutor.Route memory badAdapter = twoHop();
        badAdapter.hops[0].adapterId = 9;
        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.AdapterNotAllowed.selector, uint8(9)));
        _exec(badAdapter, 1e6, 0, IArbExecutor.FundingMode.INTERNAL);

        executor.setAllowedToken(address(weth), false);
        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.TokenNotAllowed.selector, address(weth)));
        _exec(r, 1e6, 0, IArbExecutor.FundingMode.INTERNAL);
        executor.setAllowedToken(address(weth), true);

        executor.setAllowedToken(address(usdc), false);
        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.TokenNotAllowed.selector, address(usdc)));
        _exec(r, 1e6, 0, IArbExecutor.FundingMode.INTERNAL);
        executor.setAllowedToken(address(usdc), true);

        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.InsufficientBalance.selector, 200_000e6, 300_000e6));
        _exec(r, 300_000e6, 0, IArbExecutor.FundingMode.INTERNAL);

        executor.setFlashModule(IArbExecutor.FundingMode.FLASH_AAVE, address(0));
        vm.expectRevert(
            abi.encodeWithSelector(IArbExecutor.FlashModuleNotSet.selector, IArbExecutor.FundingMode.FLASH_AAVE)
        );
        _exec(r, 1e6, 0, IArbExecutor.FundingMode.FLASH_AAVE);

        vm.expectRevert(IArbExecutor.InvalidConfig.selector);
        executor.setFlashModule(IArbExecutor.FundingMode.INTERNAL, address(1));

        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.InsufficientProfit.selector, 0, 0));
        _exec(losingTwoHop(), 10_000e6, 0, IArbExecutor.FundingMode.INTERNAL);
        vm.stopPrank();
    }

    function test_hopOutputMeasuredNotTrusted() public {
        MaliciousAdapter liar = new MaliciousAdapter();
        IArbExecutor.Route memory r = twoHop();
        r.hops[0].adapterId = 9;
        r.hops[0].minAmountOut = 1;
        vm.startPrank(owner);
        executor.setAdapter(9, address(liar));
        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.HopOutputTooLow.selector, 0, 0, 1));
        _exec(r, 1000e6, 0, IArbExecutor.FundingMode.INTERNAL);
        liar.setMode(MaliciousAdapter.Mode.ShortChange);
        weth.mint(address(liar), 1e18);
        r.hops[0].minAmountOut = 1e15;
        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.HopOutputTooLow.selector, 0, 1e15 - 1, 1e15));
        _exec(r, 1000e6, 0, IArbExecutor.FundingMode.INTERNAL);
        vm.stopPrank();
    }

    // ───────────── operator (ADR-010) ─────────────

    function _limits(uint64 expiry) internal view returns (IArbExecutor.Limits memory l) {
        l.expiry = expiry;
        l.tokens = new IArbExecutor.TokenLimit[](1);
        l.tokens[0] = IArbExecutor.TokenLimit(address(usdc), 10_000e6, 25_000e6);
    }

    function test_operatorLimits() public {
        vm.prank(owner);
        executor.setOperator(operator, _limits(uint64(block.timestamp + 1 days)));

        vm.startPrank(operator);
        _exec(twoHop(), 10_000e6, 0, IArbExecutor.FundingMode.INTERNAL);
        vm.expectRevert(IArbExecutor.LimitExceeded.selector);
        _exec(twoHop(), 10_001e6, 0, IArbExecutor.FundingMode.INTERNAL);
        _exec(twoHop(), 10_000e6, 0, IArbExecutor.FundingMode.FLASH_BALANCER);
        vm.expectRevert(IArbExecutor.LimitExceeded.selector);
        _exec(twoHop(), 5001e6, 0, IArbExecutor.FundingMode.INTERNAL);
        vm.expectRevert(IArbExecutor.NotAuthorized.selector);
        _exec(twoHop(), 1e6, 0, IArbExecutor.FundingMode.USER);
        vm.stopPrank();

        (uint128 maxTrade, uint128 cap, uint128 spent) = executor.operatorLimit(address(usdc));
        assertEq(maxTrade, 10_000e6);
        assertEq(cap, 25_000e6);
        assertEq(spent, 20_000e6);

        // Not the operator; then expiry; then a new UTC day resets the counter under a fresh grant.
        vm.prank(stranger);
        vm.expectRevert(IArbExecutor.NotAuthorized.selector);
        _exec(twoHop(), 1e6, 0, IArbExecutor.FundingMode.INTERNAL);
        vm.warp(block.timestamp + 1 days + 1);
        (,, spent) = executor.operatorLimit(address(usdc));
        assertEq(spent, 0);
        vm.prank(operator);
        vm.expectRevert(IArbExecutor.NotAuthorized.selector);
        _exec(twoHop(), 1e6, 0, IArbExecutor.FundingMode.INTERNAL);
        vm.prank(owner);
        executor.setOperator(operator, _limits(uint64(block.timestamp + 1 days)));
        vm.prank(operator);
        _exec(twoHop(), 10_000e6, 0, IArbExecutor.FundingMode.INTERNAL);

        // A token without limits has a zero cap.
        IArbExecutor.Route memory r = twoHop();
        vm.prank(operator);
        vm.expectRevert(IArbExecutor.LimitExceeded.selector);
        executor.executeArb(_withStart(r, address(weth)), 1, 0, block.timestamp, IArbExecutor.FundingMode.INTERNAL);

        vm.prank(owner);
        executor.revokeOperator();
        assertEq(executor.operator(), address(0));
        vm.prank(operator);
        vm.expectRevert(IArbExecutor.NotAuthorized.selector);
        _exec(twoHop(), 1e6, 0, IArbExecutor.FundingMode.INTERNAL);

        vm.prank(owner);
        vm.expectRevert(IArbExecutor.InvalidConfig.selector);
        executor.setOperator(address(0), _limits(0));
    }

    /// @dev WETH → USDC (Y) → WETH (X): a valid route starting from WETH.
    function _withStart(IArbExecutor.Route memory, address start) internal view returns (IArbExecutor.Route memory r) {
        r.startToken = start;
        r.hops = new IArbExecutor.Hop[](2);
        r.hops[0] = IArbExecutor.Hop(2, address(weth), address(usdc), 0, abi.encode(pairY));
        r.hops[1] = IArbExecutor.Hop(1, address(usdc), address(weth), 0, abi.encode(pairX));
    }

    // ───────────── owner-only funds and config ─────────────

    function test_ownerOnly() public {
        vm.startPrank(stranger);
        bytes memory e = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger);
        vm.expectRevert(e);
        executor.withdraw(address(usdc), 1, stranger);
        vm.expectRevert(e);
        executor.rescueERC20(address(usdc), stranger, 1);
        vm.expectRevert(e);
        executor.rescueNative(payable(stranger), 0);
        vm.expectRevert(e);
        executor.setAdapter(1, stranger);
        vm.expectRevert(e);
        executor.setAllowedToken(address(usdc), false);
        vm.expectRevert(e);
        executor.setFlashModule(IArbExecutor.FundingMode.FLASH_AAVE, stranger);
        vm.expectRevert(e);
        executor.deposit(address(usdc), 1);
        vm.expectRevert(e);
        executor.setOperator(stranger, _limits(0));
        vm.expectRevert(e);
        executor.revokeOperator();
        vm.expectRevert(e);
        executor.unpause();
        vm.expectRevert(IArbExecutor.NotAuthorized.selector);
        executor.pause();
        vm.stopPrank();

        vm.startPrank(owner);
        executor.withdraw(address(usdc), 5, owner);
        executor.rescueERC20(address(usdc), owner, 5);
        vm.deal(address(executor), 1 ether);
        executor.rescueNative(payable(owner), 1 ether);
        assertEq(owner.balance, 1 ether);
        vm.deal(address(executor), 1 ether);
        address noReceive = address(new NoReceive()); // created before expectRevert: CREATE would consume it
        vm.expectRevert(IArbExecutor.InvalidConfig.selector);
        executor.rescueNative(payable(noReceive), 1 ether);
        vm.expectRevert(IArbExecutor.InvalidConfig.selector);
        executor.withdraw(address(usdc), 1, address(0));
        vm.expectRevert(IArbExecutor.InvalidConfig.selector);
        executor.rescueERC20(address(usdc), address(0), 1);
        vm.expectRevert(IArbExecutor.InvalidConfig.selector);
        executor.rescueNative(payable(address(0)), 0);
        vm.expectRevert(IArbExecutor.RenounceDisabled.selector);
        executor.renounceOwnership();
        vm.stopPrank();
    }

    function test_pauseAndGuardian() public {
        vm.prank(stranger);
        vm.expectRevert(ExecutorFactory.NotGuardian.selector);
        factory.guardianPause(address(executor));
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(ExecutorFactory.UnknownExecutor.selector, stranger));
        factory.guardianPause(stranger);
        vm.prank(guardian);
        factory.guardianPause(address(executor));
        vm.prank(owner);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        _exec(twoHop(), 1e6, 0, IArbExecutor.FundingMode.INTERNAL);
        vm.startPrank(owner);
        executor.unpause();
        executor.pause();
        executor.unpause();
        vm.stopPrank();
    }

    function test_initializationAndOwnership() public {
        IArbExecutor.InitConfig memory cfg;
        vm.expectRevert(IArbExecutor.AlreadyInitialized.selector);
        executor.initialize(owner, cfg);
        ArbExecutor impl = ArbExecutor(factory.IMPLEMENTATION());
        vm.expectRevert(IArbExecutor.AlreadyInitialized.selector);
        impl.initialize(owner, cfg);

        // A fresh clone rejects a zero owner and mismatched arrays.
        ArbExecutor fresh = ArbExecutor(_clone(address(impl)));
        vm.expectRevert(IArbExecutor.InvalidConfig.selector);
        fresh.initialize(address(0), cfg);
        cfg.adapterIds = new uint8[](1);
        vm.expectRevert(IArbExecutor.InvalidConfig.selector);
        fresh.initialize(owner, cfg);

        vm.prank(owner);
        executor.transferOwnership(stranger);
        assertEq(executor.owner(), owner);
        vm.prank(stranger);
        executor.acceptOwnership();
        assertEq(executor.owner(), stranger);
        assertEq(executor.factory(), address(factory));
    }

    function test_factory() public {
        address[] memory mine = factory.executorsOf(owner);
        assertEq(mine.length, 1);
        assertEq(mine[0], address(executor));
        assertTrue(factory.isExecutor(address(executor)));
        assertEq(factory.defaults().adapters.length, 3);

        vm.prank(stranger);
        ArbExecutor theirs = ArbExecutor(factory.createExecutor());
        assertEq(theirs.owner(), stranger);
        assertEq(theirs.adapters(1), address(v2x));

        IArbExecutor.InitConfig memory bad;
        bad.adapterIds = new uint8[](1);
        vm.expectRevert(ExecutorFactory.InvalidConfig.selector);
        factory.setDefaults(bad);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        factory.setGuardian(stranger);
        factory.setGuardian(stranger);
        assertEq(factory.guardian(), stranger);
        vm.expectRevert(ExecutorFactory.InvalidConfig.selector);
        new ExecutorFactory(address(this), address(0xdead), guardian);
    }

    // ───────────── adapters & flash modules ─────────────

    function test_v3AdapterReverts() public {
        IArbExecutor.Route memory r = triangle();
        vm.startPrank(owner);
        r.hops[1].minAmountOut = type(uint256).max;
        vm.expectRevert(); // InsufficientOutput(…, max)
        _exec(r, 5000e6, 0, IArbExecutor.FundingMode.INTERNAL);
        r = triangle();
        r.hops[1].data = abi.encode(uint24(3000)); // no such pool
        vm.expectRevert(
            abi.encodeWithSelector(
                UniswapV3Adapter.PoolNotFromFactory.selector, v3.poolFor(address(weth), address(dai), 3000)
            )
        );
        _exec(r, 5000e6, 0, IArbExecutor.FundingMode.INTERNAL);
        vm.stopPrank();
        pool3.set(pool3.price(), 1e15);
        vm.prank(owner);
        vm.expectRevert();
        _exec(triangle(), 5000e6, 0, IArbExecutor.FundingMode.INTERNAL);
    }

    function test_flashModuleViews() public {
        vault.setFee(1e15);
        assertEq(balancer.flashFee(address(usdc), 1001), 2);
        assertEq(balancer.maxFlashLoan(address(usdc)), 10_000_000e6);
        assertEq(aave.flashFee(address(usdc), 1000), 1);
        assertEq(aave.maxFlashLoan(address(usdc)), type(uint256).max);
        assertEq(v2x.pairFor(address(weth), address(usdc)), pairX);
        assertEq(v2x.pairFor(address(usdc), address(weth)), pairX);
        assertEq(v3.poolFor(address(dai), address(weth), 500), address(pool3));
    }

    function test_flashWithFeeShortfallReverts() public {
        vault.setFee(5e17); // 50%: the route cannot pay it
        vm.prank(owner);
        vm.expectRevert();
        _exec(twoHop(), 20_000e6, 0, IArbExecutor.FundingMode.FLASH_BALANCER);
    }

    function _clone(address impl) internal returns (address instance) {
        assembly {
            mstore(0x00, or(shr(0xe8, shl(0x60, impl)), 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000))
            mstore(0x20, or(shl(0x78, impl), 0x5af43d82803e903d91602b57fd5bf3))
            instance := create(0, 0x09, 0x37)
        }
    }
}

interface MockPair {
    function getReserves() external view returns (uint112, uint112, uint32);
}

contract NoReceive {}

