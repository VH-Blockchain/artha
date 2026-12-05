// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {UniswapV2Adapter} from "../src/adapters/UniswapV2Adapter.sol";
import {MockERC20} from "../test/mocks/Tokens.sol";
import {MockV2Factory, MockV2Pair} from "../test/mocks/UniswapV2Mocks.sol";

/// @notice P4.9: the adapter's on-chain output equals the TS `amm-math` result. The vectors file is what
///         packages/amm-math is tested against, captured from the deployed UniswapV2Router02. A fuzz then checks
///         the real swap against the reference formula for random reserves and amounts.
contract V2AdapterMathTest is Test {
    UniswapV2Adapter internal adapter;
    MockV2Factory internal factory;
    MockERC20 internal a;
    MockERC20 internal b;

    function setUp() public {
        factory = new MockV2Factory();
        adapter = new UniswapV2Adapter(address(factory), factory.initCodeHash(), 30);
        a = new MockERC20("A", "A", 18);
        b = new MockERC20("B", "B", 18);
    }

    function test_matchesRouterVectors() public view {
        string memory json = vm.readFile("../packages/amm-math/test/fixtures/v2-router-vectors.json");
        uint256 n;
        for (uint256 i;; ++i) {
            string memory key = string.concat(".vectors[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, key)) break;
            uint256 amount = vm.parseUint(vm.parseJsonString(json, string.concat(key, ".amount")));
            uint256 rIn = vm.parseUint(vm.parseJsonString(json, string.concat(key, ".reserveIn")));
            uint256 rOut = vm.parseUint(vm.parseJsonString(json, string.concat(key, ".reserveOut")));
            uint256 expected = vm.parseUint(vm.parseJsonString(json, string.concat(key, ".amountOut")));
            assertEq(adapter.getAmountOut(amount, rIn, rOut), expected, string.concat("vector ", vm.toString(i)));
            ++n;
        }
        assertGe(n, 50, "vectors file read");
    }

    /// @dev Reference: UniswapV2Library.getAmountOut (997/1000).
    function _reference(uint256 amountIn, uint256 rIn, uint256 rOut) internal pure returns (uint256) {
        uint256 inWithFee = amountIn * 997;
        return (inWithFee * rOut) / (rIn * 1000 + inWithFee);
    }

    function testFuzz_swapEqualsReferenceAndPairAccepts(uint112 rA, uint112 rB, uint256 amountIn, bool aToB) public {
        rA = uint112(bound(rA, 1e6, type(uint112).max / 4));
        rB = uint112(bound(rB, 1e6, type(uint112).max / 4));
        (MockERC20 tIn, MockERC20 tOut, uint256 rIn, uint256 rOut) =
            aToB ? (a, b, uint256(rA), uint256(rB)) : (b, a, uint256(rB), uint256(rA));
        amountIn = bound(amountIn, 1, rIn);
        uint256 expected = _reference(amountIn, rIn, rOut);
        vm.assume(expected > 0);

        a.mint(address(factory), rA);
        b.mint(address(factory), rB);
        address pair = factory.createSeeded(address(a), address(b), rA, rB);

        tIn.mint(address(adapter), amountIn);
        uint256 got = adapter.swap(address(tIn), address(tOut), amountIn, expected, address(this), abi.encode(pair));
        assertEq(got, expected);
        assertEq(tOut.balanceOf(address(this)), expected);
        assertEq(tIn.balanceOf(address(adapter)), 0, "adapter keeps nothing");
        assertEq(tOut.balanceOf(address(adapter)), 0, "adapter keeps nothing");
    }

    function test_revertsBelowMinOutAndForForeignPairs() public {
        a.mint(address(factory), 1e24);
        b.mint(address(factory), 1e24);
        address pair = factory.createSeeded(address(a), address(b), 1e24, 1e24);
        a.mint(address(adapter), 1e18);
        uint256 out = _reference(1e18, 1e24, 1e24);
        vm.expectRevert(abi.encodeWithSelector(UniswapV2Adapter.InsufficientOutput.selector, out, out + 1));
        adapter.swap(address(a), address(b), 1e18, out + 1, address(this), abi.encode(pair));

        MockV2Factory other = new MockV2Factory();
        a.mint(address(other), 1e24);
        b.mint(address(other), 1e24);
        address foreign = other.createSeeded(address(a), address(b), 1e24, 1e24);
        vm.expectRevert(abi.encodeWithSelector(UniswapV2Adapter.PoolNotFromFactory.selector, foreign));
        adapter.swap(address(a), address(b), 1e18, 0, address(this), abi.encode(foreign));
    }

    function test_constructorRejectsBadConfig() public {
        vm.expectRevert(UniswapV2Adapter.InvalidFee.selector);
        new UniswapV2Adapter(address(0), bytes32(0), 30);
        vm.expectRevert(UniswapV2Adapter.InvalidFee.selector);
        new UniswapV2Adapter(address(1), bytes32(0), 10_000);
    }
}
