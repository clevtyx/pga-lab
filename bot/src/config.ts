import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "../..");
export const OUT_DIR = resolve(REPO_ROOT, "out");

export const RPC_URL = process.env.ANVIL_RPC_URL ?? "http://127.0.0.1:8545";

export const anvilLocal = defineChain({
  id: 31337,
  name: "Anvil PGA Lab",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: { http: [RPC_URL] },
  },
});

// Anvil's default PUBLIC test private keys (NEVER use on mainnet/real networks).
export const ANVIL_KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex, // #0 (also victim)
  bot1: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex, // #1
  bot2: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex, // #2
} as const;

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
}

export function loadArtifact(solFile: string, contractName: string): Artifact {
  const path = resolve(OUT_DIR, solFile, `${contractName}.json`);
  const raw = JSON.parse(readFileSync(path, "utf8")) as {
    abi: Abi;
    bytecode: { object: string };
  };
  const object = raw.bytecode.object;
  return {
    abi: raw.abi,
    bytecode: (object.startsWith("0x") ? object : `0x${object}`) as Hex,
  };
}

export interface DeployedLab {
  weth: Address;
  usdc: Address;
  poolA: Address;
  poolB: Address;
  bot1Exec: Address;
  bot2Exec: Address;
}

export function makePublicClient(rpcUrl = RPC_URL) {
  return createPublicClient({
    chain: anvilLocal,
    transport: http(rpcUrl),
  });
}

export function makeWalletClient(privateKey: Hex, rpcUrl = RPC_URL) {
  const account = privateKeyToAccount(privateKey);
  return createWalletClient({
    account,
    chain: anvilLocal,
    transport: http(rpcUrl),
  });
}

export interface TxPoolTx {
  from: string;
  to: string | null;
  nonce: Hex;
  gasPrice?: Hex;
  maxFeePerGas?: Hex;
  maxPriorityFeePerGas?: Hex;
  hash: Hex;
}

export interface TxPoolContent {
  pending: Record<string, Record<string, TxPoolTx>>;
  queued: Record<string, Record<string, TxPoolTx>>;
}

export async function getTxPoolContent(
  publicClient: ReturnType<typeof makePublicClient>
): Promise<TxPoolContent> {
  return (await publicClient.request({
    method: "txpool_content" as never,
  })) as TxPoolContent;
}

export async function mineBlock(publicClient: ReturnType<typeof makePublicClient>): Promise<void> {
  await publicClient.request({ method: "evm_mine" as never });
}

export function formatGweiShort(wei: bigint): string {
  const whole = wei / 1_000_000_000n;
  const frac = ((wei % 1_000_000_000n) * 100n) / 1_000_000_000n;
  return `${whole}.${frac.toString().padStart(2, "0")} gwei`;
}

export function formatUnitsShort(value: bigint, decimals: number, dp = 2): string {
  const base = 10n ** BigInt(decimals);
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  const whole = abs / base;
  const fracBase = 10n ** BigInt(dp);
  const frac = ((abs % base) * fracBase) / base;
  return `${sign}${whole}.${frac.toString().padStart(dp, "0")}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
