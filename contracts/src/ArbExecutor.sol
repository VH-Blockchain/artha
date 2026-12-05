// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IArbExecutor} from "./interfaces/IArbExecutor.sol";
import {IFlashLoanReceiver} from "./interfaces/IFlashLoanReceiver.sol";
import {IDexAdapter} from "./adapters/IDexAdapter.sol";
import {IFlashLoanProvider} from "./flashloan/IFlashLoanProvider.sol";

/// @title ArbExecutor (P4.4)
/// @notice One per user, deployed as a clone by ExecutorFactory. The user is the owner (ADR-010). It runs an atomic
///         multi-hop route through allowlisted adapters and reverts unless the start token comes back with at least
///         `minProfit` on top of the principal (and the flash-loan fee).
/// @dev Security model:
///      - no generic call, no delegatecall (ADR-008): only allowlisted adapters and flash modules are ever called;
///      - each hop sends the adapter exactly `amountIn` and measures the executor's actual balance delta;
///      - an operator (the platform key) may trade only within on-chain limits the owner set, and can never withdraw;
///      - flash callbacks are accepted only from the module this call started, for the exact data it sent.
contract ArbExecutor is IArbExecutor, IFlashLoanReceiver, Ownable2Step, Pausable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_HOPS = 4;

    /// @notice ExecutorFactory that created this clone (may pause it on behalf of the guardian).
    address public factory;
    bool private _initialized;

    mapping(uint8 adapterId => address adapter) public adapters;
    mapping(address token => bool allowed) public allowedTokens;
    mapping(FundingMode mode => address module) public flashModules;

    address public operator;
    uint64 public operatorExpiry;
    /// @notice Bumped on every setOperator/revokeOperator, so old limits and counters never carry over.
    uint256 public operatorGeneration;

    struct LimitState {
        uint128 maxTradeSize;
        uint128 dailyCap;
        uint128 spent;
        uint64 day;
    }

    mapping(uint256 generation => mapping(address token => LimitState)) internal _limits;

    // Flash-loan context of the executeArb in progress.
    address private transient _flashModule;
    bytes32 private transient _flashHash;
    uint256 private transient _flashOut;
    uint256 private transient _flashFee;
    bool private transient _flashDone;
    bytes32 private transient _flashRouteHash;

    /// @dev The implementation behind the clones is locked: only clones are initialized.
    constructor() Ownable(msg.sender) {
        _initialized = true;
    }

    /// @notice Called once by the factory right after cloning.
    function initialize(address owner_, InitConfig calldata cfg) external {
        if (_initialized) revert AlreadyInitialized();
        if (owner_ == address(0) || cfg.adapterIds.length != cfg.adapters.length) revert InvalidConfig();
        _initialized = true;
        factory = msg.sender;
        _transferOwnership(owner_);
        for (uint256 i; i < cfg.adapterIds.length; ++i) {
            adapters[cfg.adapterIds[i]] = cfg.adapters[i];
            emit AdapterSet(cfg.adapterIds[i], cfg.adapters[i]);
        }
        for (uint256 i; i < cfg.tokens.length; ++i) {
            allowedTokens[cfg.tokens[i]] = true;
            emit TokenAllowed(cfg.tokens[i], true);
        }
        _setFlashModule(FundingMode.FLASH_BALANCER, cfg.balancerModule);
        _setFlashModule(FundingMode.FLASH_AAVE, cfg.aaveModule);
    }

    // ───────────────────────────── execution ─────────────────────────────

    /// @inheritdoc IArbExecutor
    function executeArb(Route calldata route, uint256 amountIn, uint256 minProfit, uint256 deadline, FundingMode mode)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 amountOut, uint256 profit)
    {
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (amountIn == 0) revert InvalidRoute();
        _validate(route);
        _authorize(route.startToken, amountIn, mode);

        IERC20 start = IERC20(route.startToken);
        uint256 balanceBefore = start.balanceOf(address(this));
        uint256 fee = 0;
        if (mode == FundingMode.FLASH_BALANCER || mode == FundingMode.FLASH_AAVE) {
            (amountOut, fee) = _flash(route, amountIn, mode);
        } else {
            if (mode == FundingMode.USER) {
                start.safeTransferFrom(msg.sender, address(this), amountIn);
                if (start.balanceOf(address(this)) - balanceBefore != amountIn) {
                    revert UnsupportedToken(route.startToken);
                }
            } else if (balanceBefore < amountIn) {
                revert InsufficientBalance(balanceBefore, amountIn);
            }
            amountOut = _runHops(route, amountIn);
        }

        uint256 cost = amountIn + fee;
        if (amountOut < cost + minProfit) {
            revert InsufficientProfit(amountOut > cost ? amountOut - cost : 0, minProfit);
        }
        profit = amountOut - cost;

        // USER mode returns principal + profit to the funder; otherwise profit stays here for the owner.
        uint256 expected = balanceBefore + profit;
        if (mode == FundingMode.USER) {
            start.safeTransfer(msg.sender, amountOut);
            expected = balanceBefore;
        }
        uint256 balanceAfter = start.balanceOf(address(this));
        // slither-disable-next-line reentrancy-balance -- intended: compares against the pre-trade balance (ADR-008)
        if (balanceAfter < expected) revert BalanceInvariant(balanceAfter, expected);

        emit ArbExecuted(_takeRouteHash(route), route.startToken, amountIn, amountOut, profit, msg.sender);
    }

    /// @dev The flash path already ABI-encoded the route for the lender callback and kept its hash; otherwise
    ///      hash it here. Gas only: the value is the same keccak256(abi.encode(route)) either way.
    function _takeRouteHash(Route calldata route) internal returns (bytes32 h) {
        h = _flashRouteHash;
        if (h == bytes32(0)) return keccak256(abi.encode(route));
        _flashRouteHash = bytes32(0);
    }

    /// @inheritdoc IFlashLoanReceiver
    function onFlashLoan(address token, uint256 amount, uint256 fee, bytes calldata data) external {
        if (msg.sender != _flashModule || msg.sender == address(0)) revert UnauthorizedCallback();
        if (keccak256(abi.encode(token, amount, data)) != _flashHash) revert UnauthorizedCallback();
        _flashHash = bytes32(0); // single use

        Route memory route = abi.decode(data, (Route));
        _flashOut = _runHopsMemory(route, amount);
        _flashFee = fee;
        _flashDone = true;
        IERC20(token).safeTransfer(msg.sender, amount + fee);
    }

    function _flash(Route calldata route, uint256 amountIn, FundingMode mode)
        internal
        returns (uint256 amountOut, uint256 fee)
    {
        address module = flashModules[mode];
        if (module == address(0)) revert FlashModuleNotSet(mode);
        bytes memory data = abi.encode(route);
        _flashRouteHash = keccak256(data);
        _flashModule = module;
        _flashHash = keccak256(abi.encode(route.startToken, amountIn, data));
        IFlashLoanProvider(module).flashLoan(route.startToken, amountIn, data);
        if (!_flashDone) revert UnauthorizedCallback(); // the module never called back
        (amountOut, fee) = (_flashOut, _flashFee);
        _flashModule = address(0);
        _flashDone = false;
    }

    /// @dev Wallet/executor-funded path: reads the hops straight from calldata (no copy of the route to memory).
    function _runHops(Route calldata route, uint256 amountIn) internal returns (uint256 amount) {
        amount = amountIn;
        uint256 n = route.hops.length;
        for (uint256 i; i < n; ++i) {
            Hop calldata h = route.hops[i];
            address adapter = adapters[h.adapterId];
            IERC20 out = IERC20(h.tokenOut);
            uint256 outBefore = out.balanceOf(address(this));
            IERC20(h.tokenIn).safeTransfer(adapter, amount);
            // The adapter's returned amount is deliberately ignored: only the measured balance delta counts.
            // slither-disable-next-line unused-return,reentrancy-balance
            IDexAdapter(adapter).swap(h.tokenIn, h.tokenOut, amount, h.minAmountOut, address(this), h.data);
            uint256 got = out.balanceOf(address(this)) - outBefore;
            // slither-disable-next-line reentrancy-balance -- delta measured around the swap by design (ADR-008)
            if (got < h.minAmountOut) revert HopOutputTooLow(i, got, h.minAmountOut);
            amount = got;
        }
    }

    /// @dev Flash path (the route arrives ABI-encoded through the lender): exact transfer to the adapter, swap
    ///      back to this contract, and the actual output measured per hop. Same checks as _runHops.
    function _runHopsMemory(Route memory route, uint256 amountIn) internal returns (uint256 amount) {
        amount = amountIn;
        uint256 n = route.hops.length;
        for (uint256 i; i < n; ++i) {
            Hop memory h = route.hops[i];
            address adapter = adapters[h.adapterId];
            IERC20 out = IERC20(h.tokenOut);
            uint256 outBefore = out.balanceOf(address(this));
            IERC20(h.tokenIn).safeTransfer(adapter, amount);
            // The adapter's returned amount is deliberately ignored: only the measured balance delta counts.
            // slither-disable-next-line unused-return,reentrancy-balance
            IDexAdapter(adapter).swap(h.tokenIn, h.tokenOut, amount, h.minAmountOut, address(this), h.data);
            uint256 got = out.balanceOf(address(this)) - outBefore;
            // slither-disable-next-line reentrancy-balance -- delta measured around the swap by design (ADR-008)
            if (got < h.minAmountOut) revert HopOutputTooLow(i, got, h.minAmountOut);
            amount = got;
        }
    }

    /// @dev Adapters and tokens allowlisted, 1..MAX_HOPS hops, continuous, and back to the start token.
    function _validate(Route calldata route) internal view {
        uint256 n = route.hops.length;
        if (n == 0 || n > MAX_HOPS) revert InvalidRoute();
        address expectedIn = route.startToken;
        // Each hop's tokenIn must equal the previous tokenOut (checked below), so allowlisting the start token
        // once and every tokenOut covers every token of the route (one storage read per hop, not two).
        if (!allowedTokens[expectedIn]) revert TokenNotAllowed(expectedIn);
        for (uint256 i; i < n; ++i) {
            Hop calldata h = route.hops[i];
            if (adapters[h.adapterId] == address(0)) revert AdapterNotAllowed(h.adapterId);
            if (h.tokenIn != expectedIn || h.tokenIn == h.tokenOut) revert InvalidRoute();
            if (!allowedTokens[h.tokenOut]) revert TokenNotAllowed(h.tokenOut);
            expectedIn = h.tokenOut;
        }
        if (expectedIn != route.startToken) revert InvalidRoute();
    }

    /// @dev Owner: anything. Operator: not expired, never USER funding, per start-token size and daily volume caps.
    function _authorize(address token, uint256 amountIn, FundingMode mode) internal {
        if (msg.sender == owner()) return;
        if (msg.sender != operator || block.timestamp > operatorExpiry || mode == FundingMode.USER) {
            revert NotAuthorized();
        }
        LimitState storage lim = _limits[operatorGeneration][token];
        if (amountIn > lim.maxTradeSize) revert LimitExceeded();
        uint64 day = uint64(block.timestamp / 1 days);
        if (lim.day != day) {
            lim.day = day;
            lim.spent = 0;
        }
        uint256 spent = uint256(lim.spent) + amountIn;
        if (spent > lim.dailyCap) revert LimitExceeded();
        // forge-lint: disable-next-line(unsafe-typecast)
        lim.spent = uint128(spent); // spent ≤ dailyCap ≤ type(uint128).max
    }

    // ───────────────────────────── operator (ADR-010) ─────────────────────────────

    function setOperator(address operator_, Limits calldata limits) external onlyOwner {
        if (operator_ == address(0)) revert InvalidConfig();
        uint256 gen = ++operatorGeneration;
        operator = operator_;
        operatorExpiry = limits.expiry;
        for (uint256 i; i < limits.tokens.length; ++i) {
            TokenLimit calldata t = limits.tokens[i];
            _limits[gen][t.token] = LimitState(t.maxTradeSize, t.dailyCap, 0, 0);
        }
        emit OperatorSet(operator_, limits.expiry, gen);
    }

    function revokeOperator() external onlyOwner {
        address old = operator;
        uint256 gen = ++operatorGeneration;
        operator = address(0);
        operatorExpiry = 0;
        emit OperatorRevoked(old, gen);
    }

    /// @notice Current operator limits for a start token (spent resets each UTC day).
    function operatorLimit(address token)
        external
        view
        returns (uint128 maxTradeSize, uint128 dailyCap, uint128 spentToday)
    {
        LimitState memory lim = _limits[operatorGeneration][token];
        // slither-disable-next-line incorrect-equality -- UTC-day bucket comparison, exact by design
        spentToday = lim.day == uint64(block.timestamp / 1 days) ? lim.spent : 0;
        return (lim.maxTradeSize, lim.dailyCap, spentToday);
    }

    // ───────────────────────────── owner configuration ─────────────────────────────

    function setAdapter(uint8 adapterId, address adapter) external onlyOwner {
        adapters[adapterId] = adapter;
        emit AdapterSet(adapterId, adapter);
    }

    function setAllowedToken(address token, bool allowed) external onlyOwner {
        allowedTokens[token] = allowed;
        emit TokenAllowed(token, allowed);
    }

    function setFlashModule(FundingMode mode, address module) external onlyOwner {
        _setFlashModule(mode, module);
    }

    function _setFlashModule(FundingMode mode, address module) internal {
        if (mode != FundingMode.FLASH_BALANCER && mode != FundingMode.FLASH_AAVE) revert InvalidConfig();
        flashModules[mode] = module;
        emit FlashModuleSet(mode, module);
    }

    // ───────────────────────────── funds (owner only) ─────────────────────────────

    function deposit(address token, uint256 amount) external onlyOwner nonReentrant {
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(token, amount);
    }

    function withdraw(address token, uint256 amount, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidConfig();
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, amount, to);
    }

    /// @notice Recover any ERC-20 (e.g. sent by mistake). Same rights as withdraw; separate event for audits.
    function rescueERC20(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidConfig();
        IERC20(token).safeTransfer(to, amount);
        emit Rescued(token, amount, to);
    }

    /// @notice Recover native currency force-sent to this contract (it has no receive function).
    function rescueNative(address payable to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidConfig();
        // slither-disable-next-line low-level-calls -- owner-only native transfer to an owner-chosen address
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert InvalidConfig();
        emit Rescued(address(0), amount, to);
    }

    // ───────────────────────────── pause ─────────────────────────────

    /// @notice Owner, or the factory on behalf of the guardian multisig (no withdrawal rights).
    function pause() external {
        if (msg.sender != owner() && msg.sender != factory) revert NotAuthorized();
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @dev An ownerless executor would lock the user's funds forever.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }
}
