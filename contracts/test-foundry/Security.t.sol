// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IArbExecutor} from "../src/interfaces/IArbExecutor.sol";
import {UniswapV3Adapter} from "../src/adapters/UniswapV3Adapter.sol";
import {BalancerFlashLoan} from "../src/flashloan/BalancerFlashLoan.sol";
import {AaveV3FlashLoan} from "../src/flashloan/AaveV3FlashLoan.sol";
import {IBalancerVault} from "../src/interfaces/external/IBalancerVault.sol";
import {IAavePool} from "../src/interfaces/external/IAavePool.sol";
import {ReentrantToken, FeeOnTransferToken, RebasingToken, ReturnsFalseToken} from "../test/mocks/Tokens.sol";
import {FakePool, FlashAttacker} from "../test/mocks/Attackers.sol";
import {Fixture} from "./utils/Fixture.sol";

/// @notice P4.10: re-entrancy, forged callbacks, hostile tokens.
contract SecurityTest is Fixture {
    function setUp() public {
        setUpMarket();
    }

    function _route(address start, address mid, address pAB, address pBA)
        internal
        pure
        returns (IArbExecutor.Route memory r)
    {
        r.startToken = start;
        r.hops = new IArbExecutor.Hop[](2);
        r.hops[0] = IArbExecutor.Hop(1, start, mid, 0, abi.encode(pAB));
        r.hops[1] = IArbExecutor.Hop(2, mid, start, 0, abi.encode(pBA));
    }

    /// @dev A token in the route re-enters executeArb (and withdraw) during its transfer: both are refused.
    function test_reentrancyThroughTokenTransferIsBlocked() public {
        ReentrantToken rnt = new ReentrantToken();
        rnt.mint(address(fx), 10_000e18);
        rnt.mint(address(fy), 10_000e18);
        usdc.mint(address(fx), 30_000_000e6);
        usdc.mint(address(fy), 31_000_000e6);
        address px = fx.createSeeded(address(rnt), address(usdc), 10_000e18, 30_000_000e6);
        address py = fy.createSeeded(address(rnt), address(usdc), 10_000e18, 31_000_000e6);
        vm.prank(owner);
        executor.setAllowedToken(address(rnt), true);

        IArbExecutor.Route memory r = _route(address(usdc), address(rnt), px, py);
        rnt.arm(
            address(executor),
            abi.encodeCall(executor.executeArb, (r, 1e6, 0, block.timestamp, IArbExecutor.FundingMode.INTERNAL))
        );
        vm.prank(owner);
        executor.executeArb(r, 10_000e6, 0, block.timestamp, IArbExecutor.FundingMode.INTERNAL);
        assertTrue(rnt.reentered());
        assertFalse(rnt.lastCallOk());
        assertEq(bytes4(rnt.lastRevert()), ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);

        rnt.arm(address(executor), abi.encodeCall(executor.withdraw, (address(usdc), 1, address(rnt))));
        vm.prank(owner);
        executor.executeArb(r, 10_000e6, 0, block.timestamp, IArbExecutor.FundingMode.INTERNAL);
        assertFalse(rnt.lastCallOk()); // not the owner (and the lock is held)
    }

    function test_fakeV3CallbackCannotPull() public {
        weth.mint(address(v3), 1e18); // even if the adapter held funds
        FakePool fake = new FakePool();
        vm.expectRevert(UniswapV3Adapter.UnauthorizedCallback.selector);
        fake.stealViaCallback(address(v3), address(weth), 1e18);
        vm.expectRevert(UniswapV3Adapter.UnauthorizedCallback.selector);
        v3.uniswapV3SwapCallback(1, 0, abi.encode(address(weth)));
    }

    function test_flashCallbacksRejectAttackers() public {
        FlashAttacker attacker = new FlashAttacker();
        vm.expectRevert(BalancerFlashLoan.UnauthorizedCallback.selector);
        attacker.callBalancerCallback(address(balancer), address(usdc), 1e6, "");

        // Even the real vault cannot trigger the module outside a loan it started.
        address[] memory t = new address[](1);
        uint256[] memory a = new uint256[](1);
        vm.prank(address(vault));
        vm.expectRevert(BalancerFlashLoan.UnauthorizedCallback.selector);
        balancer.receiveFlashLoan(t, a, a, "");

        vm.expectRevert(AaveV3FlashLoan.UnauthorizedCallback.selector);
        aave.executeOperation(address(usdc), 1e6, 0, address(aave), "");
        vm.prank(address(aavePool));
        vm.expectRevert(AaveV3FlashLoan.UnauthorizedCallback.selector);
        aave.executeOperation(address(usdc), 1e6, 0, address(this), ""); // wrong initiator

        vm.expectRevert(IArbExecutor.UnauthorizedCallback.selector);
        executor.onFlashLoan(address(usdc), 1e6, 0, "");
        vm.prank(address(balancer));
        vm.expectRevert(IArbExecutor.UnauthorizedCallback.selector);
        executor.onFlashLoan(address(usdc), 1e6, 0, ""); // module, but no loan in progress
    }

    /// @dev A module that never calls back must not make executeArb "succeed".
    function test_flashModuleThatSkipsCallbackReverts() public {
        SilentModule silent = new SilentModule();
        vm.startPrank(owner);
        executor.setFlashModule(IArbExecutor.FundingMode.FLASH_BALANCER, address(silent));
        vm.expectRevert(IArbExecutor.UnauthorizedCallback.selector);
        executor.executeArb(twoHop(), 1000e6, 0, block.timestamp, IArbExecutor.FundingMode.FLASH_BALANCER);
        vm.stopPrank();
    }

    function test_flashRepaymentShortReverts() public {
        // Borrow 1,000,000 USDC through Aave and trade the losing direction: cannot repay amount + premium.
        vm.prank(owner);
        executor.withdraw(address(usdc), 200_000e6, owner);
        vm.prank(owner);
        vm.expectRevert();
        executor.executeArb(losingTwoHop(), 1_000_000e6, 0, block.timestamp, IArbExecutor.FundingMode.FLASH_AAVE);
    }

    function test_hostileTokensAreRefused() public {
        // Fee-on-transfer start token in USER mode: the received amount differs.
        FeeOnTransferToken fot = new FeeOnTransferToken(100);
        vm.prank(owner);
        executor.setAllowedToken(address(fot), true);
        fot.mint(owner, 1e24);
        IArbExecutor.Route memory r = _route(address(fot), address(weth), address(1), address(2));
        vm.startPrank(owner);
        fot.approve(address(executor), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.UnsupportedToken.selector, address(fot)));
        executor.executeArb(r, 1e18, 0, block.timestamp, IArbExecutor.FundingMode.USER);
        vm.stopPrank();

        // Rebasing start token: same check.
        RebasingToken rbs = new RebasingToken();
        vm.prank(owner);
        executor.setAllowedToken(address(rbs), true);
        rbs.mint(owner, 1e24);
        vm.startPrank(owner);
        rbs.approve(address(executor), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(IArbExecutor.UnsupportedToken.selector, address(rbs)));
        executor.executeArb(
            _route(address(rbs), address(weth), address(1), address(2)),
            1e18,
            0,
            block.timestamp,
            IArbExecutor.FundingMode.USER
        );
        vm.stopPrank();

        // Token whose transfer returns false: SafeERC20 reverts.
        ReturnsFalseToken rft = new ReturnsFalseToken();
        vm.prank(owner);
        executor.setAllowedToken(address(rft), true);
        rft.mint(owner, 1e24);
        rft.setFail(true);
        vm.startPrank(owner);
        rft.approve(address(executor), type(uint256).max);
        vm.expectRevert();
        executor.executeArb(
            _route(address(rft), address(weth), address(1), address(2)),
            1e18,
            0,
            block.timestamp,
            IArbExecutor.FundingMode.USER
        );
        vm.stopPrank();
    }

    function test_flashModulesRejectZeroLender() public {
        vm.expectRevert(BalancerFlashLoan.InvalidConfig.selector);
        new BalancerFlashLoan(IBalancerVault(address(0)));
        vm.expectRevert(AaveV3FlashLoan.InvalidConfig.selector);
        new AaveV3FlashLoan(IAavePool(address(0)));
        vm.expectRevert(UniswapV3Adapter.InvalidConfig.selector);
        new UniswapV3Adapter(address(0), bytes32(0));
    }
}

/// @dev Implements IFlashLoanProvider without ever calling the borrower back.
contract SilentModule {
    function flashLoan(address, uint256, bytes calldata) external {}
}
