// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Pure Uniswap V2 math helpers for two-pool arbitrage sizing.
library ArbMath {
    uint256 internal constant FEE_NUM = 997;
    uint256 internal constant FEE_DEN = 1000;

    error ZeroAmount();
    error InsufficientLiquidity();

    /// @notice Exact Uniswap V2 getAmountOut (0.3% fee).
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut)
        internal
        pure
        returns (uint256 amountOut)
    {
        if (amountIn == 0) revert ZeroAmount();
        if (reserveIn == 0 || reserveOut == 0) revert InsufficientLiquidity();
        uint256 amountInWithFee = amountIn * FEE_NUM;
        uint256 numerator = amountInWithFee * reserveOut;
        uint256 denominator = reserveIn * FEE_DEN + amountInWithFee;
        amountOut = numerator / denominator;
    }

    /// @notice Exact Uniswap V2 getAmountIn (0.3% fee, rounded up by 1 wei).
    function getAmountIn(uint256 amountOut, uint256 reserveIn, uint256 reserveOut)
        internal
        pure
        returns (uint256 amountIn)
    {
        if (amountOut == 0) revert ZeroAmount();
        if (reserveIn == 0 || reserveOut <= amountOut) revert InsufficientLiquidity();
        uint256 numerator = reserveIn * amountOut * FEE_DEN;
        uint256 denominator = (reserveOut - amountOut) * FEE_NUM;
        amountIn = (numerator / denominator) + 1;
    }

    /// @notice Computes the optimal input in token A and expected profit across two pools.
    /// @dev Pool reserves are given as (reserveA, reserveB) for both pools.
    ///      If `buyOnPool1` is true: buy B on Pool 1 with A, sell B on Pool 2 for A.
    ///      Otherwise: buy B on Pool 2 with A, sell B on Pool 1 for A.
    function computeOptimalArb(uint256 rA1, uint256 rB1, uint256 rA2, uint256 rB2)
        internal
        pure
        returns (bool buyOnPool1, uint256 optimalAmountIn, uint256 expectedProfit)
    {
        (uint256 in1, uint256 prof1) = _computeOneWay(rA1, rB1, rA2, rB2);
        (uint256 in2, uint256 prof2) = _computeOneWay(rA2, rB2, rA1, rB1);

        if (prof1 >= prof2) {
            return (true, in1, prof1);
        }
        return (false, in2, prof2);
    }

    /// @notice Closed-form optimal arbitrage input for:
    ///         Pool 1 (x1 A, y1 B) -> buy B with A, Pool 2 (y2 B, x2 A) -> sell B for A.
    ///         dx* = d * (r * sqrt(x1*y1*x2*y2) - d * x1 * y2) / (r * (d * y2 + r * y1))
    function _computeOneWay(uint256 x1, uint256 y1, uint256 x2, uint256 y2)
        private
        pure
        returns (uint256 amountIn, uint256 profit)
    {
        if (x1 == 0 || y1 == 0 || x2 == 0 || y2 == 0) return (0, 0);

        // Exact no-sqrt profitability condition: r^2 * y1 * x2 > d^2 * x1 * y2
        if (FEE_NUM * FEE_NUM * y1 * x2 <= FEE_DEN * FEE_DEN * x1 * y2) {
            return (0, 0);
        }

        // Factor sqrt(x1 * y1 * x2 * y2) as sqrt(x1 * y1) * sqrt(x2 * y2) to avoid uint256 overflow.
        uint256 rootKProduct = sqrt(x1 * y1) * sqrt(x2 * y2);
        uint256 lhs = FEE_NUM * rootKProduct;
        uint256 rhs = FEE_DEN * x1 * y2;
        if (lhs <= rhs) return (0, 0);

        uint256 numerator = FEE_DEN * (lhs - rhs);
        uint256 denominator = FEE_NUM * (FEE_DEN * y2 + FEE_NUM * y1);
        amountIn = numerator / denominator;
        if (amountIn == 0) return (0, 0);

        uint256 midOut = getAmountOut(amountIn, x1, y1);
        if (midOut == 0 || midOut >= y2) return (0, 0);

        uint256 finalOut = getAmountOut(midOut, y2, x2);
        if (finalOut <= amountIn) return (0, 0);

        profit = finalOut - amountIn;
    }

    /// @notice Integer square root using the Babylonian method.
    function sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }
}
