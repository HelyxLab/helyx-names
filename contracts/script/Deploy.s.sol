// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {GL1Names} from "../src/GL1Names.sol";

/// Preços anuais e remetente devem ser configurados explicitamente antes da simulação.
contract Deploy is Script {
    function run() external {
        require(block.chainid == 29, "Deploy: expected Genesis L1 chain ID 29");
        string memory namespace = vm.envString("TLD");
        require(keccak256(bytes(namespace)) == keccak256(bytes(".gl1")), "Deploy: TLD must be .gl1");

        uint256 p3 = vm.envUint("PRICE_3");
        uint256 p4 = vm.envUint("PRICE_4");
        uint256 p5 = vm.envUint("PRICE_5");
        require(p3 > 0 && p4 > 0 && p5 > 0, "Deploy: annual prices must be positive native L1 wei");
        require(
            p3 <= type(uint256).max / 10 && p4 <= type(uint256).max / 10 && p5 <= type(uint256).max / 10,
            "Deploy: prices overflow the maximum 10-year purchase"
        );

        address deployer = vm.envAddress("DEPLOYER");
        require(deployer != address(0), "Deploy: DEPLOYER must be nonzero");
        require(msg.sender == deployer, "Deploy: --sender must match DEPLOYER");

        console.log("Chain ID:", block.chainid);
        console.log("Namespace:", namespace);
        console.log("Initial administrator:", deployer);
        console.log("3-character annual price (native L1 wei):", p3);
        console.log("4-character annual price (native L1 wei):", p4);
        console.log("5+-character annual price (native L1 wei):", p5);

        vm.startBroadcast(deployer);
        // O contrato adiciona o ponto ao gerar metadados.
        GL1Names registry = new GL1Names("gl1", p3, p4, p5);
        vm.stopBroadcast();

        require(registry.owner() == deployer, "Deploy: unexpected initial administrator");
        console.log("GL1Names:", address(registry));
    }
}
