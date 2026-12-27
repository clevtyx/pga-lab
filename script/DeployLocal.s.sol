// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console2} from "forge-std/Script.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockUniswapV2Pair} from "../src/mocks/MockUniswapV2Pair.sol";
import {FlashArbExecutor} from "../src/FlashArbExecutor.sol";

/// @notice Deploys the local Mode A PGA lab environment to Anvil.
/// @dev Uses Anvil's default accounts #0 (deployer/victim), #1 (bot1), #2 (bot2).
contract DeployLocal is Script {
    // Anvil default public test addresses (never use these on mainnet).
    address internal constant BOT1 = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    address internal constant BOT2 = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC;

    uint256 internal constant INIT_WETH = 100e18;
    uint256 internal constant INIT_USDC = 300_000e6;

    function run() external {
        vm.startBroadcast();

        MockERC20 weth = new MockERC20("Wrapped Ether", "WETH", 18);
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6);

        MockUniswapV2Pair poolA = new MockUniswapV2Pair(address(weth), address(usdc));
        MockUniswapV2Pair poolB = new MockUniswapV2Pair(address(weth), address(usdc));

        weth.mint(msg.sender, INIT_WETH * 4);
        usdc.mint(msg.sender, INIT_USDC * 4);

        weth.approve(address(poolA), type(uint256).max);
        usdc.approve(address(poolA), type(uint256).max);
        weth.approve(address(poolB), type(uint256).max);
        usdc.approve(address(poolB), type(uint256).max);

        poolA.addLiquidity(INIT_WETH, INIT_USDC);
        poolB.addLiquidity(INIT_WETH, INIT_USDC);

        FlashArbExecutor bot1Exec = new FlashArbExecutor(BOT1);
        FlashArbExecutor bot2Exec = new FlashArbExecutor(BOT2);

        vm.stopBroadcast();

        console2.log("WETH:     ", address(weth));
        console2.log("USDC:     ", address(usdc));
        console2.log("PoolA:    ", address(poolA));
        console2.log("PoolB:    ", address(poolB));
        console2.log("Bot1Exec: ", address(bot1Exec));
        console2.log("Bot2Exec: ", address(bot2Exec));
    }
}
