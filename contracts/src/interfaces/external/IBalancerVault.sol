// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

/// @dev Balancer V2 Vault (flash loans) and its ProtocolFeesCollector.
interface IBalancerVault {
    function flashLoan(
        address recipient,
        address[] calldata tokens,
        uint256[] calldata amounts,
        bytes calldata userData
    ) external;
    function getProtocolFeesCollector() external view returns (address);
}

interface IBalancerProtocolFeesCollector {
    function getFlashLoanFeePercentage() external view returns (uint256);
}

interface IBalancerFlashLoanRecipient {
    function receiveFlashLoan(
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256[] calldata feeAmounts,
        bytes calldata userData
    ) external;
}
