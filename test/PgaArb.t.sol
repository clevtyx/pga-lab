// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, console2} from "forge-std/Test.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockUniswapV2Pair} from "../src/mocks/MockUniswapV2Pair.sol";
import {ArbMath} from "../src/libraries/ArbMath.sol";
import {SimpleArb} from "../src/SimpleArb.sol";
import {FlashArbExecutor} from "../src/FlashArbExecutor.sol";

contract PgaArbTest is Test {
    MockERC20 internal weth;
    MockERC20 internal usdc;
    MockUniswapV2Pair internal poolA;
    MockUniswapV2Pair internal poolB;

    address internal victim = makeAddr("victim");
    address internal bot1 = makeAddr("bot1");
    address internal bot2 = makeAddr("bot2");
    address internal attacker = makeAddr("attacker");

    FlashArbExecutor internal bot1Exec;
    FlashArbExecutor internal bot2Exec;
    SimpleArb internal simpleArb;

    uint256 internal constant INIT_WETH = 100e18;
    uint256 internal constant INIT_USDC = 300_000e6;

    function setUp() public {
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        usdc = new MockERC20("USD Coin", "USDC", 6);

        poolA = new MockUniswapV2Pair(address(weth), address(usdc));
        poolB = new MockUniswapV2Pair(address(weth), address(usdc));

        // Seed balanced reserves on both pools: 1 WETH = 3,000 USDC.
        weth.mint(address(this), INIT_WETH * 2);
        usdc.mint(address(this), INIT_USDC * 2);
        weth.approve(address(poolA), type(uint256).max);
        usdc.approve(address(poolA), type(uint256).max);
        weth.approve(address(poolB), type(uint256).max);
        usdc.approve(address(poolB), type(uint256).max);

        poolA.addLiquidity(INIT_WETH, INIT_USDC);
        poolB.addLiquidity(INIT_WETH, INIT_USDC);

        bot1Exec = new FlashArbExecutor(bot1);
        bot2Exec = new FlashArbExecutor(bot2);
        simpleArb = new SimpleArb(bot1);
    }

    /// @dev Victim sells `wethAmount` into poolA, making WETH cheaper on poolA vs poolB.
    function _victimSellsWethOnPoolA(uint256 wethAmount) internal {
        weth.mint(victim, wethAmount);
        (uint112 r0, uint112 r1,) = poolA.getReserves();
        uint256 usdcOut = ArbMath.getAmountOut(wethAmount, r0, r1);

        vm.startPrank(victim);
        weth.transfer(address(poolA), wethAmount);
        poolA.swap(0, usdcOut, victim, "");
        vm.stopPrank();
    }

    /// @dev victim sells 'wethAmount' into poolB, making WETH cheaper on poolB vs poolA
    function _victimSellsWethOnPoolB(uint256 wethAmount) internal {
        weth.mint(victim, wethAmount);
        (uint112 r0, uint112 r1,) = poolB.getReserves();
        uint256 usdcOut = ArbMath.getAmountOut(wethAmount, r0, r1);

        vm.startPrank(victim);
        weth.transfer(address(poolB), wethAmount);
        poolB.swap(0, usdcOut, victim, "");
        vm.stopPrank();
    }

    /// @dev Victim sells `usdcAmount` into poolA, making USDC cheaper on poolA vs poolB.
    function _victimSellsUsdcOnPoolA(uint256 usdcAmount) internal {
        usdc.mint(victim, usdcAmount);
        (uint112 r0, uint112 r1,) = poolA.getReserves();
        uint256 wethOut = ArbMath.getAmountOut(usdcAmount, r1, r0);

        vm.startPrank(victim);
        usdc.transfer(address(poolA), usdcAmount);
        poolA.swap(wethOut, 0, victim, "");
        vm.stopPrank();
    }

    /// @dev Victim sells `usdcAmount` into poolB, making USDC cheaper on poolB vs poolA
    function _victimSellsUsdcOnPoolB(uint256 usdcAmount) internal {
        usdc.mint(victim, usdcAmount);
        (uint112 r0, uint112 r1,) = poolB.getReserves();
        uint256 wethOut = ArbMath.getAmountOut(usdcAmount, r1, r0);

        vm.startPrank(victim);
        usdc.transfer(address(poolB), usdcAmount);
        poolB.swap(wethOut, 0, victim, "");
        vm.stopPrank();
    }

    function _profitForInput(uint256 x1, uint256 y1, uint256 x2, uint256 y2, uint256 dx)
        internal
        pure
        returns (int256)
    {
        if (dx == 0) return 0;
        uint256 mid = ArbMath.getAmountOut(dx, x1, y1);
        if (mid == 0) return -int256(dx);
        uint256 out = ArbMath.getAmountOut(mid, y2, x2);
        return int256(out) - int256(dx);
    }

    function test_OptimalArbFormula_NoSpreadWhenBalanced() public view {
        (uint112 r0A, uint112 r1A,) = poolA.getReserves();
        (uint112 r0B, uint112 r1B,) = poolB.getReserves();
        (, uint256 optIn, uint256 profit) = ArbMath.computeOptimalArb(r1A, r0A, r1B, r0B);
        assertEq(optIn, 0);
        assertEq(profit, 0);
    }

    function test_OptimalArbFormula_NumericalSanity() public pure {
        // Pool 1: 1000 A / 1000 B, Pool 2: 1000 A / 500 B
        // Expected dx* ~ 137.343 A, profit ~ 56.307 A
        (bool buyOnPool1, uint256 optIn, uint256 profit) = ArbMath.computeOptimalArb(1000e18, 1000e18, 1000e18, 500e18);
        assertTrue(buyOnPool1);
        assertApproxEqRel(optIn, 137.343e18, 1e14); // within 0.01%
        assertApproxEqRel(profit, 56.307e18, 1e14);

        // Strictly beats -5% and +5% away from optimum.
        assertGt(int256(profit), _profitForInput(1000e18, 1000e18, 1000e18, 500e18, (optIn * 95) / 100));
        assertGt(int256(profit), _profitForInput(1000e18, 1000e18, 1000e18, 500e18, (optIn * 105) / 100));
    }

    function testFuzz_OptimalArbFormula_BeatsNeighbors(uint256 rA1, uint256 rB1, uint256 rA2, uint256 rB2) public pure {
        rA1 = bound(rA1, 1e9, 1e24);
        rB1 = bound(rB1, 1e9, 1e24);
        rA2 = bound(rA2, 1e9, 1e24);
        rB2 = bound(rB2, 1e9, 1e24);

        (bool buyOnPool1, uint256 optIn, uint256 profit) = ArbMath.computeOptimalArb(rA1, rB1, rA2, rB2);
        if (optIn < 100 || profit == 0) return;

        (uint256 x1, uint256 y1, uint256 x2, uint256 y2) = buyOnPool1 ? (rA1, rB1, rA2, rB2) : (rA2, rB2, rA1, rB1);

        uint256 step = optIn / 10;
        int256 pOpt = int256(profit);
        int256 pLow = _profitForInput(x1, y1, x2, y2, optIn - step);
        int256 pHigh = _profitForInput(x1, y1, x2, y2, optIn + step);

        assertGe(pOpt, pLow);
        assertGe(pOpt, pHigh);
    }

    function test_SimpleArb_WithPrefundedCapitalOnPoolA() public {
        _victimSellsWethOnPoolA(20e18);

        (uint112 r0A, uint112 r1A,) = poolA.getReserves();
        (uint112 r0B, uint112 r1B,) = poolB.getReserves();

        // Profit token is USDC (token1): buy WETH on poolA, sell WETH on poolB.
        (bool buyOnPoolA, uint256 optUsdcIn, uint256 expectedProfit) = ArbMath.computeOptimalArb(r1A, r0A, r1B, r0B);
        assertTrue(buyOnPoolA);
        assertGt(expectedProfit, 0);

        usdc.mint(address(simpleArb), optUsdcIn);
        uint256 beforeBal = usdc.balanceOf(address(simpleArb));

        vm.prank(bot1);
        uint256 profit = simpleArb.executeArb(address(poolA), address(poolB), false, optUsdcIn, expectedProfit);

        assertEq(profit, expectedProfit);
        assertEq(usdc.balanceOf(address(simpleArb)) - beforeBal, profit);
    }

    function test_SimpleArb_WithPrefundedCapitalOnPoolB() public {
        _victimSellsWethOnPoolB(200e18);

        (uint112 r0A, uint112 r1A,) = poolA.getReserves();
        (uint112 r0B, uint112 r1B,) = poolB.getReserves();

        // Profit token is USDC (token1): buy WETH on poolB, sell WETH on poolA
        (bool buyOnPoolB, uint256 optUsdcIn, uint256 expectedProfit) = ArbMath.computeOptimalArb(r1B, r0B, r1A, r0A);
        assertTrue(buyOnPoolB);
        assertGt(expectedProfit, 0);

        usdc.mint(address(simpleArb), optUsdcIn);
        uint256 beforeBal = usdc.balanceOf(address(simpleArb));

        vm.prank(bot1);
        uint256 profit = simpleArb.executeArb(address(poolB), address(poolA), false, optUsdcIn, expectedProfit);

        assertEq(profit, expectedProfit);
        assertEq(usdc.balanceOf(address(simpleArb)) - beforeBal, profit);
    }

    function test_SimpleArb_ProfitInWETHOnPoolB() public {
        _victimSellsUsdcOnPoolB(60_000e6);

        (uint112 r0A, uint112 r1A,) = poolA.getReserves();
        (uint112 r0B, uint112 r1B,) = poolB.getReserves();

        // Profit token is WETH (token0): buy USDC on poolB, sell USDC on poolA.
        (bool buyOnPoolB, uint256 optWethIn, uint256 expectedProfit) = ArbMath.computeOptimalArb(r0B, r1B, r0A, r1A);
        assertTrue(buyOnPoolB);
        assertGt(expectedProfit, 0);

        weth.mint(address(simpleArb), optWethIn);
        uint256 beforeBal = weth.balanceOf(address(simpleArb));

        vm.prank(bot1);
        uint256 profit = simpleArb.executeArb(address(poolB), address(poolA), true, optWethIn, expectedProfit);

        assertEq(profit, expectedProfit);
        assertEq(weth.balanceOf(address(simpleArb)) - beforeBal, profit);
    }

    function test_FlashArb_ZeroCapital_ProfitInUSDC() public {
        _victimSellsWethOnPoolA(20e18);

        (uint112 r0A, uint112 r1A,) = poolA.getReserves();
        (uint112 r0B, uint112 r1B,) = poolB.getReserves();

        (bool buyOnPoolA, uint256 optUsdcIn, uint256 expectedProfit) = ArbMath.computeOptimalArb(r1A, r0A, r1B, r0B);
        assertTrue(buyOnPoolA);

        // Convert optimal USDC input into exact WETH flash-borrow amount from poolA.
        uint256 wethBorrow = ArbMath.getAmountOut(optUsdcIn, r1A, r0A);

        assertEq(usdc.balanceOf(address(bot1Exec)), 0);
        assertEq(usdc.balanceOf(bot1), 0);

        vm.prank(bot1);
        bot1Exec.executeArb(address(poolA), address(poolB), true, wethBorrow, 1);

        uint256 actualProfit = usdc.balanceOf(bot1);
        console2.log("FlashArb expected USDC profit:", expectedProfit);
        console2.log("FlashArb actual   USDC profit:", actualProfit);
        assertApproxEqAbs(actualProfit, expectedProfit, 2); // <= 2 wei from getAmountIn rounding
        assertEq(usdc.balanceOf(address(bot1Exec)), 0);
    }

    function test_FlashArb_ZeroCapital_ProfitInWETH() public {
        _victimSellsUsdcOnPoolA(60_000e6);

        (uint112 r0A, uint112 r1A,) = poolA.getReserves();
        (uint112 r0B, uint112 r1B,) = poolB.getReserves();

        // Profit token is WETH (token0): buy USDC on poolA, sell USDC on poolB.
        (bool buyOnPoolA, uint256 optWethIn, uint256 expectedProfit) = ArbMath.computeOptimalArb(r0A, r1A, r0B, r1B);
        assertTrue(buyOnPoolA);

        uint256 usdcBorrow = ArbMath.getAmountOut(optWethIn, r0A, r1A);

        vm.prank(bot1);
        bot1Exec.executeArb(address(poolA), address(poolB), false, usdcBorrow, 1);

        uint256 actualProfit = weth.balanceOf(bot1);
        console2.log("FlashArb expected WETH profit:", expectedProfit);
        console2.log("FlashArb actual   WETH profit:", actualProfit);
        // Mixed decimals (USDC 6 dec vs WETH 18 dec): rounding 1 unit of USDC corresponds to ~3e8 wei of WETH.
        assertApproxEqRel(actualProfit, expectedProfit, 1e9); // within 1e-9 (0.0000001%)
    }

    function test_PGARace_WinnerProfits_LoserRevertsAndEarlyCheckSavesGas() public {
        _victimSellsWethOnPoolA(20e18);

        (uint112 r0A, uint112 r1A,) = poolA.getReserves();
        (uint112 r0B, uint112 r1B,) = poolB.getReserves();
        (, uint256 optUsdcIn,) = ArbMath.computeOptimalArb(r1A, r0A, r1B, r0B);
        uint256 wethBorrow = ArbMath.getAmountOut(optUsdcIn, r1A, r0A);

        // Winner (bot1) executes first at higher gasPrice.
        vm.prank(bot1);
        bot1Exec.executeArb(address(poolA), address(poolB), true, wethBorrow, 1);
        assertGt(usdc.balanceOf(bot1), 0);

        // Snapshot state before testing both loser revert paths.
        uint256 snap = vm.snapshotState();

        // Loser (bot2) WITH early reserve check.
        uint256 gasBeforeEarly = gasleft();
        vm.prank(bot2);
        vm.expectRevert();
        bot2Exec.executeArb(address(poolA), address(poolB), true, wethBorrow, 1);
        uint256 gasUsedEarly = gasBeforeEarly - gasleft();
        assertEq(usdc.balanceOf(bot2), 0);

        vm.revertToState(snap);

        // Loser (bot2) WITHOUT early reserve check (enters swap + callback before reverting).
        uint256 gasBeforeLate = gasleft();
        vm.prank(bot2);
        vm.expectRevert();
        bot2Exec.executeArbLateCheck(address(poolA), address(poolB), true, wethBorrow, 1);
        uint256 gasUsedLate = gasBeforeLate - gasleft();
        assertEq(usdc.balanceOf(bot2), 0);

        console2.log("Loser revert gas (early check):", gasUsedEarly);
        console2.log("Loser revert gas (late check): ", gasUsedLate);
        assertLt(gasUsedEarly, gasUsedLate);
    }

    function test_AccessControl_OnlyOwnerAndNoSpoofedCallback() public {
        vm.prank(attacker);
        vm.expectRevert(FlashArbExecutor.NotOwner.selector);
        bot1Exec.executeArb(address(poolA), address(poolB), true, 1e18, 1);

        vm.prank(attacker);
        vm.expectRevert(FlashArbExecutor.UnauthorizedCallback.selector);
        bot1Exec.uniswapV2Call(address(bot1Exec), 1e18, 0, abi.encode(address(poolB), true, 1));
    }
}
