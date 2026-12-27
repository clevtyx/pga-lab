// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20Minimal, IUniswapV2Callee, IUniswapV2Pair} from "./interfaces/IUniswapV2Pair.sol";
import {ArbMath} from "./libraries/ArbMath.sol";

/// @notice Zero-capital atomic arbitrage executor using Uniswap V2 Flash Swaps.
/// @dev Demonstrates Flash Boys 2.0 concepts:
///      - Atomic profitability guard (loser never loses principal, only gas)
///      - Early reserve check to minimize wasted gas when losing a PGA race
///      - Owner-gated execution and callback validation
contract FlashArbExecutor is IUniswapV2Callee {
    address public immutable owner;

    // Transient-like storage guard validating the active flash swap callback.
    address private _pendingPair;

    error NotOwner();
    error InvalidAmount();
    error UnauthorizedCallback();
    error UnauthorizedSender();
    error InsufficientBorrowLiquidity();
    error NotProfitable(uint256 amountOut, uint256 requiredOut);
    error TransferFailed();

    event FlashArbExecuted(
        address indexed borrowPair,
        address indexed otherPair,
        address indexed profitToken,
        uint256 amountBorrowed,
        uint256 amountRepaid,
        uint256 profit
    );

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_) {
        owner = owner_;
    }

    /// @notice Executes an atomic flash-swap arbitrage with early reserve profitability check.
    /// @dev Assumes `borrowPair` and `otherPair` share the same sorted `(token0, token1)`.
    /// @param borrowPair Pool where we flash-borrow the intermediate token (cheaper side).
    /// @param otherPair Pool where we sell the borrowed token for the profit/repay token.
    /// @param borrowToken0 True to borrow `token0` and take profit in `token1`; false for reverse.
    /// @param amountBorrow Amount of the intermediate token to flash-borrow.
    /// @param minProfit Minimum acceptable net profit in the repay/profit token.
    function executeArb(
        address borrowPair,
        address otherPair,
        bool borrowToken0,
        uint256 amountBorrow,
        uint256 minProfit
    ) external onlyOwner {
        _executeArb(borrowPair, otherPair, borrowToken0, amountBorrow, minProfit, true);
    }

    /// @notice Same flash swap arbitrage WITHOUT the early reserve check, for PGA gas comparison.
    function executeArbLateCheck(
        address borrowPair,
        address otherPair,
        bool borrowToken0,
        uint256 amountBorrow,
        uint256 minProfit
    ) external onlyOwner {
        _executeArb(borrowPair, otherPair, borrowToken0, amountBorrow, minProfit, false);
    }

    function _executeArb(
        address borrowPair,
        address otherPair,
        bool borrowToken0,
        uint256 amountBorrow,
        uint256 minProfit,
        bool earlyCheck
    ) private {
        if (amountBorrow == 0) revert InvalidAmount();

        if (earlyCheck) {
            (uint112 r0B, uint112 r1B,) = IUniswapV2Pair(borrowPair).getReserves();
            (uint112 r0O, uint112 r1O,) = IUniswapV2Pair(otherPair).getReserves();

            (uint256 amountRepay, uint256 amountOut) = _quote(r0B, r1B, r0O, r1O, borrowToken0, amountBorrow);

            uint256 requiredOut = amountRepay + minProfit;
            if (amountOut < requiredOut) revert NotProfitable(amountOut, requiredOut);
        }

        _pendingPair = borrowPair;
        bytes memory data = abi.encode(otherPair, borrowToken0, minProfit);

        if (borrowToken0) {
            IUniswapV2Pair(borrowPair).swap(amountBorrow, 0, address(this), data);
        } else {
            IUniswapV2Pair(borrowPair).swap(0, amountBorrow, address(this), data);
        }
    }

    /// @inheritdoc IUniswapV2Callee
    function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external {
        address borrowPair = _pendingPair;
        if (msg.sender != borrowPair) revert UnauthorizedCallback();
        if (sender != address(this)) revert UnauthorizedSender();
        _pendingPair = address(0);

        (address otherPair, bool borrowToken0, uint256 minProfit) = abi.decode(data, (address, bool, uint256));
        uint256 amountBorrowed = borrowToken0 ? amount0 : amount1;

        uint256 amountRepay;
        uint256 amountOut;
        {
            (uint112 r0B, uint112 r1B,) = IUniswapV2Pair(borrowPair).getReserves();
            (uint112 r0O, uint112 r1O,) = IUniswapV2Pair(otherPair).getReserves();
            // Note: `borrowPair` has NOT updated reserves yet during the flash-swap callback.
            (amountRepay, amountOut) = _quote(r0B, r1B, r0O, r1O, borrowToken0, amountBorrowed);
            uint256 requiredOut = amountRepay + minProfit;
            if (amountOut < requiredOut) revert NotProfitable(amountOut, requiredOut);
        }

        address tokenBorrow = borrowToken0 ? IUniswapV2Pair(borrowPair).token0() : IUniswapV2Pair(borrowPair).token1();
        address tokenProfit = borrowToken0 ? IUniswapV2Pair(borrowPair).token1() : IUniswapV2Pair(borrowPair).token0();

        _safeTransfer(tokenBorrow, otherPair, amountBorrowed);
        if (borrowToken0) {
            IUniswapV2Pair(otherPair).swap(0, amountOut, address(this), "");
        } else {
            IUniswapV2Pair(otherPair).swap(amountOut, 0, address(this), "");
        }

        _safeTransfer(tokenProfit, borrowPair, amountRepay);

        uint256 profit = amountOut - amountRepay;
        if (profit > 0) {
            _safeTransfer(tokenProfit, owner, profit);
        }

        emit FlashArbExecuted(borrowPair, otherPair, tokenProfit, amountBorrowed, amountRepay, profit);
    }

    function withdraw(address token, uint256 amount) external onlyOwner {
        _safeTransfer(token, owner, amount);
    }

    function _quote(uint112 r0B, uint112 r1B, uint112 r0O, uint112 r1O, bool borrowToken0, uint256 amountBorrow)
        private
        pure
        returns (uint256 amountRepay, uint256 amountOut)
    {
        if (borrowToken0) {
            if (amountBorrow >= r0B) revert InsufficientBorrowLiquidity();
            amountRepay = ArbMath.getAmountIn(amountBorrow, r1B, r0B);
            amountOut = ArbMath.getAmountOut(amountBorrow, r0O, r1O);
        } else {
            if (amountBorrow >= r1B) revert InsufficientBorrowLiquidity();
            amountRepay = ArbMath.getAmountIn(amountBorrow, r0B, r1B);
            amountOut = ArbMath.getAmountOut(amountBorrow, r1O, r0O);
        }
    }

    function _safeTransfer(address token, address to, uint256 value) private {
        if (!IERC20Minimal(token).transfer(to, value)) revert TransferFailed();
    }
}
