// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ArbExecutor} from "../src/ArbExecutor.sol";
import {IArbExecutor} from "../src/interfaces/IArbExecutor.sol";
import {Fixture} from "./utils/Fixture.sol";

/// @notice Drives the executor with random routes, sizes, funding modes and min-profit values (as the owner).
contract ExecutorHandler is Test {
    ArbExecutor internal immutable executor;
    address internal immutable owner;
    bytes[] internal routes; // abi-encoded Route (struct arrays can't be copied to storage without via-ir)
    uint256 public successes;
    uint256 public totalProfit;

    constructor(ArbExecutor executor_, address owner_, bytes[] memory routes_) {
        executor = executor_;
        owner = owner_;
        for (uint256 i; i < routes_.length; ++i) {
            routes.push(routes_[i]);
        }
    }

    function trade(uint256 routeSeed, uint256 amountIn, uint256 modeSeed, uint256 minProfit) external {
        uint256 m = modeSeed % 3;
        IArbExecutor.FundingMode mode = m == 0
            ? IArbExecutor.FundingMode.INTERNAL
            : m == 1 ? IArbExecutor.FundingMode.FLASH_BALANCER : IArbExecutor.FundingMode.FLASH_AAVE;
        // The fuzzer favours extreme values (max minProfit, 1-unit sizes), which always revert. Shape most calls into
        // plausible trades so the invariant also covers successful ones; the rest stay adversarial.
        uint256 size = modeSeed % 4 == 0 ? bound(amountIn, 1, 150_000e6) : bound(amountIn, 1000e6, 50_000e6);
        uint256 floor = minProfit % 4 == 0 ? bound(minProfit, 0, 10_000e6) : 0;
        _trade(routes[routeSeed % routes.length], size, floor, mode);
    }

    function _trade(bytes memory encoded, uint256 amountIn, uint256 minProfit, IArbExecutor.FundingMode mode) internal {
        IArbExecutor.Route memory r = abi.decode(encoded, (IArbExecutor.Route));
        vm.prank(owner);
        try executor.executeArb(r, amountIn, minProfit, block.timestamp, mode) returns (uint256, uint256 profit) {
            ++successes;
            totalProfit += profit;
        } catch {}
    }
}

/// @notice P4.9 invariant: the executor never ends a transaction with less of the start token than it started
///         with. Any non-profitable path reverts, whatever the route, size or funding mode.
contract ExecutorInvariantTest is Fixture {
    ExecutorHandler internal handler;
    uint256 internal initialBalance;

    function setUp() public {
        setUpMarket();
        bytes[] memory rs = new bytes[](4);
        rs[0] = abi.encode(twoHop());
        rs[1] = abi.encode(losingTwoHop());
        rs[2] = abi.encode(triangle());
        rs[3] = abi.encode(twoHop());
        handler = new ExecutorHandler(executor, owner, rs);
        initialBalance = usdc.balanceOf(address(executor));
        targetContract(address(handler));
    }

    function invariant_startTokenNeverDecreases() public view {
        assertEq(usdc.balanceOf(address(executor)), initialBalance + handler.totalProfit());
        assertEq(weth.balanceOf(address(executor)), 0, "no stranded intermediates");
        assertEq(dai.balanceOf(address(executor)), 0, "no stranded intermediates");
    }

    /// @dev Non-vacuous: some random trades must have succeeded (and made money) for the invariant to mean anything.
    function afterInvariant() public view {
        assertGt(handler.successes(), 0, "no successful trades");
        assertGt(handler.totalProfit(), 0);
    }

    function testFuzz_unprofitableAlwaysReverts(uint256 amountIn) public {
        amountIn = bound(amountIn, 1, 150_000e6);
        uint256 before = usdc.balanceOf(address(executor));
        vm.prank(owner);
        vm.expectRevert();
        executor.executeArb(losingTwoHop(), amountIn, 0, block.timestamp, IArbExecutor.FundingMode.INTERNAL);
        assertEq(usdc.balanceOf(address(executor)), before);
    }
}
