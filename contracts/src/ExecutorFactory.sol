// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ArbExecutor} from "./ArbExecutor.sol";
import {IArbExecutor} from "./interfaces/IArbExecutor.sol";

/// @title ExecutorFactory (P4.6)
/// @notice Deploys one ArbExecutor per user as an EIP-1167 clone (cheap onboarding, ADR-010). The caller becomes the
///         owner. The current default configuration (adapters, tokens, flash modules) is copied into the new executor,
///         so later changes to the defaults never affect existing executors: only their owner can change them.
contract ExecutorFactory is Ownable2Step {
    error NotGuardian();
    error UnknownExecutor(address executor);
    error InvalidConfig();

    event ExecutorCreated(address indexed owner, address executor);
    event GuardianSet(address indexed guardian);
    event DefaultsSet(uint256 adapters, uint256 tokens, address indexed balancerModule, address indexed aaveModule);

    address public immutable IMPLEMENTATION;
    /// @notice Multisig that can pause any executor of this factory (and nothing else).
    address public guardian;

    IArbExecutor.InitConfig internal _defaults;

    mapping(address executor => bool) public isExecutor;
    mapping(address owner => address[]) internal _executorsOf;

    constructor(address admin, address implementation, address guardian_) Ownable(admin) {
        if (implementation.code.length == 0) revert InvalidConfig();
        IMPLEMENTATION = implementation;
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function createExecutor() external returns (address executor) {
        executor = Clones.clone(IMPLEMENTATION);
        isExecutor[executor] = true;
        _executorsOf[msg.sender].push(executor);
        ArbExecutor(executor).initialize(msg.sender, _defaults);
        emit ExecutorCreated(msg.sender, executor);
    }

    function executorsOf(address owner_) external view returns (address[] memory) {
        return _executorsOf[owner_];
    }

    function defaults() external view returns (IArbExecutor.InitConfig memory) {
        return _defaults;
    }

    /// @notice Guardian emergency stop (docs/architecture.md D11). Pausing only: no funds can move through here.
    function guardianPause(address executor) external {
        if (msg.sender != guardian) revert NotGuardian();
        if (!isExecutor[executor]) revert UnknownExecutor(executor);
        ArbExecutor(executor).pause();
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function setDefaults(IArbExecutor.InitConfig calldata cfg) external onlyOwner {
        if (cfg.adapterIds.length != cfg.adapters.length) revert InvalidConfig();
        _defaults = cfg;
        emit DefaultsSet(cfg.adapters.length, cfg.tokens.length, cfg.balancerModule, cfg.aaveModule);
    }
}
