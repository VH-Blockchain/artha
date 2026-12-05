// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IFlashLoanProvider} from "./IFlashLoanProvider.sol";
import {IFlashLoanReceiver} from "../interfaces/IFlashLoanReceiver.sol";
import {
    IBalancerVault,
    IBalancerFlashLoanRecipient,
    IBalancerProtocolFeesCollector
} from "../interfaces/external/IBalancerVault.sol";

/// @title BalancerFlashLoan (P4.5)
/// @notice Shared, stateless flash-loan module over the Balancer V2 Vault. Any executor may call `flashLoan`.
///         The loan is forwarded to that executor (the initiator), and the module repays the Vault.
/// @dev `receiveFlashLoan` accepts only the Vault, only while a loan started by this module is in progress, and
///      only for the exact (token, amount, data) it requested (hash in transient storage, REQ-FL-05).
contract BalancerFlashLoan is IFlashLoanProvider, IBalancerFlashLoanRecipient {
    using SafeERC20 for IERC20;

    error UnauthorizedCallback();
    error RepaymentShort(uint256 balance, uint256 owed);
    error InvalidConfig();

    IBalancerVault public immutable VAULT;

    address private transient _initiator;
    bytes32 private transient _expected;

    constructor(IBalancerVault vault) {
        if (address(vault) == address(0)) revert InvalidConfig();
        VAULT = vault;
    }

    /// @inheritdoc IFlashLoanProvider
    function flashFee(address, uint256 amount) public view returns (uint256) {
        uint256 pct = IBalancerProtocolFeesCollector(VAULT.getProtocolFeesCollector()).getFlashLoanFeePercentage();
        // FixedPoint.mulUp as the Vault computes it.
        return Math.mulDiv(amount, pct, 1e18, Math.Rounding.Ceil);
    }

    /// @inheritdoc IFlashLoanProvider
    function maxFlashLoan(address token) external view returns (uint256) {
        return IERC20(token).balanceOf(address(VAULT));
    }

    /// @inheritdoc IFlashLoanProvider
    function flashLoan(address token, uint256 amount, bytes calldata data) external {
        _initiator = msg.sender;
        _expected = keccak256(abi.encode(token, amount, data));
        address[] memory tokens = new address[](1);
        tokens[0] = token;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = amount;
        VAULT.flashLoan(address(this), tokens, amounts, data);
        _initiator = address(0);
        _expected = bytes32(0);
    }

    /// @inheritdoc IBalancerFlashLoanRecipient
    function receiveFlashLoan(
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256[] calldata feeAmounts,
        bytes calldata userData
    ) external {
        address initiator = _initiator;
        if (msg.sender != address(VAULT) || initiator == address(0) || tokens.length != 1) {
            revert UnauthorizedCallback();
        }
        if (keccak256(abi.encode(tokens[0], amounts[0], userData)) != _expected) revert UnauthorizedCallback();
        _expected = bytes32(0); // single use

        IERC20 token = IERC20(tokens[0]);
        uint256 owed = amounts[0] + feeAmounts[0];
        token.safeTransfer(initiator, amounts[0]);
        IFlashLoanReceiver(initiator).onFlashLoan(tokens[0], amounts[0], feeAmounts[0], userData);
        uint256 bal = token.balanceOf(address(this));
        if (bal < owed) revert RepaymentShort(bal, owed);
        token.safeTransfer(address(VAULT), owed);
    }
}
