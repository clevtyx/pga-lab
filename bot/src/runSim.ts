import { privateKeyToAccount } from "viem/accounts";
import {
  ANVIL_KEYS,
  formatGweiShort,
  formatUnitsShort,
  getTxPoolContent,
  loadArtifact,
  makePublicClient,
  mineBlock,
} from "./config.js";
import { deployLab, triggerVictimSwap } from "./deploy.js";
import { runPgaBot, type BidLogEntry, type BotResult } from "./pgaBot.js";

type SimMode = "reactive" | "all-in" | "latency" | "gas-advantage";

function parseMode(): SimMode {
  const idx = process.argv.indexOf("--mode");
  const raw = idx >= 0 ? process.argv[idx + 1] : "reactive";
  if (raw === "reactive" || raw === "all-in" || raw === "latency" || raw === "gas-advantage") {
    return raw;
  }
  throw new Error(`Unknown --mode "${raw}". Use: reactive | all-in | latency | gas-advantage`);
}

async function ensureAnvilRunning(rpcUrl: string): Promise<void> {
  const pub = makePublicClient(rpcUrl);
  try {
    await pub.getChainId();
  } catch {
    throw new Error(
      `Anvil is not running at ${rpcUrl}.\n` +
        `Start it first in another terminal:\n` +
        `  anvil --no-mining --order fees --block-base-fee-per-gas 0`
    );
  }
}

