// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {GL1Names} from "../src/GL1Names.sol";

contract GL1NamesFuzzTest is Test {
    GL1Names names;

    address owner = address(0xA11CE);
    address alice = address(0xA1);

    uint256 constant P3 = 750 ether;
    uint256 constant P4 = 150 ether;
    uint256 constant P5 = 15 ether;
    uint256 constant YEAR = 365 days;
    uint256 constant GRACE = 30 days;
    bytes32 constant SECRET = bytes32(uint256(1));

    function setUp() public {
        vm.prank(owner);
        names = new GL1Names("gl1", P3, P4, P5);
        vm.deal(alice, 1_000_000 ether);
    }

    function _matureCommitment(address registrant, string memory label, uint256 years_) internal {
        bytes32 commitment = names.makeCommitment(registrant, label, years_, SECRET);
        vm.prank(registrant);
        names.commit(commitment);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());
    }

    // gera um nome válido (a-z, 0-9 e hífen no meio) com `len` caracteres a partir de uma semente
    function _name(bytes32 seed, uint256 len) internal pure returns (string memory) {
        bytes memory chars = "abcdefghijklmnopqrstuvwxyz0123456789-";
        bytes memory b = new bytes(len);
        for (uint256 i = 0; i < len; i++) {
            seed = keccak256(abi.encode(seed, i));
            b[i] = chars[uint256(seed) % chars.length];
        }
        b[0] = "a";
        b[len - 1] = "z";
        return string(b);
    }

    function _perYear(uint256 len) internal pure returns (uint256) {
        return len == 3 ? P3 : (len == 4 ? P4 : P5);
    }

    // ------------------------------------------------------------ nomes e preços
    function testFuzz_RegisterValidName(bytes32 seed, uint256 len, uint256 yrs) public {
        len = bound(len, 3, 63);
        yrs = bound(yrs, 1, 10);
        string memory n = _name(seed, len);
        uint256 cost = _perYear(len) * yrs;

        assertEq(names.rentPrice(n, yrs), cost);
        assertTrue(names.available(n));

        _matureCommitment(alice, n, yrs);
        vm.prank(alice);
        uint256 id = names.register{value: cost}(n, yrs, SECRET);

        assertEq(id, names.idOf(n));
        assertEq(names.ownerOf(id), alice);
        assertEq(names.resolve(n), alice);
        assertEq(uint256(names.expiries(id)), block.timestamp + yrs * YEAR);
        assertFalse(names.available(n));
    }

    function testFuzz_InvalidCharRejected(uint8 bad, uint256 pos) public {
        bool ok = (bad >= 0x61 && bad <= 0x7a) || (bad >= 0x30 && bad <= 0x39) || bad == 0x2d;
        vm.assume(!ok);
        bytes memory b = bytes("abcdefgh");
        pos = bound(pos, 0, b.length - 1);
        b[pos] = bytes1(bad);

        assertFalse(names.isValid(string(b)));
        vm.prank(alice);
        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}(string(b), 1, SECRET);
    }

    function testFuzz_BadLengthRejected(uint256 len, bool tooLong) public {
        len = tooLong ? bound(len, 64, 300) : 0;
        bytes memory b = new bytes(len);
        for (uint256 i = 0; i < len; i++) b[i] = "a";

        assertFalse(names.isValid(string(b)));
        vm.prank(alice);
        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P3}(string(b), 1, SECRET);
    }

    function testFuzz_ShortNameCommitAndPaymentBoundaries(bool oneCharacter, uint256 yrs, uint256 early, uint256 delay) public {
        string memory label = oneCharacter ? "9" : "a0";
        yrs = bound(yrs, 1, 10);
        early = bound(early, 1, 1 days - 60 seconds);
        delay = bound(delay, 60 seconds, 1 days + 1);
        uint256 cost = yrs * (oneCharacter ? 100_000 ether : 20_000 ether);
        assertEq(names.rentPrice(label, yrs), cost);

        uint256 openingTime = block.timestamp + 1 days;
        vm.prank(owner);
        names.scheduleShortNamesRelease(openingTime);
        vm.warp(openingTime - early);
        bytes32 earlyCommitment = names.makeCommitment(alice, label, yrs, SECRET);
        vm.prank(alice);
        names.commit(earlyCommitment);

        vm.warp(openingTime + 60 seconds);
        vm.prank(alice);
        vm.expectRevert(GL1Names.ShortNameCommitmentBeforeRelease.selector);
        names.register(label, yrs, SECRET);

        bytes32 freshSecret = bytes32(uint256(2));
        bytes32 freshCommitment = names.makeCommitment(alice, label, yrs, freshSecret);
        vm.prank(alice);
        names.commit(freshCommitment);
        vm.warp(block.timestamp + delay);
        vm.deal(alice, cost + 1);
        if (delay > 1 days) {
            vm.prank(alice);
            vm.expectRevert(GL1Names.CommitmentExpired.selector);
            names.register{value: cost + 1}(label, yrs, freshSecret);
        } else {
            vm.prank(alice);
            vm.expectRevert(GL1Names.InsufficientPayment.selector);
            names.register{value: cost - 1}(label, yrs, freshSecret);
            vm.prank(alice);
            uint256 id = names.register{value: cost + 1}(label, yrs, freshSecret);
            assertEq(names.ownerOf(id), alice);
            assertEq(address(names).balance, cost);
            assertEq(alice.balance, 1);
        }
    }

    // ------------------------------------------------------------ pagamento
    function testFuzz_PaymentHandling(uint256 paid) public {
        paid = bound(paid, 0, 100 ether);
        _matureCommitment(alice, "helyx", 1);
        uint256 before = alice.balance;

        vm.prank(alice);
        if (paid < P5) {
            vm.expectRevert(GL1Names.InsufficientPayment.selector);
            names.register{value: paid}("helyx", 1, SECRET);
            assertEq(alice.balance, before);
        } else {
            names.register{value: paid}("helyx", 1, SECRET);
            assertEq(alice.balance, before - P5); // excesso devolvido
            assertEq(address(names).balance, P5);
        }
    }

    // ------------------------------------------------------------ renovação e tempo
    function testFuzz_RenewExtends(uint256 y1, uint256 y2) public {
        y1 = bound(y1, 1, 10);
        y2 = bound(y2, 1, 10);

        _matureCommitment(alice, "helyx", y1);
        vm.startPrank(alice);
        uint256 id = names.register{value: P5 * y1}("helyx", y1, SECRET);
        uint256 start = block.timestamp;
        uint256 version = names.registrationVersions(id);
        if (y1 + y2 > 10) {
            vm.expectRevert(GL1Names.InvalidDuration.selector);
            names.renew{value: P5 * y2}("helyx", y2, version);
        } else {
            names.renew{value: P5 * y2}("helyx", y2, version);
            assertEq(uint256(names.expiries(id)), start + (y1 + y2) * YEAR);
        }
        vm.stopPrank();
    }

    function testFuzz_Timeline(uint256 dt) public {
        dt = bound(dt, 0, 3 * YEAR);
        _matureCommitment(alice, "helyx", 1);
        vm.prank(alice);
        names.register{value: P5}("helyx", 1, SECRET);
        uint256 t0 = block.timestamp;

        vm.warp(t0 + dt);
        assertEq(names.resolve("helyx") != address(0), dt <= YEAR);
        assertEq(names.available("helyx"), dt > YEAR + GRACE);
    }

    function testFuzz_ReRegisterOnlyAfterGrace(uint256 dt, address buyer) public {
        vm.assume(uint160(buyer) > 0xffff && buyer != alice && buyer.code.length == 0);
        uint256 minAge = names.MIN_COMMITMENT_AGE();
        dt = bound(dt, minAge, 3 * YEAR);
        vm.deal(buyer, 100 ether);

        _matureCommitment(alice, "helyx", 1);
        vm.prank(alice);
        uint256 id = names.register{value: P5}("helyx", 1, SECRET);
        uint256 t0 = vm.getBlockTimestamp();
        vm.warp(t0 + dt - minAge);
        _matureCommitment(buyer, "helyx", 1);

        vm.prank(buyer);
        if (dt > YEAR + GRACE) {
            names.register{value: P5}("helyx", 1, SECRET);
            assertEq(names.ownerOf(id), buyer);
            assertEq(names.resolve("helyx"), buyer);
        } else {
            vm.expectRevert(GL1Names.NameNotAvailable.selector);
            names.register{value: P5}("helyx", 1, SECRET);
        }
    }

    // ------------------------------------------------------------ resolução e transferência
    function testFuzz_TransferResetsResolution(address to, address target) public {
        vm.assume(to != address(0) && to != alice);
        _matureCommitment(alice, "helyx", 1);
        vm.prank(alice);
        uint256 id = names.register{value: P5}("helyx", 1, SECRET);
        vm.prank(alice);
        names.setAddr("helyx", target);
        assertEq(names.resolve("helyx"), target);

        vm.prank(alice);
        names.transferFrom(alice, to, id);
        assertEq(names.ownerOf(id), to);
        assertEq(names.resolve("helyx"), to);
    }

    function testFuzz_OnlyOwnerSetsAddr(address caller, address target) public {
        vm.assume(caller != alice);
        _matureCommitment(alice, "helyx", 1);
        vm.prank(alice);
        names.register{value: P5}("helyx", 1, SECRET);

        vm.prank(caller);
        vm.expectRevert(GL1Names.NotAuthorized.selector);
        names.setAddr("helyx", target);
    }

    function testFuzz_NoTransferAfterExpiry(uint256 dt, address to) public {
        vm.assume(to != address(0));
        dt = bound(dt, 1, 5 * YEAR);
        _matureCommitment(alice, "helyx", 1);
        vm.prank(alice);
        uint256 id = names.register{value: P5}("helyx", 1, SECRET);
        uint256 t0 = block.timestamp;

        vm.warp(t0 + YEAR + dt);
        vm.prank(alice);
        vm.expectRevert(GL1Names.NameExpired.selector);
        names.transferFrom(alice, to, id);
    }

    // ------------------------------------------------------------ admin
    function testFuzz_AdminOnlyOwner(address caller, uint256 a, uint256 b, uint256 c) public {
        vm.assume(caller != owner);
        vm.startPrank(caller);
        vm.expectRevert();
        names.setPrices(a, b, c);
        vm.expectRevert();
        names.withdraw();
        vm.stopPrank();
    }
}
