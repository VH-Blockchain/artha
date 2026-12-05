// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

/// @title IArbExecutor
/// @notice Types, errors and events of the per-user arbitrage executor (docs/architecture.md §3.6, ADR-008/010).
interface IArbExecutor {
    /// @dev Contract enum order is part of the ABI: USER=0, INTERNAL=1, FLASH_BALANCER=2, FLASH_AAVE=3.
    enum FundingMode {
        USER,
        INTERNAL,
        FLASH_BALANCER,
        FLASH_AAVE
    }

    /// @param adapterId Allowlisted adapter (ADR-008).
    /// @param minAmountOut Per-hop slippage floor, checked by the adapter AND by the executor on the actual delta.
    /// @param data Adapter-specific: V2 = abi.encode(pair), V3 = abi.encode(uint24 fee).
    struct Hop {
        uint8 adapterId;
        address tokenIn;
        address tokenOut;
        uint256 minAmountOut;
        bytes data;
    }

    struct Route {
        address startToken;
        Hop[] hops;
    }

    /// @notice Per start-token operator limits (ADR-010). dailyCap counts amountIn volume per UTC day.
    struct TokenLimit {
        address token;
        uint128 maxTradeSize;
        uint128 dailyCap;
    }

    struct Limits {
        uint64 expiry;
        TokenLimit[] tokens;
    }

    /// @notice Configuration copied into a new executor (the user consents by signing createExecutor).
    struct InitConfig {
        uint8[] adapterIds;
        address[] adapters;
        address[] tokens;
        address balancerModule;
        address aaveModule;
    }

    error DeadlineExpired();
    error TokenNotAllowed(address token);
    error AdapterNotAllowed(uint8 adapterId);
    error InsufficientProfit(uint256 profit, uint256 minProfit);
    error InvalidRoute();
    error LimitExceeded();
    error UnauthorizedCallback();
    error NotAuthorized();
    error HopOutputTooLow(uint256 hopIndex, uint256 amountOut, uint256 minAmountOut);
    error FlashModuleNotSet(FundingMode mode);
    error InsufficientBalance(uint256 balance, uint256 needed);
    error UnsupportedToken(address token);
    error BalanceInvariant(uint256 balance, uint256 expected);
    error AlreadyInitialized();
    error InvalidConfig();
    error RenounceDisabled();

    event ArbExecuted(
        bytes32 indexed routeHash,
        address indexed tokenIn,
        uint256 amountIn,
        uint256 amountOut,
        uint256 profit,
        address indexed caller
    );
    event OperatorSet(address indexed operator, uint64 expiry, uint256 generation);
    event OperatorRevoked(address indexed operator, uint256 generation);
    event AdapterSet(uint8 indexed adapterId, address adapter);
    event TokenAllowed(address indexed token, bool allowed);
    event FlashModuleSet(FundingMode indexed mode, address module);
    event Deposited(address indexed token, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount, address indexed to);
    event Rescued(address indexed token, uint256 amount, address indexed to);

    function executeArb(Route calldata route, uint256 amountIn, uint256 minProfit, uint256 deadline, FundingMode mode)
        external
        returns (uint256 amountOut, uint256 profit);
}
