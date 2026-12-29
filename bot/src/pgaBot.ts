import { encodeFunctionData, type Address, type Hex } from "viem";
import {
  formatGweiShort,
  getTxPoolContent,
  loadArtifact,
  makePublicClient,
  makeWalletClient,
  sleep,
  type DeployedLab,
} from "./config.js";
import {
  bumpGasPrice,
  computeMaxGasPrice,
  computeOptimalArb,
  getAmountOut,
} from "./math.js";

export interface BidLogEntry {
  seq: number;
  elapsedMs: number;
  bot: string;
  action: "INITIAL" | "REPLACE" | "FOLD" | "CANCEL" | "SKIP";
  nonce: number;
  gasPriceWei: bigint;
  reason: string;
}

export interface BotConfig {
  name: string;
  privateKey: Hex;
  executor: Address;
  lab: DeployedLab;
  rpcUrl: string;
  startGasPrice: bigint;
  maxProfitSharePct: bigint;
  bumpPct: bigint;
  latencyMs: number;
  windowMs: number;
  useEarlyCheck: boolean;
  allIn: boolean;
  cancelOnFold: boolean;
  startEpochMs: number;
  log: (entry: Omit<BidLogEntry, "seq" | "elapsedMs">) => void;
}

export interface BotResult {
  name: string;
  address: Address;
  executor: Address;
  nonce: number;
  finalHash: Hex | null;
  finalGasPrice: bigint;
  gMax: bigint;
  estimatedGas: bigint;
  expectedProfitUsdc: bigint;
  grossProfitWei: bigint;
  bidsSent: number;
  folded: boolean;
  cancelled: boolean;
  useEarlyCheck: boolean;
}

