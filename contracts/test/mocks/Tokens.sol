// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Plain mintable token with configurable decimals.
contract MockERC20 is ERC20 {
    uint8 private immutable _decimals;

    constructor(string memory name, string memory symbol, uint8 decimals_) ERC20(name, symbol) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Burns `feeBps` of every transfer (fee-on-transfer).
contract FeeOnTransferToken is MockERC20 {
    uint256 public immutable FEE_BPS;

    constructor(uint256 feeBps) MockERC20("Fee", "FOT", 18) {
        FEE_BPS = feeBps;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = (value * FEE_BPS) / 10_000;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

/// @notice Balances are shares × index; every transfer shrinks the index by 1% (negative rebase).
contract RebasingToken is MockERC20 {
    uint256 public index = 1e18;

    constructor() MockERC20("Rebase", "RBS", 18) {}

    function balanceOf(address account) public view override returns (uint256) {
        return (super.balanceOf(account) * index) / 1e18;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, (value * 1e18) / index);
        if (from != address(0) && to != address(0)) index = (index * 99) / 100;
    }
}

/// @notice `transfer`/`transferFrom` return false instead of reverting.
contract ReturnsFalseToken is MockERC20 {
    bool public fail;

    constructor() MockERC20("False", "RFT", 18) {}

    function setFail(bool f) external {
        fail = f;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (fail) return false;
        return super.transfer(to, value);
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (fail) return false;
        return super.transferFrom(from, to, value);
    }
}

/// @notice On every transfer, calls `target` with `payload` once (re-entrancy probe) and records the result.
contract ReentrantToken is MockERC20 {
    address public target;
    bytes public payload;
    bool public reentered;
    bool public lastCallOk;
    bytes public lastRevert;

    constructor() MockERC20("Reenter", "RNT", 18) {}

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
        reentered = false;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (target != address(0) && !reentered && from != address(0) && to != address(0)) {
            reentered = true;
            (lastCallOk, lastRevert) = target.call(payload);
        }
    }
}
