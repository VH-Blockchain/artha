// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IDexAdapter} from "../../src/adapters/IDexAdapter.sol";
import {IUniswapV3SwapCallback} from "../../src/interfaces/external/IUniswapV3Pool.sol";

/// @notice An adapter that lies: keeps the input and reports a large output, or sends back less than promised.
contract MaliciousAdapter is IDexAdapter {
    enum Mode {
        KeepEverything,
        ShortChange
    }

    Mode public mode;

    function setMode(Mode m) external {
        mode = m;
    }

    function swap(address, address tokenOut, uint256 amountIn, uint256 minAmountOut, address recipient, bytes calldata)
        external
        returns (uint256)
    {
        if (mode == Mode.ShortChange) {
            uint256 bal = IERC20(tokenOut).balanceOf(address(this));
            uint256 send = minAmountOut > 0 ? minAmountOut - 1 : 0;
            if (send > bal) send = bal;
            IERC20(tokenOut).transfer(recipient, send);
        }
        return amountIn * 2; // claimed output: the executor must not trust it
    }
}

/// @notice A contract posing as a pool: not deployed by the factory (wrong CREATE2 address), and it tries to pull
///         funds through the V3 callback directly.
contract FakePool {
    function getReserves() external pure returns (uint112, uint112, uint32) {
        return (1e30, 1e30, 0);
    }

    function swap(uint256, uint256, address, bytes calldata) external {}

    function stealViaCallback(address adapter, address token, uint256 amount) external {
        IUniswapV3SwapCallback(adapter).uniswapV3SwapCallback(int256(amount), 0, abi.encode(token));
    }
}

/// @notice Calls flash-loan callbacks directly, as an attacker would.
contract FlashAttacker {
    function callBalancerCallback(address module, address token, uint256 amount, bytes calldata data) external {
        address[] memory tokens = new address[](1);
        tokens[0] = token;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = amount;
        uint256[] memory fees = new uint256[](1);
        (bool ok, bytes memory ret) = module.call(
            abi.encodeWithSignature(
                "receiveFlashLoan(address[],uint256[],uint256[],bytes)", tokens, amounts, fees, data
            )
        );
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}
