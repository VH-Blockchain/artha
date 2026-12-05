// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Minimal Uniswap V2 pair in 0.8 with the same swap/K semantics (0.3% fee) and CREATE2 deployment, so the
///         adapter's pairFor() check works against MockV2Factory with INIT_CODE_HASH = keccak256(creationCode).
contract MockV2Pair {
    /// @notice Same events as UniswapV2Pair: off-chain indexers watch Sync for reserve changes.
    event Sync(uint112 reserve0, uint112 reserve1);
    event Swap(
        address indexed sender,
        uint256 amount0In,
        uint256 amount1In,
        uint256 amount0Out,
        uint256 amount1Out,
        address indexed to
    );

    address public immutable factory;
    address public token0;
    address public token1;
    uint112 private _reserve0;
    uint112 private _reserve1;

    constructor() {
        factory = msg.sender;
    }

    function initialize(address t0, address t1) external {
        require(msg.sender == factory, "FORBIDDEN");
        token0 = t0;
        token1 = t1;
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (_reserve0, _reserve1, 0);
    }

    function sync() public {
        _reserve0 = uint112(IERC20(token0).balanceOf(address(this)));
        _reserve1 = uint112(IERC20(token1).balanceOf(address(this)));
        emit Sync(_reserve0, _reserve1);
    }

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata) external {
        (uint256 b0, uint256 b1, uint256 in0, uint256 in1) = _settle(amount0Out, amount1Out, to);
        _reserve0 = uint112(b0);
        _reserve1 = uint112(b1);
        emit Sync(uint112(b0), uint112(b1));
        emit Swap(msg.sender, in0, in1, amount0Out, amount1Out, to);
    }

    /// @dev Pay out, then measure what came in and enforce K with the 0.3% fee (UniswapV2Pair semantics).
    function _settle(uint256 amount0Out, uint256 amount1Out, address to)
        internal
        returns (uint256 b0, uint256 b1, uint256 in0, uint256 in1)
    {
        require(amount0Out > 0 || amount1Out > 0, "INSUFFICIENT_OUTPUT_AMOUNT");
        (uint112 r0, uint112 r1) = (_reserve0, _reserve1);
        require(amount0Out < r0 && amount1Out < r1, "INSUFFICIENT_LIQUIDITY");
        if (amount0Out > 0) IERC20(token0).transfer(to, amount0Out);
        if (amount1Out > 0) IERC20(token1).transfer(to, amount1Out);
        b0 = IERC20(token0).balanceOf(address(this));
        b1 = IERC20(token1).balanceOf(address(this));
        in0 = b0 > r0 - amount0Out ? b0 - (r0 - amount0Out) : 0;
        in1 = b1 > r1 - amount1Out ? b1 - (r1 - amount1Out) : 0;
        require(in0 > 0 || in1 > 0, "INSUFFICIENT_INPUT_AMOUNT");
        require((b0 * 1000 - in0 * 3) * (b1 * 1000 - in1 * 3) >= uint256(r0) * r1 * 1_000_000, "K");
    }
}

contract MockV2Factory {
    event PairCreated(address indexed token0, address indexed token1, address pair, uint256);

    mapping(address => mapping(address => address)) public getPair;
    address[] public allPairs;

    function allPairsLength() external view returns (uint256) {
        return allPairs.length;
    }

    function initCodeHash() external pure returns (bytes32) {
        return keccak256(type(MockV2Pair).creationCode);
    }

    function createPair(address a, address b) public returns (address pair) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        pair = address(new MockV2Pair{salt: keccak256(abi.encodePacked(t0, t1))}());
        MockV2Pair(pair).initialize(t0, t1);
        getPair[t0][t1] = pair;
        getPair[t1][t0] = pair;
        allPairs.push(pair);
        emit PairCreated(t0, t1, pair, allPairs.length);
    }

    /// @notice Test helper: create a pair and seed it (tokens must already be on this contract).
    function createSeeded(address a, address b, uint256 amountA, uint256 amountB) external returns (address pair) {
        pair = createPair(a, b);
        IERC20(a).transfer(pair, amountA);
        IERC20(b).transfer(pair, amountB);
        MockV2Pair(pair).sync();
    }
}

/// @notice UniswapV2Router02 subset over MockV2Factory pairs (0.3% fee): getAmountsOut for quotes and
///         swapExactTokensForTokens for the E2E whale. Paths of any length; no deadlines beyond the check below.
contract MockV2Router {
    MockV2Factory public immutable factory;

    constructor(MockV2Factory f) {
        factory = f;
    }

    function _out(uint256 amountIn, uint256 rIn, uint256 rOut) internal pure returns (uint256) {
        uint256 inFee = amountIn * 997;
        return (inFee * rOut) / (rIn * 1000 + inFee);
    }

    function getAmountsOut(uint256 amountIn, address[] calldata path) public view returns (uint256[] memory amounts) {
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        for (uint256 i; i + 1 < path.length; ++i) {
            MockV2Pair pair = MockV2Pair(factory.getPair(path[i], path[i + 1]));
            (uint112 r0, uint112 r1,) = pair.getReserves();
            (uint256 rIn, uint256 rOut) =
                path[i] == pair.token0() ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
            amounts[i + 1] = _out(amounts[i], rIn, rOut);
        }
    }

    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts) {
        require(block.timestamp <= deadline, "EXPIRED");
        amounts = getAmountsOut(amountIn, path);
        require(amounts[amounts.length - 1] >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
        IERC20(path[0]).transferFrom(msg.sender, factory.getPair(path[0], path[1]), amountIn);
        for (uint256 i; i + 1 < path.length; ++i) {
            MockV2Pair pair = MockV2Pair(factory.getPair(path[i], path[i + 1]));
            address recipient = i + 2 < path.length ? factory.getPair(path[i + 1], path[i + 2]) : to;
            (uint256 a0, uint256 a1) =
                path[i] == pair.token0() ? (uint256(0), amounts[i + 1]) : (amounts[i + 1], uint256(0));
            pair.swap(a0, a1, recipient, "");
        }
    }
}
