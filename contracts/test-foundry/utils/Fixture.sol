// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ArbExecutor} from "../../src/ArbExecutor.sol";
import {ExecutorFactory} from "../../src/ExecutorFactory.sol";
import {IArbExecutor} from "../../src/interfaces/IArbExecutor.sol";
import {UniswapV2Adapter} from "../../src/adapters/UniswapV2Adapter.sol";
import {UniswapV3Adapter} from "../../src/adapters/UniswapV3Adapter.sol";
import {BalancerFlashLoan} from "../../src/flashloan/BalancerFlashLoan.sol";
import {AaveV3FlashLoan} from "../../src/flashloan/AaveV3FlashLoan.sol";
import {IBalancerVault} from "../../src/interfaces/external/IBalancerVault.sol";
import {IAavePool} from "../../src/interfaces/external/IAavePool.sol";
import {MockERC20} from "../../test/mocks/Tokens.sol";
import {MockV2Factory, MockV2Pair} from "../../test/mocks/UniswapV2Mocks.sol";
import {MockV3Factory, MockV3Pool} from "../../test/mocks/UniswapV3Mocks.sol";
import {MockBalancerVault, MockAavePool} from "../../test/mocks/FlashLenderMocks.sol";

/// @notice Same market as the Hardhat fixture: WETH $3000 on X, $3100 on Y, a "V3" WETH/DAI pool at $3050.
abstract contract Fixture is Test {
    MockERC20 internal weth;
    MockERC20 internal usdc;
    MockERC20 internal dai;
    MockV2Factory internal fx;
    MockV2Factory internal fy;
    address internal pairX;
    address internal pairY;
    address internal pairDaiUsdc;
    MockV3Factory internal f3;
    MockV3Pool internal pool3;
    UniswapV2Adapter internal v2x;
    UniswapV2Adapter internal v2y;
    UniswapV3Adapter internal v3;
    MockBalancerVault internal vault;
    MockAavePool internal aavePool;
    BalancerFlashLoan internal balancer;
    AaveV3FlashLoan internal aave;
    ExecutorFactory internal factory;
    ArbExecutor internal executor;

    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");

    function setUpMarket() internal {
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        dai = new MockERC20("Dai", "DAI", 18);
        fx = new MockV2Factory();
        fy = new MockV2Factory();
        _seed(fx, weth, usdc, 10_000e18, 30_000_000e6);
        _seed(fy, weth, usdc, 10_000e18, 31_000_000e6);
        _seed(fy, dai, usdc, 3_000_000e18, 3_000_000e6);
        pairX = fx.getPair(address(weth), address(usdc));
        pairY = fy.getPair(address(weth), address(usdc));
        pairDaiUsdc = fy.getPair(address(dai), address(usdc));

        f3 = new MockV3Factory();
        pool3 = MockV3Pool(f3.createPool(address(weth), address(dai), 500));
        pool3.set(address(weth) < address(dai) ? 3050e18 : uint256(1e18) / 3050, type(uint256).max);
        weth.mint(address(pool3), 10_000e18);
        dai.mint(address(pool3), 100_000_000e18);

        v2x = new UniswapV2Adapter(address(fx), fx.initCodeHash(), 30);
        v2y = new UniswapV2Adapter(address(fy), fy.initCodeHash(), 30);
        v3 = new UniswapV3Adapter(address(f3), f3.initCodeHash());

        vault = new MockBalancerVault();
        aavePool = new MockAavePool();
        usdc.mint(address(vault), 10_000_000e6);
        usdc.mint(address(aavePool), 10_000_000e6);
        balancer = new BalancerFlashLoan(IBalancerVault(address(vault)));
        aave = new AaveV3FlashLoan(IAavePool(address(aavePool)));

        factory = new ExecutorFactory(address(this), address(new ArbExecutor()), guardian);
        uint8[] memory ids = new uint8[](3);
        (ids[0], ids[1], ids[2]) = (1, 2, 3);
        address[] memory ads = new address[](3);
        (ads[0], ads[1], ads[2]) = (address(v2x), address(v2y), address(v3));
        address[] memory toks = new address[](3);
        (toks[0], toks[1], toks[2]) = (address(weth), address(usdc), address(dai));
        factory.setDefaults(IArbExecutor.InitConfig(ids, ads, toks, address(balancer), address(aave)));
        vm.prank(owner);
        executor = ArbExecutor(factory.createExecutor());

        usdc.mint(owner, 1_000_000e6);
        vm.startPrank(owner);
        usdc.approve(address(executor), type(uint256).max);
        executor.deposit(address(usdc), 200_000e6);
        vm.stopPrank();
    }

    function _seed(MockV2Factory f, MockERC20 a, MockERC20 b, uint256 amountA, uint256 amountB) internal {
        a.mint(address(f), amountA);
        b.mint(address(f), amountB);
        f.createSeeded(address(a), address(b), amountA, amountB);
    }

    function twoHop() internal view returns (IArbExecutor.Route memory r) {
        r.startToken = address(usdc);
        r.hops = new IArbExecutor.Hop[](2);
        r.hops[0] = IArbExecutor.Hop(1, address(usdc), address(weth), 0, abi.encode(pairX));
        r.hops[1] = IArbExecutor.Hop(2, address(weth), address(usdc), 0, abi.encode(pairY));
    }

    /// @dev The reverse direction: USDC → WETH on Y (dear) → USDC on X (cheap). Never profitable here.
    function losingTwoHop() internal view returns (IArbExecutor.Route memory r) {
        r.startToken = address(usdc);
        r.hops = new IArbExecutor.Hop[](2);
        r.hops[0] = IArbExecutor.Hop(2, address(usdc), address(weth), 0, abi.encode(pairY));
        r.hops[1] = IArbExecutor.Hop(1, address(weth), address(usdc), 0, abi.encode(pairX));
    }

    function triangle() internal view returns (IArbExecutor.Route memory r) {
        r.startToken = address(usdc);
        r.hops = new IArbExecutor.Hop[](3);
        r.hops[0] = IArbExecutor.Hop(1, address(usdc), address(weth), 0, abi.encode(pairX));
        r.hops[1] = IArbExecutor.Hop(3, address(weth), address(dai), 0, abi.encode(uint24(500)));
        r.hops[2] = IArbExecutor.Hop(2, address(dai), address(usdc), 0, abi.encode(pairDaiUsdc));
    }
}
