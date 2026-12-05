// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

/// @title IFlashLoanReceiver
/// @notice Called by a flash-loan module on the executor that initiated the loan. The receiver must
///         transfer `amount + fee` of `token` back to the module before returning.
interface IFlashLoanReceiver {
    function onFlashLoan(address token, uint256 amount, uint256 fee, bytes calldata data) external;
}
