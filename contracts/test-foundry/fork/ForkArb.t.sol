// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ArbExecutor} from "../../src/ArbExecutor.sol";
import {ExecutorFactory} from "../../src/ExecutorFactory.sol";
import {IArbExecutor} from "../../src/interfaces/IArbExecutor.sol";
import {UniswapV2Adapter} from "../../src/adapters/UniswapV2Adapter.sol";
import {UniswapV3Adapter} from "../../src/adapters/UniswapV3Adapter.sol";
import {BalancerFlashLoan} from "../../src/flashloan/BalancerFlashLoan.sol";
import {AaveV3FlashLoan} from "../../src/flashloan/AaveV3FlashLoan.sol";
import {IBalancerVault} from "../../src/interfaces/external/IBalancerVault.sol";
import {IAavePool} from "../../src/interfaces/external/IAavePool.sol";
import {IUniswapV2Pair} from "../../src/interfaces/external/IUniswapV2Pair.sol";

/// @notice P4.11 fork test on Ethereum mainnet. Every address comes from packages/config/networks/1.json.
///         A whale dumps WETH into SushiSwap WETH/USDC, and the executor then arbitrages it back against
///         Uniswap V3 (and Uniswap V2), end to end with Balancer and Aave flash loans and internal funds.
///
///   FORK_RPC_URL=<mainnet RPC> [FORK_BLOCK_NUMBER=n] forge test --isolate --match-path 'test-foundry/fork/*' -vv
///
/// Skipped without FORK_RPC_URL.
contract ForkArbTest is Test {
    string internal json;
    address internal weth;
    address internal usdc;
    UniswapV2Adapter internal uniV2;
    UniswapV2Adapter internal sushi;
    UniswapV3Adapter internal uniV3;
    BalancerFlashLoan internal balancer;
    AaveV3FlashLoan internal aave;
    ExecutorFactory internal factory;
    ArbExecutor internal executor;
    address internal owner = makeAddr("owner");
    address internal whale = makeAddr("whale");

    function _dex(string memory key, string memory field) internal view returns (bytes memory) {
        for (uint256 i; i < 10; ++i) {
            string memory p = string.concat(".dexes[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, p)) break;
            if (keccak256(bytes(vm.parseJsonString(json, string.concat(p, ".key")))) == keccak256(bytes(key))) {
                return vm.parseJson(json, string.concat(p, ".", field));
            }
        }
        revert(string.concat("dex not in registry: ", key));
    }

    function _flash(string memory key) internal view returns (address) {
        for (uint256 i; i < 5; ++i) {
            string memory p = string.concat(".flashLoanProviders[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, p)) break;
            if (keccak256(bytes(vm.parseJsonString(json, string.concat(p, ".key")))) == keccak256(bytes(key))) {
                return vm.parseJsonAddress(json, string.concat(p, ".contract"));
            }
        }
        revert(string.concat("flash provider not in registry: ", key));
    }

    function _token(string memory symbol) internal view returns (address) {
        for (uint256 i; i < 20; ++i) {
            string memory p = string.concat(".tokens[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, p)) break;
            if (keccak256(bytes(vm.parseJsonString(json, string.concat(p, ".symbol")))) == keccak256(bytes(symbol))) {
                return vm.parseJsonAddress(json, string.concat(p, ".address"));
            }
        }
        revert(string.concat("token not in registry: ", symbol));
    }

    function setUp() public {
        string memory url = vm.envOr("FORK_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        uint256 blockNumber = vm.envOr("FORK_BLOCK_NUMBER", uint256(0));
        if (blockNumber == 0) vm.createSelectFork(url);
        else vm.createSelectFork(url, blockNumber);

        json = vm.readFile("../packages/config/networks/1.json");
        weth = vm.parseJsonAddress(json, ".wrappedNative");
        usdc = _token("USDC");
        uniV2 = new UniswapV2Adapter(
            abi.decode(_dex("uniswap-v2", "factory"), (address)),
            abi.decode(_dex("uniswap-v2", "initCodeHash"), (bytes32)),
            30
        );
        sushi = new UniswapV2Adapter(
            abi.decode(_dex("sushiswap-v2", "factory"), (address)),
            abi.decode(_dex("sushiswap-v2", "initCodeHash"), (bytes32)),
            30
        );
        uniV3 = new UniswapV3Adapter(
            abi.decode(_dex("uniswap-v3", "factory"), (address)),
            abi.decode(_dex("uniswap-v3", "initCodeHash"), (bytes32))
        );
        balancer = new BalancerFlashLoan(IBalancerVault(_flash("balancer-v2")));
        aave = new AaveV3FlashLoan(IAavePool(_flash("aave-v3")));

        factory = new ExecutorFactory(address(this), address(new ArbExecutor()), address(this));
        uint8[] memory ids = new uint8[](3);
        (ids[0], ids[1], ids[2]) = (1, 2, 3);
        address[] memory ads = new address[](3);
        (ads[0], ads[1], ads[2]) = (address(uniV2), address(sushi), address(uniV3));
        address[] memory toks = new address[](2);
        (toks[0], toks[1]) = (weth, usdc);
        factory.setDefaults(IArbExecutor.InitConfig(ids, ads, toks, address(balancer), address(aave)));
        vm.prank(owner);
        executor = ArbExecutor(factory.createExecutor());

        _dumpWethOnSushi();
    }

    /// @dev Sell 15% of the Sushi pair's WETH reserve for USDC through our own adapter (as the whale).
    function _dumpWethOnSushi() internal {
        address pair = sushi.pairFor(weth, usdc);
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        uint256 wethReserve = weth < usdc ? r0 : r1;
        uint256 dump = (wethReserve * 15) / 100;
        deal(weth, address(sushi), dump);
        vm.prank(whale);
        sushi.swap(weth, usdc, dump, 0, whale, abi.encode(pair));
    }

    /// @dev USDC → WETH on Sushi (now cheap) → USDC on Uniswap (V3 0.05% or V2).
    function _route(bool viaV3) internal view returns (IArbExecutor.Route memory r) {
        r.startToken = usdc;
        r.hops = new IArbExecutor.Hop[](2);
        r.hops[0] = IArbExecutor.Hop(2, usdc, weth, 0, abi.encode(sushi.pairFor(weth, usdc)));
        r.hops[1] = viaV3
            ? IArbExecutor.Hop(3, weth, usdc, 0, abi.encode(uint24(500)))
            : IArbExecutor.Hop(1, weth, usdc, 0, abi.encode(uniV2.pairFor(weth, usdc)));
    }

    /// @dev 3% of the Sushi pair's USDC reserve: well inside the profitable range after the dump.
    function _size() internal view returns (uint256) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(sushi.pairFor(weth, usdc)).getReserves();
        return ((usdc < weth ? r0 : r1) * 3) / 100;
    }

    function _run(IArbExecutor.Route memory r, IArbExecutor.FundingMode mode, string memory label) internal {
        uint256 amountIn = _size();
        uint256 before = IERC20(usdc).balanceOf(address(executor));
        vm.prank(owner);
        uint256 g = gasleft();
        (uint256 out, uint256 profit) = executor.executeArb(r, amountIn, 1, block.timestamp, mode);
        g -= gasleft();
        assertGt(profit, 0);
        assertEq(IERC20(usdc).balanceOf(address(executor)) - before, profit, "profit stays in the executor");
        assertEq(IERC20(weth).balanceOf(address(executor)), 0, "no stranded WETH");
        console2.log(label);
        console2.log("  amountIn (USDC raw)", amountIn);
        console2.log("  amountOut", out);
        console2.log("  profit", profit);
        console2.log("  gas (executeArb, measured in-test)", g);
    }

    function test_fork_flashBalancer_sushiToUniV3() public {
        _run(_route(true), IArbExecutor.FundingMode.FLASH_BALANCER, "Balancer flash, Sushi -> Uniswap V3");
    }

    function test_fork_flashAave_sushiToUniV3() public {
        _run(_route(true), IArbExecutor.FundingMode.FLASH_AAVE, "Aave flash, Sushi -> Uniswap V3");
    }

    function test_fork_internal_sushiToUniV2() public {
        deal(usdc, owner, 10_000_000e6);
        vm.startPrank(owner);
        IERC20(usdc).approve(address(executor), type(uint256).max);
        executor.deposit(usdc, 10_000_000e6);
        vm.stopPrank();
        _run(_route(false), IArbExecutor.FundingMode.INTERNAL, "Internal funds, Sushi -> Uniswap V2");
    }

    function _gasOf(IArbExecutor.Route memory r, uint256 amountIn, IArbExecutor.FundingMode mode)
        internal
        returns (uint256 g)
    {
        uint256 snap = vm.snapshotState();
        vm.prank(owner);
        g = gasleft();
        executor.executeArb(r, amountIn, 0, block.timestamp, mode);
        g -= gasleft();
        vm.revertToState(snap);
    }

    /// @notice P4.12 gas budgets, measured cold. Run with --isolate so each executeArb is its own transaction:
    ///   A = 2×V2 (Sushi → UniV2), C = V2 + V3 0.05% (Sushi → UniV3), D = C via Balancer, E = C via Aave.
    /// The budgets fail the test if a change makes the contracts materially more expensive. The engine's gas model
    /// (overhead 85k incl. 21k intrinsic + calldata, V2 hop 90k, V3 hop 100k + 25k/tick, Balancer +100k,
    /// Aave +180k) must stay at or above these measurements: it is asserted below.
    function test_fork_gasBudgets() public {
        deal(usdc, owner, 10_000_000e6);
        vm.startPrank(owner);
        IERC20(usdc).approve(address(executor), type(uint256).max);
        executor.deposit(usdc, 10_000_000e6);
        vm.stopPrank();
        uint256 amountIn = _size() / 4;

        uint256 a = _gasOf(_route(false), amountIn, IArbExecutor.FundingMode.INTERNAL);
        uint256 c = _gasOf(_route(true), amountIn, IArbExecutor.FundingMode.INTERNAL);
        uint256 d = _gasOf(_route(true), amountIn, IArbExecutor.FundingMode.FLASH_BALANCER);
        uint256 e = _gasOf(_route(true), amountIn, IArbExecutor.FundingMode.FLASH_AAVE);
        console2.log("A 2xV2 internal", a);
        console2.log("C V2+V3 internal", c);
        console2.log("D V2+V3 Balancer", d);
        console2.log("E V2+V3 Aave", e);

        assertLe(a, 260_000, "2x V2 route budget");
        assertLe(c, 280_000, "V2 + V3 route budget");
        assertLe(d - c, 120_000, "Balancer flash overhead budget");
        assertLe(e - c, 200_000, "Aave flash overhead budget");

        // Engine model ≥ measured + 21k intrinsic (calldata is covered by the overhead's headroom).
        uint256 intrinsic = 21_000;
        assertGe(85_000 + 2 * 90_000, a + intrinsic, "engine model, 2xV2");
        assertGe(85_000 + 90_000 + 100_000, c + intrinsic, "engine model, V2+V3");
        assertGe(85_000 + 90_000 + 100_000 + 100_000, d + intrinsic, "engine model, Balancer");
        assertGe(85_000 + 90_000 + 100_000 + 180_000, e + intrinsic, "engine model, Aave");
    }

    function test_fork_unprofitableDirectionReverts() public {
        IArbExecutor.Route memory r;
        r.startToken = usdc;
        r.hops = new IArbExecutor.Hop[](2);
        r.hops[0] = IArbExecutor.Hop(3, usdc, weth, 0, abi.encode(uint24(500)));
        r.hops[1] = IArbExecutor.Hop(2, weth, usdc, 0, abi.encode(sushi.pairFor(weth, usdc)));
        uint256 amountIn = _size();
        vm.prank(owner);
        vm.expectRevert();
        executor.executeArb(r, amountIn, 0, block.timestamp, IArbExecutor.FundingMode.FLASH_BALANCER);
    }
}
