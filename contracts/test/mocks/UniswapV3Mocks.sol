// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniswapV3SwapCallback} from "../../src/interfaces/external/IUniswapV3Pool.sol";

/// @notice Constant-price "V3" pool: out = in × (1 − fee) × price. Deployed by MockV3Factory with CREATE2 salt
///         keccak256(abi.encode(token0, token1, fee)) and argument-free creation code, like the real deployer,
///         so UniswapV3Adapter.poolFor() matches. It pays first, then requires the callback to pay the input.
///         `maxIn` simulates a partial fill (liquidity exhausted).
contract MockV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;
    /// @dev token1 per token0, 1e18 fixed point.
    uint256 public price = 1e18;
    uint256 public maxIn = type(uint256).max;

    constructor() {
        (token0, token1, fee) = MockV3Factory(msg.sender).parameters();
    }

    function set(uint256 price_, uint256 maxIn_) external {
        price = price_;
        maxIn = maxIn_;
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1)
    {
        require(amountSpecified > 0, "exact input only");
        uint256 amountIn = uint256(amountSpecified) > maxIn ? maxIn : uint256(amountSpecified);
        uint256 afterFee = (amountIn * (1_000_000 - fee)) / 1_000_000;
        uint256 out = zeroForOne ? (afterFee * price) / 1e18 : (afterFee * 1e18) / price;
        (address tIn, address tOut) = zeroForOne ? (token0, token1) : (token1, token0);
        IERC20(tOut).transfer(recipient, out);
        uint256 before = IERC20(tIn).balanceOf(address(this));
        (amount0, amount1) = zeroForOne ? (int256(amountIn), -int256(out)) : (-int256(out), int256(amountIn));
        IUniswapV3SwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
        require(IERC20(tIn).balanceOf(address(this)) >= before + amountIn, "IIA");
    }
}

contract MockV3Factory {
    struct Parameters {
        address token0;
        address token1;
        uint24 fee;
    }

    Parameters public parameters;
    mapping(bytes32 => address) public pools;

    function initCodeHash() external pure returns (bytes32) {
        return keccak256(type(MockV3Pool).creationCode);
    }

    function createPool(address a, address b, uint24 fee) external returns (address pool) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        parameters = Parameters(t0, t1, fee);
        pool = address(new MockV3Pool{salt: keccak256(abi.encode(t0, t1, fee))}());
        delete parameters;
        pools[keccak256(abi.encode(t0, t1, fee))] = pool;
    }
}
