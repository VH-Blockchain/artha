// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IDexAdapter} from "./IDexAdapter.sol";
import {IUniswapV3Pool, IUniswapV3SwapCallback} from "../interfaces/external/IUniswapV3Pool.sol";

/// @title UniswapV3Adapter (P4.3)
/// @notice Exact-input single-pool swap on a Uniswap V3 pool.
/// @dev The pool is the CREATE2 address of (factory, token0, token1, fee). `uniswapV3SwapCallback` only pays the
///      pool this adapter is swapping on in the current call (transient slot), which must also be that computed
///      address. A direct call from anyone else reverts. Partial fills revert, so the adapter never keeps tokens.
contract UniswapV3Adapter is IDexAdapter, IUniswapV3SwapCallback {
    using SafeERC20 for IERC20;

    error PoolNotFromFactory(address pool);
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
    error PartialFill(uint256 paid, uint256 amountIn);
    error UnauthorizedCallback();
    error InvalidConfig();

    /// @dev TickMath.MIN_SQRT_RATIO + 1 / MAX_SQRT_RATIO - 1: no price limit, as QuoterV2 does.
    uint160 internal constant MIN_SQRT_RATIO_PLUS_ONE = 4_295_128_740;
    uint160 internal constant MAX_SQRT_RATIO_MINUS_ONE =
        1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    address public immutable FACTORY;
    bytes32 public immutable POOL_INIT_CODE_HASH;

    /// @dev Pool of the swap in progress; zero outside `swap`.
    address private transient _activePool;

    constructor(address factory, bytes32 poolInitCodeHash) {
        if (factory == address(0)) revert InvalidConfig();
        FACTORY = factory;
        POOL_INIT_CODE_HASH = poolInitCodeHash;
    }

    /// @notice PoolAddress.computeAddress(factory, PoolKey(token0, token1, fee)).
    function poolFor(address tokenA, address tokenB, uint24 fee) public view returns (address) {
        (address t0, address t1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        return address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(hex"ff", FACTORY, keccak256(abi.encode(t0, t1, fee)), POOL_INIT_CODE_HASH)
                    )
                )
            )
        );
    }

    /// @inheritdoc IDexAdapter
    /// @param data abi.encode(uint24 fee)
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata data
    ) external returns (uint256 amountOut) {
        address pool = poolFor(tokenIn, tokenOut, abi.decode(data, (uint24)));
        if (pool.code.length == 0) revert PoolNotFromFactory(pool);
        uint256 paid;
        (paid, amountOut) = _swapOnPool(pool, tokenIn, tokenIn < tokenOut, amountIn, recipient);
        if (paid != amountIn) revert PartialFill(paid, amountIn);
        if (amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);
    }

    /// @dev pool.swap with the callback window open only for `pool`. Returns (input paid, output received).
    function _swapOnPool(address pool, address tokenIn, bool zeroForOne, uint256 amountIn, address recipient)
        internal
        returns (uint256 paid, uint256 received)
    {
        _activePool = pool;
        (int256 a0, int256 a1) = IUniswapV3Pool(pool)
            .swap(
                recipient,
                zeroForOne,
                SafeCast.toInt256(amountIn),
                zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE,
                abi.encode(tokenIn)
            );
        _activePool = address(0);
        (int256 p, int256 r) = zeroForOne ? (a0, a1) : (a1, a0);
        paid = p > 0 ? uint256(p) : 0;
        received = r < 0 ? uint256(-r) : 0;
    }

    /// @inheritdoc IUniswapV3SwapCallback
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        if (msg.sender != _activePool || msg.sender == address(0)) revert UnauthorizedCallback();
        address tokenIn = abi.decode(data, (address));
        int256 owed = amount0Delta > 0 ? amount0Delta : amount1Delta;
        if (owed > 0) IERC20(tokenIn).safeTransfer(msg.sender, uint256(owed));
    }
}
