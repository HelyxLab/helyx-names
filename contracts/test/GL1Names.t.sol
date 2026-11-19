// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {GL1Names} from "../src/GL1Names.sol";

contract GL1NamesTest is Test {
    GL1Names names;

    address owner = address(0xA11CE);
    address alice = address(0xA1);
    address bob = address(0xB0B);
    address carol = address(0xC0);

    uint256 constant P3 = 150 ether;
    uint256 constant P4 = 50 ether;
    uint256 constant P5 = 10 ether;
    uint256 constant YEAR = 365 days;
    uint256 constant GRACE = 30 days;

    function setUp() public {
        vm.prank(owner);
        names = new GL1Names("gl1", P3, P4, P5);
        vm.deal(alice, 1000 ether);
        vm.deal(bob, 1000 ether);
    }

    function _registerAlice() internal returns (uint256 id) {
        vm.prank(alice);
        id = names.register{value: P5}("alice", 1);
    }

    // ------------------------------------------------------------ registro
    function test_Register() public {
        uint256 id = _registerAlice();
        assertEq(names.ownerOf(id), alice);
        assertEq(names.resolve("alice"), alice);
        assertEq(uint256(names.expiries(id)), block.timestamp + YEAR);
        assertEq(names.nameOf(id), "alice");
        assertFalse(names.available("alice"));
    }

    function test_PriceByLength() public view {
        assertEq(names.rentPrice("abc", 1), P3);
        assertEq(names.rentPrice("abcd", 1), P4);
        assertEq(names.rentPrice("abcde", 1), P5);
        assertEq(names.rentPrice("abcdefgh", 2), P5 * 2);
    }

    function test_RevertInvalidNames() public {
        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P3}("ab", 1); // curto demais

        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}("Alice", 1); // maiúscula

        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}("-alice", 1);

        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}("alice-", 1);

        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}("al_ice", 1);

        bytes memory b = new bytes(64);
        for (uint256 i = 0; i < 64; i++) b[i] = "a";
        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}(string(b), 1); // longo demais
        vm.stopPrank();
    }

    function test_ValidNamesWithHyphenAndDigits() public {
        vm.prank(alice);
        names.register{value: P5}("my-name-1", 1);
        assertEq(names.resolve("my-name-1"), alice);
    }

    function test_RevertDuplicate() public {
        _registerAlice();
        vm.prank(bob);
        vm.expectRevert(GL1Names.NameNotAvailable.selector);
        names.register{value: P5}("alice", 1);
    }

    function test_RevertInsufficientPayment() public {
        vm.prank(alice);
        vm.expectRevert(GL1Names.InsufficientPayment.selector);
        names.register{value: P5 - 1}("alice", 1);
    }

    function test_RevertBadDuration() public {
        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.register{value: P5}("alice", 0);
        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.register{value: P5 * 11}("alice", 11);
        vm.stopPrank();
    }

    function test_RefundsExcess() public {
        uint256 before = alice.balance;
        vm.prank(alice);
        names.register{value: P5 + 5 ether}("alice", 1);
        assertEq(alice.balance, before - P5);
        assertEq(address(names).balance, P5);
    }

    // ------------------------------------------------------------ expiração e renovação
    function test_ExpiredResolvesToZeroAndGrace() public {
        uint256 id = _registerAlice();
        uint256 exp = names.expiries(id);

        vm.warp(exp + 1);
        assertEq(names.resolve("alice"), address(0));
        assertFalse(names.available("alice")); // ainda em carência

        vm.warp(exp + GRACE + 1);
        assertTrue(names.available("alice"));
    }

    function test_ReRegisterAfterGrace() public {
        uint256 id = _registerAlice();
        vm.warp(names.expiries(id) + GRACE + 1);

        vm.prank(bob);
        names.register{value: P5}("alice", 1);

        assertEq(names.ownerOf(id), bob);
        assertEq(names.resolve("alice"), bob);
        assertEq(uint256(names.expiries(id)), block.timestamp + YEAR);
    }

    function test_RenewExtendsFromCurrentExpiry() public {
        uint256 id = _registerAlice();
        uint256 exp = names.expiries(id);

        vm.warp(exp + 1 days); // dentro da carência
        vm.prank(bob); // qualquer um pode pagar a renovação
        names.renew{value: P5}("alice", 1);

        assertEq(uint256(names.expiries(id)), exp + YEAR);
        assertEq(names.ownerOf(id), alice);
    }

    function test_RevertRenewAfterGrace() public {
        uint256 id = _registerAlice();
        vm.warp(names.expiries(id) + GRACE + 1);
        vm.prank(alice);
        vm.expectRevert(GL1Names.NameNotRenewable.selector);
        names.renew{value: P5}("alice", 1);
    }

    function test_RenewCappedAtMaxYears() public {
        _registerAlice(); // expira em +1 ano
        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.renew{value: P5 * 10}("alice", 10); // +11 anos no total
        names.renew{value: P5 * 9}("alice", 9); // exatamente 10 anos
        vm.stopPrank();
    }

    // ------------------------------------------------------------ resolução
    function test_SetAddrOnlyOwner() public {
        _registerAlice();

        vm.prank(alice);
        names.setAddr("alice", carol);
        assertEq(names.resolve("alice"), carol);

        vm.prank(bob);
        vm.expectRevert(GL1Names.NotAuthorized.selector);
        names.setAddr("alice", bob);
    }

    function test_SetAddrRevertsWhenExpired() public {
        uint256 id = _registerAlice();
        vm.warp(names.expiries(id) + 1);
        vm.prank(alice);
        vm.expectRevert(GL1Names.NameExpired.selector);
        names.setAddr("alice", carol);
    }

    function test_TransferResetsResolution() public {
        uint256 id = _registerAlice();
        vm.prank(alice);
        names.setAddr("alice", carol);
        assertEq(names.resolve("alice"), carol);

        vm.prank(alice);
        names.transferFrom(alice, bob, id);

        assertEq(names.ownerOf(id), bob);
        assertEq(names.resolve("alice"), bob); // não herda o apontamento antigo
    }

    // ------------------------------------------------------------ admin
    function test_WithdrawOnlyOwner() public {
        _registerAlice();

        vm.prank(alice);
        vm.expectRevert();
        names.withdraw();

        vm.prank(owner);
        names.withdraw();
        assertEq(owner.balance, P5);
        assertEq(address(names).balance, 0);
    }

    function test_SetPrices() public {
        vm.prank(owner);
        names.setPrices(1 ether, 2 ether, 3 ether);
        assertEq(names.rentPrice("abc", 1), 1 ether);
        assertEq(names.rentPrice("abcd", 1), 2 ether);
        assertEq(names.rentPrice("abcde", 1), 3 ether);

        vm.prank(alice);
        vm.expectRevert();
        names.setPrices(0, 0, 0);
    }

    function test_RevertTransferWhenExpired() public {
        uint256 id = _registerAlice();
        vm.warp(names.expiries(id) + 1);
        vm.prank(alice);
        vm.expectRevert(GL1Names.NameExpired.selector);
        names.transferFrom(alice, bob, id);
    }

    function test_RenounceOwnershipDisabled() public {
        vm.prank(owner);
        vm.expectRevert(GL1Names.RenounceDisabled.selector);
        names.renounceOwnership();
    }

    function test_TokenURI() public {
        uint256 id = _registerAlice();
        string memory uri = names.tokenURI(id);
        assertGt(bytes(uri).length, 30);
    }
}
