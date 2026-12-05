// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IFlashLoanProvider} from "./IFlashLoanProvider.sol";
import {IFlashLoanReceiver} from "../interfaces/IFlashLoanReceiver.sol";
import {IAavePool, IAaveFlashLoanSimpleReceiver} from "../interfaces/external/IAavePool.sol";

/// @title AaveV3FlashLoan (P4.5)
/// @notice Shared, stateless flash-loan module over Aave V3 `flashLoanSimple`.
/// @dev `executeOperation` requires msg.sender == pool, initiator == this module, a loan in progress, and the exact
///      (asset, amount, params) requested. It approves exactly amount + premium for the pool to pull.
contract AaveV3FlashLoan is IFlashLoanProvider, IAaveFlashLoanSimpleReceiver {
    using SafeERC20 for IERC20;

    error UnauthorizedCallback();
    error RepaymentShort(uint256 balance, uint256 owed);
    error InvalidConfig();

    IAavePool public immutable POOL;

    address private transient _initiator;
    bytes32 private transient _expected;

    constructor(IAavePool pool) {
        if (address(pool) == address(0)) revert InvalidConfig();
        POOL = pool;
    }

    /// @inheritdoc IFlashLoanProvider
    function flashFee(address, uint256 amount) public view returns (uint256) {
        // PercentageMath.percentMul (half up), premium in bps.
        return (amount * POOL.FLASHLOAN_PREMIUM_TOTAL() + 5000) / 10_000;
    }

    /// @inheritdoc IFlashLoanProvider
    /// @dev Upper bound: tokens held by the pool's aToken are not resolved here (the lender reverts if short).
    function maxFlashLoan(address) external pure returns (uint256) {
        return type(uint256).max;
    }

    /// @inheritdoc IFlashLoanProvider
    function flashLoan(address token, uint256 amount, bytes calldata data) external {
        _initiator = msg.sender;
        _expected = keccak256(abi.encode(token, amount, data));
        POOL.flashLoanSimple(address(this), token, amount, data, 0);
        _initiator = address(0);
        _expected = bytes32(0);
    }

    /// @inheritdoc IAaveFlashLoanSimpleReceiver
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params)
        external
        returns (bool)
    {
        address executor = _initiator;
        if (msg.sender != address(POOL) || initiator != address(this) || executor == address(0)) {
            revert UnauthorizedCallback();
        }
        if (keccak256(abi.encode(asset, amount, params)) != _expected) revert UnauthorizedCallback();
        _expected = bytes32(0); // single use

        IERC20 token = IERC20(asset);
        uint256 owed = amount + premium;
        token.safeTransfer(executor, amount);
        IFlashLoanReceiver(executor).onFlashLoan(asset, amount, premium, params);
        uint256 bal = token.balanceOf(address(this));
        if (bal < owed) revert RepaymentShort(bal, owed);
        token.forceApprove(address(POOL), owed);
        return true;
    }
}
