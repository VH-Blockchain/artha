// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IBalancerFlashLoanRecipient} from "../../src/interfaces/external/IBalancerVault.sol";
import {IAaveFlashLoanSimpleReceiver} from "../../src/interfaces/external/IAavePool.sol";

/// @notice Balancer V2 Vault flash-loan semantics: lend, call back, require balance ≥ before + fee. Also its own
///         ProtocolFeesCollector.
contract MockBalancerVault {
    uint256 public feePercentage; // 1e18 = 100%

    function setFee(uint256 pct) external {
        feePercentage = pct;
    }

    function getProtocolFeesCollector() external view returns (address) {
        return address(this);
    }

    function getFlashLoanFeePercentage() external view returns (uint256) {
        return feePercentage;
    }

    function flashLoan(address recipient, address[] calldata tokens, uint256[] calldata amounts, bytes calldata data)
        external
    {
        uint256[] memory fees = new uint256[](tokens.length);
        uint256[] memory before = new uint256[](tokens.length);
        for (uint256 i; i < tokens.length; ++i) {
            fees[i] = (amounts[i] * feePercentage + 1e18 - 1) / 1e18;
            before[i] = IERC20(tokens[i]).balanceOf(address(this));
            IERC20(tokens[i]).transfer(recipient, amounts[i]);
        }
        IBalancerFlashLoanRecipient(recipient).receiveFlashLoan(tokens, amounts, fees, data);
        for (uint256 i; i < tokens.length; ++i) {
            require(IERC20(tokens[i]).balanceOf(address(this)) >= before[i] + fees[i], "BAL#602");
        }
    }
}

/// @notice Aave V3 flashLoanSimple semantics: lend, executeOperation must return true, then pull amount + premium.
contract MockAavePool {
    uint128 public premiumBps = 5;

    function setPremium(uint128 bps) external {
        premiumBps = bps;
    }

    // forge-lint: disable-next-line(mixed-case-function)
    function FLASHLOAN_PREMIUM_TOTAL() external view returns (uint128) {
        return premiumBps;
    }

    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16) external {
        uint256 premium = (amount * premiumBps + 5000) / 10_000;
        IERC20(asset).transfer(receiver, amount);
        require(
            IAaveFlashLoanSimpleReceiver(receiver).executeOperation(asset, amount, premium, msg.sender, params),
            "INVALID_FLASH_LOAN_EXECUTOR_RETURN"
        );
        IERC20(asset).transferFrom(receiver, address(this), amount + premium);
    }
}
