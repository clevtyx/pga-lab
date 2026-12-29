// Exact BigInt port of src/libraries/ArbMath.sol (Uniswap V2 0.3% fee).

export const FEE_NUM = 997n;
export const FEE_DEN = 1000n;

export function sqrt(y: bigint): bigint {
  if (y > 3n) {
    let z = y;
    let x = y / 2n + 1n;
    while (x < z) {
      z = x;
      x = (y / x + x) / 2n;
    }
    return z;
  }
  return y !== 0n ? 1n : 0n;
}

export function getAmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n) return 0n;
  if (reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const amountInWithFee = amountIn * FEE_NUM;
  const numerator = amountInWithFee * reserveOut;
  const denominator = reserveIn * FEE_DEN + amountInWithFee;
  return numerator / denominator;
}

export function getAmountIn(amountOut: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountOut <= 0n) return 0n;
  if (reserveIn <= 0n || reserveOut <= amountOut) return 0n;
  const numerator = reserveIn * amountOut * FEE_DEN;
  const denominator = (reserveOut - amountOut) * FEE_NUM;
  return numerator / denominator + 1n;
}

interface OneWayArb {
  amountIn: bigint;
  profit: bigint;
}

function computeOneWay(x1: bigint, y1: bigint, x2: bigint, y2: bigint): OneWayArb {
  if (x1 === 0n || y1 === 0n || x2 === 0n || y2 === 0n) {
    return { amountIn: 0n, profit: 0n };
  }
  if (FEE_NUM * FEE_NUM * y1 * x2 <= FEE_DEN * FEE_DEN * x1 * y2) {
    return { amountIn: 0n, profit: 0n };
  }
  const rootKProduct = sqrt(x1 * y1) * sqrt(x2 * y2);
  const lhs = FEE_NUM * rootKProduct;
  const rhs = FEE_DEN * x1 * y2;
  if (lhs <= rhs) {
    return { amountIn: 0n, profit: 0n };
  }
  const numerator = FEE_DEN * (lhs - rhs);
  const denominator = FEE_NUM * (FEE_DEN * y2 + FEE_NUM * y1);
  const amountIn = numerator / denominator;
  if (amountIn === 0n) {
    return { amountIn: 0n, profit: 0n };
  }
  const midOut = getAmountOut(amountIn, x1, y1);
  if (midOut === 0n || midOut >= y2) {
    return { amountIn: 0n, profit: 0n };
  }
  const finalOut = getAmountOut(midOut, y2, x2);
  if (finalOut <= amountIn) {
    return { amountIn: 0n, profit: 0n };
  }
  return { amountIn, profit: finalOut - amountIn };
}

export interface OptimalArbResult {
  buyOnPool1: boolean;
  optimalAmountIn: bigint;
  expectedProfit: bigint;
}

/**
 * Computes optimal arbitrage input in token A and expected gross profit.
 * Pool 1 reserves: (rA1, rB1), Pool 2 reserves: (rA2, rB2).
 */
export function computeOptimalArb(
  rA1: bigint,
  rB1: bigint,
  rA2: bigint,
  rB2: bigint
): OptimalArbResult {
  const dir1 = computeOneWay(rA1, rB1, rA2, rB2);
  const dir2 = computeOneWay(rA2, rB2, rA1, rB1);
  if (dir1.profit >= dir2.profit) {
    return { buyOnPool1: true, optimalAmountIn: dir1.amountIn, expectedProfit: dir1.profit };
  }
  return { buyOnPool1: false, optimalAmountIn: dir2.amountIn, expectedProfit: dir2.profit };
}

/**
 * Flash Boys 2.0 minimum replacement bid increment: ceil(currentGasPrice * (100 + bumpPct) / 100).
 */
export function bumpGasPrice(currentGasPrice: bigint, bumpPct = 10n): bigint {
  const num = currentGasPrice * (100n + bumpPct);
  const bumped = (num + 99n) / 100n;
  return bumped > currentGasPrice ? bumped : currentGasPrice + 1n;
}

/**
 * Break-even gas price (wei/gas) = grossProfitWei * maxProfitSharePct / (100 * gasUsed).
 */
export function computeMaxGasPrice(
  grossProfitWei: bigint,
  gasUsed: bigint,
  maxProfitSharePct = 95n
): bigint {
  if (gasUsed <= 0n || grossProfitWei <= 0n) return 0n;
  return (grossProfitWei * maxProfitSharePct) / (100n * gasUsed);
}
