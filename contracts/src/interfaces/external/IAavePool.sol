// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

/// @dev Aave V3 Pool (flashLoanSimple) and its simple receiver callback.
interface IAavePool {
    function flashLoanSimple(
        address receiver,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;

    // forge-lint: disable-next-line(mixed-case-function)
    function FLASHLOAN_PREMIUM_TOTAL() external view returns (uint128);
}

interface IAaveFlashLoanSimpleReceiver {
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params)
        external
        returns (bool);
}
