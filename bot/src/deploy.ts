import type { Address } from "viem";
import {
  ANVIL_KEYS,
  loadArtifact,
  makePublicClient,
  makeWalletClient,
  mineBlock,
  type DeployedLab,
} from "./config.js";
import { getAmountOut } from "./math.js";

export const INIT_WETH = 100n * 10n ** 18n;
export const INIT_USDC = 300_000n * 10n ** 6n;

export async function deployLab(rpcUrl: string): Promise<DeployedLab> {
  const pub = makePublicClient(rpcUrl);
  const deployer = makeWalletClient(ANVIL_KEYS.deployer, rpcUrl);
  const bot1 = makeWalletClient(ANVIL_KEYS.bot1, rpcUrl);
  const bot2 = makeWalletClient(ANVIL_KEYS.bot2, rpcUrl);

  const erc20Art = loadArtifact("MockERC20.sol", "MockERC20");
  const pairArt = loadArtifact("MockUniswapV2Pair.sol", "MockUniswapV2Pair");
  const execArt = loadArtifact("FlashArbExecutor.sol", "FlashArbExecutor");

  async function deployContract(
    artifact: { abi: typeof erc20Art.abi; bytecode: `0x${string}` },
    args: readonly unknown[]
  ): Promise<Address> {
    const hash = await deployer.deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      args: args as never[],
      gasPrice: 1_000_000_000n,
      type: "legacy",
    });
    await mineBlock(pub);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) throw new Error("Contract deploy missing address");
    return receipt.contractAddress;
  }

  // Deploy tokens
  const weth = await deployContract(erc20Art, ["Wrapped Ether", "WETH", 18]);
  const usdc = await deployContract(erc20Art, ["USD Coin", "USDC", 6]);

  // Deploy two identical Uniswap V2 mock pairs
  const poolA = await deployContract(pairArt, [weth, usdc]);
  const poolB = await deployContract(pairArt, [weth, usdc]);

  // Deploy FlashArbExecutor for each bot
  const bot1Exec = await deployContract(execArt, [bot1.account.address]);
  const bot2Exec = await deployContract(execArt, [bot2.account.address]);

  // Mint & seed balanced liquidity (1 WETH = 3,000 USDC on both pools)
  const MAX_UINT = (1n << 256n) - 1n;
  const setupCalls = [
    { address: weth, abi: erc20Art.abi, functionName: "mint", args: [deployer.account.address, INIT_WETH * 4n] },
    { address: usdc, abi: erc20Art.abi, functionName: "mint", args: [deployer.account.address, INIT_USDC * 4n] },
    { address: weth, abi: erc20Art.abi, functionName: "approve", args: [poolA, MAX_UINT] },
    { address: usdc, abi: erc20Art.abi, functionName: "approve", args: [poolA, MAX_UINT] },
    { address: weth, abi: erc20Art.abi, functionName: "approve", args: [poolB, MAX_UINT] },
    { address: usdc, abi: erc20Art.abi, functionName: "approve", args: [poolB, MAX_UINT] },
  ] as const;

  let nonce = await pub.getTransactionCount({ address: deployer.account.address });
  for (const call of setupCalls) {
    await deployer.writeContract({
      address: call.address,
      abi: call.abi,
      functionName: call.functionName,
      args: call.args as never,
      nonce: nonce++,
      gasPrice: 1_000_000_000n,
      type: "legacy",
    });
  }
  await mineBlock(pub);

  // Add liquidity to both pools
  await deployer.writeContract({
    address: poolA,
    abi: pairArt.abi,
    functionName: "addLiquidity",
    args: [INIT_WETH, INIT_USDC],
    nonce: nonce++,
    gasPrice: 1_000_000_000n,
    type: "legacy",
  });
  await deployer.writeContract({
    address: poolB,
    abi: pairArt.abi,
    functionName: "addLiquidity",
    args: [INIT_WETH, INIT_USDC],
    nonce: nonce++,
    gasPrice: 1_000_000_000n,
    type: "legacy",
  });
  await mineBlock(pub);

  return { weth, usdc, poolA, poolB, bot1Exec, bot2Exec };
}

/**
 * Victim sells `wethAmount` into poolA, making WETH cheaper on poolA vs poolB.
 * Mines the victim transaction so the spread is live before bots enter the PGA.
 */
export async function triggerVictimSwap(
  rpcUrl: string,
  lab: DeployedLab,
  wethAmount: bigint
): Promise<{ usdcOut: bigint; txHash: `0x${string}` }> {
  const pub = makePublicClient(rpcUrl);
  const victim = makeWalletClient(ANVIL_KEYS.deployer, rpcUrl);

  const erc20Art = loadArtifact("MockERC20.sol", "MockERC20");
  const pairArt = loadArtifact("MockUniswapV2Pair.sol", "MockUniswapV2Pair");

  const [r0, r1] = (await pub.readContract({
    address: lab.poolA,
    abi: pairArt.abi,
    functionName: "getReserves",
  })) as [bigint, bigint, number];

  const usdcOut = getAmountOut(wethAmount, r0, r1);
  let nonce = await pub.getTransactionCount({ address: victim.account.address });

  await victim.writeContract({
    address: lab.weth,
    abi: erc20Art.abi,
    functionName: "transfer",
    args: [lab.poolA, wethAmount],
    nonce: nonce++,
    gasPrice: 1_000_000_000n,
    type: "legacy",
  });
  const swapHash = await victim.writeContract({
    address: lab.poolA,
    abi: pairArt.abi,
    functionName: "swap",
    args: [0n, usdcOut, victim.account.address, "0x"],
    nonce: nonce++,
    gasPrice: 1_000_000_000n,
    type: "legacy",
  });

  await mineBlock(pub);
  await pub.waitForTransactionReceipt({ hash: swapHash });

  return { usdcOut, txHash: swapHash };
}
