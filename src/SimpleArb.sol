// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20Minimal, IUniswapV2Pair} from "./interfaces/IUniswapV2Pair.sol";
import {ArbMath} from "./libraries/ArbMath.sol";

/// @notice Baseline two-pool arbitrage executor that uses pre-funded capital inside this contract.
/// @dev Good starting point to compare gas usage and capital requirements vs FlashArbExecutor.
contract SimpleArb {
    address public immutable owner;

    error NotOwner();
    error InvalidAmount();
    error NotProfitable(uint256 finalOut, uint256 requiredOut);
    error TransferFailed();

    event ArbExecuted(
        address indexed buyPair, address indexed sellPair, address indexed profitToken, uint256 amountIn, uint256 profit
    );

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_) {
        owner = owner_;
    }

    /// @notice Swaps `amountIn` of tokenIn on `buyPair` -> tokenMid, then swaps tokenMid back to tokenIn on `sellPair`.
    /// @param buyOnToken0 True if `tokenIn` is `pair.token0()`, false if `tokenIn` is `pair.token1()`.
    function executeArb(address buyPair, address sellPair, bool buyOnToken0, uint256 amountIn, uint256 minProfit)
        external
        onlyOwner
        returns (uint256 profit)
    {
        if (amountIn == 0) revert InvalidAmount();

        uint256 midOut;
        uint256 finalOut;
        {
            (uint112 r0Buy, uint112 r1Buy,) = IUniswapV2Pair(buyPair).getReserves();
            (uint112 r0Sell, uint112 r1Sell,) = IUniswapV2Pair(sellPair).getReserves();

            midOut = buyOnToken0
                ? ArbMath.getAmountOut(amountIn, r0Buy, r1Buy)
                : ArbMath.getAmountOut(amountIn, r1Buy, r0Buy);

            finalOut = buyOnToken0
                ? ArbMath.getAmountOut(midOut, r1Sell, r0Sell)
                : ArbMath.getAmountOut(midOut, r0Sell, r1Sell);
        }

        // Early profitability guard before sending tokens or making swap calls.
        uint256 requiredOut = amountIn + minProfit;
        if (finalOut < requiredOut) revert NotProfitable(finalOut, requiredOut);

        address tokenIn = buyOnToken0 ? IUniswapV2Pair(buyPair).token0() : IUniswapV2Pair(buyPair).token1();

        _safeTransfer(tokenIn, buyPair, amountIn);
        if (buyOnToken0) {
            IUniswapV2Pair(buyPair).swap(0, midOut, sellPair, "");
            IUniswapV2Pair(sellPair).swap(finalOut, 0, address(this), "");
        } else {
            IUniswapV2Pair(buyPair).swap(midOut, 0, sellPair, "");
            IUniswapV2Pair(sellPair).swap(0, finalOut, address(this), "");
        }

        profit = finalOut - amountIn;
        emit ArbExecuted(buyPair, sellPair, tokenIn, amountIn, profit);
    }

    function withdraw(address token, uint256 amount) external onlyOwner {
        _safeTransfer(token, owner, amount);
    }

    function _safeTransfer(address token, address to, uint256 value) private {
        if (!IERC20Minimal(token).transfer(to, value)) revert TransferFailed();
    }
}