async function main() {
  const mode = parseMode();
  const rpcIdx = process.argv.indexOf("--rpc");
  const explicitRpc = rpcIdx >= 0 ? process.argv[rpcIdx + 1] : undefined;
  const rpcUrl = explicitRpc ?? process.env.ANVIL_RPC_URL ?? "http://127.0.0.1:8545";

  console.log(`\n=== Flash Boys 2.0 PGA Lab (mode: ${mode}) ===`);
  console.log(`Connecting to Anvil at ${rpcUrl}...`);

  await ensureAnvilRunning(rpcUrl);

  // Deploy arena (WETH, USDC, PoolA, PoolB, Bot1Exec, Bot2Exec)
  const lab = await deployLab(rpcUrl);
    console.log("Deployed arena:");
    console.log(`  WETH     : ${lab.weth}`);
    console.log(`  USDC     : ${lab.usdc}`);
    console.log(`  PoolA    : ${lab.poolA}`);
    console.log(`  PoolB    : ${lab.poolB}`);
    console.log(`  Bot1Exec : ${lab.bot1Exec}`);
    console.log(`  Bot2Exec : ${lab.bot2Exec}`);

    // Victim sells 20 WETH into PoolA -> creates ~4,392 USDC arbitrage spread
    const victimWeth = 20n * 10n ** 18n;
    const victimRes = await triggerVictimSwap(rpcUrl, lab, victimWeth);
    console.log(
      `\nVictim swapped 20.00 WETH -> ${formatUnitsShort(victimRes.usdcOut, 6)} USDC on PoolA`
    );

    // Configure both competing bots per Flash Boys 2.0 scenario
    const startEpochMs = Date.now();
    let seq = 0;

    const record = (entry: Omit<BidLogEntry, "seq" | "elapsedMs">) => {
      const full: BidLogEntry = {
        seq: ++seq,
        elapsedMs: Date.now() - startEpochMs,
        ...entry,
      };
      const t = `${full.elapsedMs.toString().padStart(4, " ")}ms`;
      const action = full.action.padEnd(7, " ");
      const gp = formatGweiShort(full.gasPriceWei).padStart(14, " ");
      console.log(`  [${t}] ${full.bot} | ${action} | ${gp} | ${full.reason}`);
    };

    const gwei = (n: bigint) => n * 1_000_000_000n;

    const base = {
      lab,
      rpcUrl,
      bumpPct: 10n,
      windowMs: 2500,
      startEpochMs,
      log: record,
    };

    const modePresets: Record<
      SimMode,
      [Parameters<typeof runPgaBot>[0], Parameters<typeof runPgaBot>[0]]
    > = {
      reactive: [
        {
          ...base,
          name: "Bot1",
          privateKey: ANVIL_KEYS.bot1,
          executor: lab.bot1Exec,
          startGasPrice: gwei(500n),
          maxProfitSharePct: 95n,
          latencyMs: 50,
          useEarlyCheck: true,
          allIn: false,
          cancelOnFold: false,
        },
        {
          ...base,
          name: "Bot2",
          privateKey: ANVIL_KEYS.bot2,
          executor: lab.bot2Exec,
          startGasPrice: gwei(500n),
          maxProfitSharePct: 90n,
          latencyMs: 65,
          useEarlyCheck: true,
          allIn: false,
          cancelOnFold: false,
        },
      ],
      "all-in": [
        {
          ...base,
          name: "Bot1",
          privateKey: ANVIL_KEYS.bot1,
          executor: lab.bot1Exec,
          startGasPrice: gwei(500n),
          maxProfitSharePct: 99n,
          latencyMs: 30,
          useEarlyCheck: true,
          allIn: true,
          cancelOnFold: false,
        },
        {
          ...base,
          name: "Bot2",
          privateKey: ANVIL_KEYS.bot2,
          executor: lab.bot2Exec,
          startGasPrice: gwei(500n),
          maxProfitSharePct: 98n,
          latencyMs: 30,
          useEarlyCheck: true,
          allIn: true,
          cancelOnFold: false,
        },
      ],
      latency: [
        {
          ...base,
          name: "Bot1(fast)",
          privateKey: ANVIL_KEYS.bot1,
          executor: lab.bot1Exec,
          startGasPrice: gwei(500n),
          maxProfitSharePct: 95n,
          latencyMs: 30,
          useEarlyCheck: true,
          allIn: false,
          cancelOnFold: false,
        },
        {
          ...base,
          name: "Bot2(slow)",
          privateKey: ANVIL_KEYS.bot2,
          executor: lab.bot2Exec,
          startGasPrice: gwei(500n),
          maxProfitSharePct: 95n,
          latencyMs: 220,
          useEarlyCheck: true,
          allIn: false,
          cancelOnFold: false,
        },
      ],
      "gas-advantage": [
        {
          ...base,
          name: "Bot1(early)",
          privateKey: ANVIL_KEYS.bot1,
          executor: lab.bot1Exec,
          startGasPrice: gwei(1000n),
          maxProfitSharePct: 95n,
          latencyMs: 50,
          useEarlyCheck: true,
          allIn: false,
          cancelOnFold: false,
        },
        {
          ...base,
          name: "Bot2(late) ",
          privateKey: ANVIL_KEYS.bot2,
          executor: lab.bot2Exec,
          startGasPrice: gwei(1000n),
          maxProfitSharePct: 90n,
          latencyMs: 60,
          useEarlyCheck: false,
          allIn: false,
          cancelOnFold: false,
        },
      ],
    };

    const [bot1Cfg, bot2Cfg] = modePresets[mode];

    const erc20Art = loadArtifact("MockERC20.sol", "MockERC20");
    const pub = makePublicClient(rpcUrl);

    // Snapshot USDC balances before PGA so repeated runs on a live Anvil report per-round profit.
    const usdcBeforeByExec = new Map<string, bigint>();
    for (const cfg of [bot1Cfg, bot2Cfg]) {
      const ownerBal = (await pub.readContract({
        address: lab.usdc,
        abi: erc20Art.abi,
        functionName: "balanceOf",
        args: [privateKeyToAccount(cfg.privateKey).address],
      })) as bigint;
      usdcBeforeByExec.set(cfg.executor.toLowerCase(), ownerBal);
    }

    console.log("\n--- Live PGA Mempool Bidding War ---");
    const results: BotResult[] = await Promise.all([runPgaBot(bot1Cfg), runPgaBot(bot2Cfg)]);

    // Snapshot mempool ordering right before mining
    const pool = await getTxPoolContent(pub);
    console.log("\n--- Mempool Order Before evm_mine ---");
    const pendingList: { from: string; gasPrice: bigint; nonce: string }[] = [];
    for (const [from, byNonce] of Object.entries(pool.pending)) {
      for (const [n, tx] of Object.entries(byNonce)) {
        pendingList.push({
          from,
          gasPrice: BigInt(tx.gasPrice ?? tx.maxPriorityFeePerGas ?? "0x0"),
          nonce: n,
        });
      }
    }
    pendingList.sort((a, b) => (b.gasPrice > a.gasPrice ? 1 : b.gasPrice < a.gasPrice ? -1 : 0));
    pendingList.forEach((p, idx) => {
      const tag = results.find((r) => r.address.toLowerCase() === p.from.toLowerCase())?.name ?? p.from;
      console.log(`  #${idx + 1} ${tag.padEnd(11, " ")} nonce=${p.nonce} gasPrice=${formatGweiShort(p.gasPrice)}`);
    });

    // Close block!
    await mineBlock(pub);

    // Post-block Flash Boys 2.0 accounting
    console.log("\n--- Block Mined: PGA Settlement Report ---");

    let totalMinerFeesWei = 0n;
    let totalGrossProfitWei = 0n;
    let totalLoserGasWei = 0n;

    for (const res of results) {
      if (!res.finalHash) {
        console.log(`  ${res.name}: skipped`);
        continue;
      }
      const receipt = await pub.getTransactionReceipt({ hash: res.finalHash });
      const usdcAfter = (await pub.readContract({
        address: lab.usdc,
        abi: erc20Art.abi,
        functionName: "balanceOf",
        args: [res.address],
      })) as bigint;
      const usdcBefore = usdcBeforeByExec.get(res.executor.toLowerCase()) ?? 0n;
      const usdcBal = usdcAfter - usdcBefore;

      const gasFeeWei = receipt.gasUsed * receipt.effectiveGasPrice;
      totalMinerFeesWei += gasFeeWei;

      const grossWei = receipt.status === "success" && usdcBal > 0n ? res.grossProfitWei : 0n;
      totalGrossProfitWei += grossWei;
      if (receipt.status === "reverted") {
        totalLoserGasWei += gasFeeWei;
      }

      const netWei = grossWei - gasFeeWei;
      const outcome =
        receipt.status === "success"
          ? usdcBal > 0n
            ? "WINNER"
            : "CANCELLED"
          : "REVERTED (ALL-PAY)";

      console.log(
        [
          `  ${res.name} [${outcome}]`,
          `    txIndex=${receipt.transactionIndex} | bids=${res.bidsSent} | gasUsed=${receipt.gasUsed.toString()} | gasPrice=${formatGweiShort(receipt.effectiveGasPrice)}`,
          `    grossProfit=${formatUnitsShort(usdcBal, 6)} USDC (~${formatUnitsShort(grossWei, 18, 4)} ETH)`,
          `    gasFeePaid =${formatUnitsShort(gasFeeWei, 18, 4)} ETH`,
          `    netProfit  =${formatUnitsShort(netWei, 18, 4)} ETH`,
        ].join("\n")
      );
    }

    if (totalGrossProfitWei > 0n) {
      const minerSharePct = (totalMinerFeesWei * 10000n) / totalGrossProfitWei;
      const winnerNetWei = totalGrossProfitWei - totalMinerFeesWei + totalLoserGasWei;
      const winnerSharePct = (winnerNetWei * 10000n) / totalGrossProfitWei;
      console.log("\n--- MEV Split (Flash Boys 2.0 Metric) ---");
      console.log(`  Total Gross MEV    : ${formatUnitsShort(totalGrossProfitWei, 18, 4)} ETH`);
      console.log(`  Miner Fees (Total) : ${formatUnitsShort(totalMinerFeesWei, 18, 4)} ETH (${(Number(minerSharePct) / 100).toFixed(2)}% of MEV)`);
      console.log(`  Loser Burned Gas   : ${formatUnitsShort(totalLoserGasWei, 18, 4)} ETH (all-pay deadweight)`);
      console.log(`  Winner Net Profit  : ${formatUnitsShort(winnerNetWei, 18, 4)} ETH (${(Number(winnerSharePct) / 100).toFixed(2)}% of MEV)`);
    }
    console.log("");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