export async function runPgaBot(cfg: BotConfig): Promise<BotResult> {
  const pub = makePublicClient(cfg.rpcUrl);
  const wallet = makeWalletClient(cfg.privateKey, cfg.rpcUrl);
  const myAddr = wallet.account.address;

  const pairArt = loadArtifact("MockUniswapV2Pair.sol", "MockUniswapV2Pair");
  const execArt = loadArtifact("FlashArbExecutor.sol", "FlashArbExecutor");

  // Read live reserves from both pools (state right after victim swap).
  const [r0A, r1A] = (await pub.readContract({
    address: cfg.lab.poolA,
    abi: pairArt.abi,
    functionName: "getReserves",
  })) as [bigint, bigint, number];
  const [r0B, r1B] = (await pub.readContract({
    address: cfg.lab.poolB,
    abi: pairArt.abi,
    functionName: "getReserves",
  })) as [bigint, bigint, number];

  // Compute optimal USDC-profit arb (poolA vs poolB).
  const arb = computeOptimalArb(r1A, r0A, r1B, r0B);
  const nonce = await pub.getTransactionCount({ address: myAddr, blockTag: "latest" });

  if (arb.expectedProfit === 0n || arb.optimalAmountIn === 0n) {
    cfg.log({
      bot: cfg.name,
      action: "SKIP",
      nonce,
      gasPriceWei: 0n,
      reason: "no profitable spread",
    });
    return {
      name: cfg.name,
      address: myAddr,
      executor: cfg.executor,
      nonce,
      finalHash: null,
      finalGasPrice: 0n,
      gMax: 0n,
      estimatedGas: 0n,
      expectedProfitUsdc: 0n,
      grossProfitWei: 0n,
      bidsSent: 0,
      folded: false,
      cancelled: false,
      useEarlyCheck: cfg.useEarlyCheck,
    };
  }

  const borrowPair = arb.buyOnPool1 ? cfg.lab.poolA : cfg.lab.poolB;
  const otherPair = arb.buyOnPool1 ? cfg.lab.poolB : cfg.lab.poolA;
  const borrowReserveIn = arb.buyOnPool1 ? r1A : r1B;
  const borrowReserveOut = arb.buyOnPool1 ? r0A : r0B;
  const wethBorrow = getAmountOut(arb.optimalAmountIn, borrowReserveIn, borrowReserveOut);

  const fnName = cfg.useEarlyCheck ? "executeArb" : "executeArbLateCheck";
  const calldata = encodeFunctionData({
    abi: execArt.abi,
    functionName: fnName,
    args: [borrowPair, otherPair, true, wethBorrow, 1n],
  });

  // Dry-run gas estimation (exact cost of the winning path).
  const estimatedGas = await pub.estimateGas({
    account: myAddr,
    to: cfg.executor,
    data: calldata,
  });
  // Add buffer so tx never hits OOG during minor variations.
  const gasLimit = estimatedGas + 50_000n;

  // Convert 6-dec USDC profit into 18-dec ETH wei using unaffected poolB spot price.
  const grossProfitWei = (arb.expectedProfit * r0B) / r1B;
  const gMax = computeMaxGasPrice(grossProfitWei, estimatedGas, cfg.maxProfitSharePct);

  // Initial network latency before seeing the victim tx & submitting first bid.
  await sleep(cfg.latencyMs);

  let myGasPrice = cfg.allIn ? gMax : cfg.startGasPrice;
  if (myGasPrice > gMax) myGasPrice = gMax;

  let finalHash: Hex = await wallet.sendTransaction({
    to: cfg.executor,
    data: calldata,
    nonce,
    gas: gasLimit,
    gasPrice: myGasPrice,
    type: "legacy",
  });
  let bidsSent = 1;
  let folded = false;
  let cancelled = false;

  cfg.log({
    bot: cfg.name,
    action: "INITIAL",
    nonce,
    gasPriceWei: myGasPrice,
    reason: cfg.allIn
      ? `all-in @ ${cfg.maxProfitSharePct}% of break-even (gMax=${formatGweiShort(gMax)})`
      : `opening bid (gMax=${formatGweiShort(gMax)})`,
  });

  // Reactive PGA loop: watch pending txpool until block closes.
  const deadline = cfg.startEpochMs + cfg.windowMs;
  const myAddrLower = myAddr.toLowerCase();

  while (Date.now() < deadline) {
    await sleep(cfg.latencyMs);

    const pool = await getTxPoolContent(pub);
    let highestCompetitorGas = 0n;
    let competitorAddr = "";

    for (const [from, byNonce] of Object.entries(pool.pending)) {
      if (from.toLowerCase() === myAddrLower) continue;
      for (const tx of Object.values(byNonce)) {
        // Ignore self-cancel transactions (to === from).
        if (tx.to && tx.to.toLowerCase() === from.toLowerCase()) continue;
        const gpHex = tx.gasPrice ?? tx.maxPriorityFeePerGas ?? "0x0";
        const gp = BigInt(gpHex);
        if (gp > highestCompetitorGas) {
          highestCompetitorGas = gp;
          competitorAddr = from.slice(0, 8);
        }
      }
    }

    // Only react if a competitor matched or beat our current bid.
    if (highestCompetitorGas < myGasPrice) {
      continue;
    }

    // If we're already at or above gMax and all-in, stop.
    const nextBid = bumpGasPrice(highestCompetitorGas, cfg.bumpPct);
    if (nextBid > gMax) {
      folded = true;
      cfg.log({
        bot: cfg.name,
        action: "FOLD",
        nonce,
        gasPriceWei: myGasPrice,
        reason: `next ${formatGweiShort(nextBid)} > gMax ${formatGweiShort(gMax)} vs ${competitorAddr}`,
      });

      // Smart all-pay auction defense: replace with 0-ETH self-transfer (21k gas)
      // ONLY if we need to bump >= 10% and it stays cheaper than letting an arb revert run.
      if (cfg.cancelOnFold) {
        const cancelGasPrice = bumpGasPrice(myGasPrice, cfg.bumpPct);
        const estRevertGas = cfg.useEarlyCheck ? 35_000n : 90_000n;
        const cancelCost = 21_000n * cancelGasPrice;
        const revertCost = estRevertGas * myGasPrice;
        if (cancelCost < revertCost) {
          try {
            finalHash = await wallet.sendTransaction({
              to: myAddr,
              value: 0n,
              nonce,
              gas: 21_000n,
              gasPrice: cancelGasPrice,
              type: "legacy",
            });
            myGasPrice = cancelGasPrice;
            cancelled = true;
            bidsSent++;
            cfg.log({
              bot: cfg.name,
              action: "CANCEL",
              nonce,
              gasPriceWei: cancelGasPrice,
              reason: `self-cancel cheaper than revert (21k vs ~${estRevertGas} gas)`,
            });
          } catch {
            // Anvil may reject cancel if pool already finalized/replaced.
          }
        }
      }
      break;
    }

    // Replace our pending tx using the exact SAME nonce and +bumpPct gasPrice.
    try {
      finalHash = await wallet.sendTransaction({
        to: cfg.executor,
        data: calldata,
        nonce,
        gas: gasLimit,
        gasPrice: nextBid,
        type: "legacy",
      });
      const prev = myGasPrice;
      myGasPrice = nextBid;
      bidsSent++;
      cfg.log({
        bot: cfg.name,
        action: "REPLACE",
        nonce,
        gasPriceWei: nextBid,
        reason: `${formatGweiShort(prev)} -> ${formatGweiShort(nextBid)} (+${cfg.bumpPct}% over ${competitorAddr})`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
      cfg.log({
        bot: cfg.name,
        action: "SKIP",
        nonce,
        gasPriceWei: myGasPrice,
        reason: `replace failed: ${msg.slice(0, 60)}`,
      });
      break;
    }
  }

  return {
    name: cfg.name,
    address: myAddr,
    executor: cfg.executor,
    nonce,
    finalHash,
    finalGasPrice: myGasPrice,
    gMax,
    estimatedGas,
    expectedProfitUsdc: arb.expectedProfit,
    grossProfitWei,
    bidsSent,
    folded,
    cancelled,
    useEarlyCheck: cfg.useEarlyCheck,
  };
}
