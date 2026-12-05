// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

/// @title IFlashLoanProvider
/// @notice Wrapper around one lender (Balancer V2 Vault, Aave V3 Pool). Callable only by the executor.
/// @dev Implementations MUST verify in the lender callback that `msg.sender` is the lender AND that the
///      loan was initiated by this module in the current transaction (REQ-FL-05), and MUST make the
///      whole transaction revert if principal + fee cannot be repaid.
interface IFlashLoanProvider {
    /// @notice Fee the lender charges for borrowing `amount` of `token`, read from the lender contract.
    function flashFee(address token, uint256 amount) external view returns (uint256);

    /// @notice Maximum amount currently borrowable.
    function maxFlashLoan(address token) external view returns (uint256);

    /// @notice Borrow `amount` of `token`, run the route encoded in `data` via the executor, then repay.
    function flashLoan(address token, uint256 amount, bytes calldata data) external;
}
