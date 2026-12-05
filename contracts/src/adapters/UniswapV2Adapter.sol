// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDexAdapter} from "./IDexAdapter.sol";
import {IUniswapV2Pair} from "../interfaces/external/IUniswapV2Pair.sol";

/// @title UniswapV2Adapter (P4.2)
/// @notice Swaps directly against a Uniswap V2-style pair (no router). One deployment per DEX
///         (factory, init-code hash, fee): Uniswap V2, SushiSwap V2, …
/// @dev Stateless. The pair must be the CREATE2 address of (factory, token0, token1): look-alike pools revert.
///      The input actually received by the pair is measured, so the output is right even for odd tokens.
contract UniswapV2Adapter is IDexAdapter {
    using SafeERC20 for IERC20;

    error PoolNotFromFactory(address pool);
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
    error InvalidFee();

    address public immutable FACTORY;
    bytes32 public immutable INIT_CODE_HASH;
    /// @notice Constant-product fee in bps (Uniswap/Sushi: 30).
    uint256 public immutable FEE_BPS;

    constructor(address factory, bytes32 initCodeHash, uint256 feeBps) {
        if (factory == address(0) || feeBps >= 10_000) revert InvalidFee();
        FACTORY = factory;
        INIT_CODE_HASH = initCodeHash;
        FEE_BPS = feeBps;
    }

    /// @notice CREATE2 address of the pair for two tokens (any order).
    function pairFor(address tokenA, address tokenB) public view returns (address) {
        (address t0, address t1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        return address(
            uint160(
                uint256(
                    keccak256(abi.encodePacked(hex"ff", FACTORY, keccak256(abi.encodePacked(t0, t1)), INIT_CODE_HASH))
                )
            )
        );
    }

    /// @notice Same formula as UniswapV2Library.getAmountOut with fee = FEE_BPS (30 bps ≡ 997/1000).
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) public view returns (uint256) {
        uint256 inWithFee = amountIn * (10_000 - FEE_BPS);
        return (inWithFee * reserveOut) / (reserveIn * 10_000 + inWithFee);
    }

    /// @inheritdoc IDexAdapter
    /// @param data abi.encode(address pair)
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata data
    ) external returns (uint256 amountOut) {
        address pair = abi.decode(data, (address));
        if (pair != pairFor(tokenIn, tokenOut)) revert PoolNotFromFactory(pair);
        IERC20(tokenIn).safeTransfer(pair, amountIn);
        amountOut = _swapOnPair(pair, tokenIn, tokenIn < tokenOut, recipient);
        if (amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);
    }

    /// @dev Output for what the pair actually received (balance − reserve), then pair.swap to `recipient`.
    function _swapOnPair(address pair, address tokenIn, bool zeroForOne, address recipient)
        internal
        returns (uint256 amountOut)
    {
        // slither-disable-next-line unused-return -- blockTimestampLast is not needed
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        (uint256 reserveIn, uint256 reserveOut) = zeroForOne ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
        amountOut = getAmountOut(IERC20(tokenIn).balanceOf(pair) - reserveIn, reserveIn, reserveOut);
        (uint256 out0, uint256 out1) = zeroForOne ? (uint256(0), amountOut) : (amountOut, uint256(0));
        IUniswapV2Pair(pair).swap(out0, out1, recipient, "");
    }
}
