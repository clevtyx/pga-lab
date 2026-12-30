# pga

Local Uniswap V2 Priority Gas Auction (PGA) lab built with Foundry, TypeScript, and viem. Two bots compete over an atomic Flash Swap arbitrage by replacing the same nonce with `+10%` gas price bumps.

## Setup

```bash
git clone --recurse-submodules https://github.com/clevtyx/pga-lab.git
cd pga-lab

forge build
cd bot && npm install
```

## Run

Start Anvil in one terminal:

```bash
anvil --no-mining --order fees --block-base-fee-per-gas 0
```

Run a simulation from `bot/` in another terminal:

```bash
npm run sim:reactive   # start at 500 gwei, +10% bumps until one bot folds
npm run sim:all-in     # both bots jump straight to gMax
npm run sim:latency    # 30ms vs 220ms polling delay
npm run sim:gas        # earlyCheck vs lateCheck revert gas
```

Pass `--rpc <URL>` if Anvil is not on `http://127.0.0.1:8545`. The scripts use Anvil's default public accounts (`#0` deployer/victim, `#1` Bot1, `#2` Bot2).

## Check Balances

```bash
cast block-number --rpc-url http://127.0.0.1:8545
cast balance 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 --ether --rpc-url http://127.0.0.1:8545
cast balance 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC --ether --rpc-url http://127.0.0.1:8545
```

## Test

```bash
forge fmt --check
forge build --sizes
FOUNDRY_PROFILE=ci forge test -vv
cd bot && npm run typecheck
```

## Layout

- `src/` — mock ERC20 & Uniswap V2 pair, `ArbMath`, `SimpleArb`, `FlashArbExecutor`
- `test/PgaArb.t.sol` — math, fuzz, flash swap, access control, and revert-gas tests
- `bot/src/` — deployment, victim swap, math port, PGA bot, and runner

## Notes

- Re-run `forge build` after changing Solidity files so `bot/` picks up updated ABIs and bytecode from `out/`.
- Use local Anvil accounts only; never commit real keys.
