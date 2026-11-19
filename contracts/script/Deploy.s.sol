// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {GL1Names} from "../src/GL1Names.sol";

/// Preços padrão por ano (em L1): 3 letras = 750, 4 letras = 150, 5+ letras = 15. Ajuste via variáveis de ambiente (em wei).
contract Deploy is Script {
    function run() external {
        string memory tld = vm.envOr("TLD", string("gl1"));
        uint256 p3 = vm.envOr("PRICE_3", uint256(750 ether));
        uint256 p4 = vm.envOr("PRICE_4", uint256(150 ether));
        uint256 p5 = vm.envOr("PRICE_5", uint256(15 ether));

        vm.startBroadcast();
        GL1Names registry = new GL1Names(tld, p3, p4, p5);
        vm.stopBroadcast();

        console.log("GL1Names:", address(registry));
    }
}
