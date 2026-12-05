// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

/// @title IDexAdapter
/// @notice Stateless swap adapter called by ArbExecutor (ADR-008). The executor transfers
///         exactly `amountIn` of `tokenIn` to the adapter before calling `swap`.
/// @dev Implementations MUST:
///      - only trade against pools created by their immutable canonical factory;
///      - revert if the output is below `minAmountOut`;
///      - send the output to `recipient` and hold no balances between calls;
///      - authenticate any DEX callback (e.g. uniswapV3SwapCallback) before paying.
interface IDexAdapter {
    /// @param tokenIn Token sent to the adapter by the executor.
    /// @param tokenOut Token to receive.
    /// @param amountIn Exact input amount, already transferred to the adapter.
    /// @param minAmountOut Per-hop slippage floor; the call reverts below it.
    /// @param recipient Receiver of `tokenOut` (the executor).
    /// @param data Adapter-specific encoding (pool address, fee tier, …).
    /// @return amountOut Amount of `tokenOut` sent to `recipient`.
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata data
    ) external returns (uint256 amountOut);
}
