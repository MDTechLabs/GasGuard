// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IUniswapV2Pair {
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
}

interface IUniswapV3Pool {
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory tickCumulatives, uint160[] memory);
}

interface IRouter {
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts);
}

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
}

interface IAggregatorV3 {
    function latestRoundData() external view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80);
}

// POSITIVE 1: AMM getReserves() used directly in borrow()
contract ReserveSpotLending {
    IUniswapV2Pair public pair;
    mapping(address => uint256) public collateral;
    mapping(address => uint256) public debt;

    function borrow(uint256 amount) external {
        (uint112 r0, uint112 r1, ) = pair.getReserves();
        uint256 spotPrice = (uint256(r1) * 1e18) / uint256(r0);
        uint256 collateralValue = (collateral[msg.sender] * spotPrice) / 1e18;
        require(debt[msg.sender] + amount <= collateralValue / 2, "undercollateralized");
        debt[msg.sender] += amount;
    }
}

// POSITIVE 2: Uniswap V3 slot0() used directly in liquidate()
contract Slot0Liquidator {
    IUniswapV3Pool public pool;
    mapping(address => uint256) public collateral;
    mapping(address => uint256) public debt;

    function liquidate(address user) external {
        (uint160 sqrtPriceX96, , , , , , ) = pool.slot0();
        uint256 price = (uint256(sqrtPriceX96) * uint256(sqrtPriceX96)) >> 192;
        uint256 collateralValue = collateral[user] * price;
        require(debt[user] > collateralValue, "healthy");
        debt[user] = 0;
    }
}

// POSITIVE 3: Raw pool balanceOf() ratio used in withdrawCollateral()
contract PoolBalanceCollateral {
    IERC20 public token0;
    IERC20 public token1;
    address public ammPool;
    mapping(address => uint256) public collateral;
    mapping(address => uint256) public debt;

    function withdrawCollateral(uint256 amount) external {
        uint256 b0 = token0.balanceOf(ammPool);
        uint256 b1 = token1.balanceOf(ammPool);
        uint256 price = (b1 * 1e18) / b0;
        collateral[msg.sender] -= amount;
        require((collateral[msg.sender] * price) / 1e18 >= debt[msg.sender], "insolvent");
    }
}

// POSITIVE 4: Instant DEX quote getAmountsOut() used in vault share pricing
contract DexQuoteVault {
    IRouter public router;
    uint256 public totalSupply;
    address[] public swapPath;

    function convertToShares(uint256 assets) external view returns (uint256) {
        uint256[] memory amounts = router.getAmountsOut(assets, swapPath);
        uint256 totalAssets = amounts[amounts.length - 1];
        return totalSupply == 0 ? totalAssets : (assets * totalSupply) / totalAssets;
    }
}

// POSITIVE 5: Inherited spot-price helper called from openPosition()
abstract contract SpotPriceBase {
    IUniswapV2Pair public basePair;

    function _getSpotPrice() internal view returns (uint256) {
        (uint112 r0, uint112 r1, ) = basePair.getReserves();
        return (uint256(r1) * 1e18) / uint256(r0);
    }
}

contract InheritedMarginProtocol is SpotPriceBase {
    mapping(address => uint256) public collateral;
    mapping(address => uint256) public debt;

    function openPosition(uint256 borrowAmount) external {
        uint256 price = _getSpotPrice();
        uint256 maxBorrow = (collateral[msg.sender] * price) / 2e18;
        require(borrowAmount <= maxBorrow, "exceeds ltv");
        debt[msg.sender] += borrowAmount;
    }
}

// NEGATIVE 1: Safe Chainlink oracle in borrow()
contract ChainlinkLending {
    IAggregatorV3 public feed;
    mapping(address => uint256) public collateral;
    mapping(address => uint256) public debt;

    function borrow(uint256 amount) external {
        (, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        require(answer > 0 && block.timestamp - updatedAt <= 3600, "stale");
        uint256 collateralValue = (collateral[msg.sender] * uint256(answer)) / 1e8;
        require(debt[msg.sender] + amount <= collateralValue / 2, "undercollateralized");
        debt[msg.sender] += amount;
    }
}

// NEGATIVE 2: Safe Uniswap V3 TWAP observe() in liquidate()
contract TwapLiquidator {
    IUniswapV3Pool public pool;
    mapping(address => uint256) public collateral;
    mapping(address => uint256) public debt;

    function liquidate(address user) external {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = 1800;
        secondsAgos[1] = 0;
        (int56[] memory ticks, ) = pool.observe(secondsAgos);
        int56 avgTick = (ticks[1] - ticks[0]) / 1800;
        require(avgTick > 0 && debt[user] > collateral[user], "healthy");
        debt[user] = 0;
    }
}

// NEGATIVE 3: Spot price guarded by deviation bound against Chainlink reference oracle
contract GuardedSpotLending {
    IUniswapV2Pair public pair;
    IAggregatorV3 public feed;
    uint256 public constant maxDeviation = 200;
    mapping(address => uint256) public collateral;
    mapping(address => uint256) public debt;

    function borrow(uint256 amount) external {
        (uint112 r0, uint112 r1, ) = pair.getReserves();
        uint256 spotPrice = (uint256(r1) * 1e18) / uint256(r0);
        (, int256 answer, , , ) = feed.latestRoundData();
        uint256 referencePrice = uint256(answer) * 1e10;
        uint256 diff = spotPrice > referencePrice ? spotPrice - referencePrice : referencePrice - spotPrice;
        require(diff * 10000 <= referencePrice * maxDeviation, "price deviation");
        debt[msg.sender] += amount;
    }
}

// NEGATIVE 4: Pure swap slippage quote (not collateral-sensitive)
contract SwapQuoteRouter {
    IRouter public router;

    function swap(uint256 amountIn, address[] calldata path) external view returns (uint256) {
        uint256[] memory amounts = router.getAmountsOut(amountIn, path);
        return amounts[amounts.length - 1];
    }
}
