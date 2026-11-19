// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {GL1Names} from "../src/GL1Names.sol";

contract GL1NamesTest is Test {
    event PricesChanged(uint256 price3, uint256 price4, uint256 price5);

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
    bytes32 constant SECRET = bytes32(uint256(1));

    function setUp() public {
        vm.prank(owner);
        names = new GL1Names("gl1", P3, P4, P5);
        vm.deal(alice, 1000 ether);
        vm.deal(bob, 1000 ether);
    }

    function _commit(address registrant, string memory label, uint256 years_, bytes32 secret)
        internal returns (bytes32 commitment)
    {
        commitment = names.makeCommitment(registrant, label, years_, secret);
        vm.prank(registrant);
        names.commit(commitment);
    }

    function _matureCommitment(address registrant, string memory label, uint256 years_) internal {
        _commit(registrant, label, years_, SECRET);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());
    }

    function _registerAlice() internal returns (uint256 id) {
        _matureCommitment(alice, "alice", 1);
        vm.prank(alice);
        id = names.register{value: P5}("alice", 1, SECRET);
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

    function test_RevealRequiresCommitment() public {
        vm.prank(alice);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: P5}("alice", 1, SECRET);
    }

    function test_RevealTooEarlyAndAtMinimumAge() public {
        _commit(alice, "alice", 1, SECRET);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE() - 1);
        vm.prank(alice);
        vm.expectRevert(GL1Names.CommitmentTooNew.selector);
        names.register{value: P5}("alice", 1, SECRET);

        vm.warp(block.timestamp + 1);
        vm.prank(alice);
        uint256 id = names.register{value: P5}("alice", 1, SECRET);
        assertEq(names.ownerOf(id), alice);
    }

    function test_CommitmentExpiresAfterMaximumAge() public {
        _commit(alice, "alice", 1, SECRET);
        bytes32 expired = _commit(bob, "hello", 1, SECRET);
        vm.warp(block.timestamp + names.MAX_COMMITMENT_AGE());
        vm.prank(alice);
        names.register{value: P5}("alice", 1, SECRET);

        vm.warp(block.timestamp + 1);
        vm.startPrank(bob);
        vm.expectRevert(GL1Names.CommitmentExpired.selector);
        names.register{value: P5}("hello", 1, SECRET);
        names.cancelCommitment(expired);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: P5}("hello", 1, SECRET);
        vm.stopPrank();
    }

    function test_CommitmentBindsRegistrantNameDurationAndSecret() public {
        bytes32 commitment = _commit(alice, "alice", 1, SECRET);
        vm.prank(bob);
        names.commit(commitment);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());

        vm.prank(bob);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: P5}("alice", 1, SECRET);

        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: P5}("alice", 1, bytes32(uint256(2)));
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: P5}("alicia", 1, SECRET);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: 2 * P5}("alice", 2, SECRET);
        uint256 id = names.register{value: P5}("alice", 1, SECRET);
        vm.stopPrank();
        assertEq(names.ownerOf(id), alice);
    }

    function test_CommitmentBindsContractAddress() public {
        GL1Names other = new GL1Names("gl1", P3, P4, P5);
        bytes32 commitment = _commit(alice, "alice", 1, SECRET);
        assertNotEq(commitment, other.makeCommitment(alice, "alice", 1, SECRET));
        vm.prank(alice);
        other.commit(commitment);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());

        vm.prank(alice);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        other.register{value: P5}("alice", 1, SECRET);
        assertTrue(other.available("alice"));
        assertEq(address(other).balance, 0);

        vm.prank(alice);
        uint256 id = names.register{value: P5}("alice", 1, SECRET);
        assertEq(names.ownerOf(id), alice);
    }

    function test_CommitmentBindsChainId() public {
        uint256 originalChainId = block.chainid;
        bytes32 commitment = _commit(alice, "alice", 1, SECRET);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());
        vm.chainId(originalChainId ^ 1);
        assertNotEq(commitment, names.makeCommitment(alice, "alice", 1, SECRET));

        vm.prank(alice);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: P5}("alice", 1, SECRET);
        assertTrue(names.available("alice"));
        assertEq(address(names).balance, 0);

        vm.chainId(originalChainId);
        assertEq(block.chainid, originalChainId);
        assertEq(commitment, names.makeCommitment(alice, "alice", 1, SECRET));
        vm.prank(alice);
        uint256 id = names.register{value: P5}("alice", 1, SECRET);
        assertEq(names.ownerOf(id), alice);
    }

    function test_ConsumedCommitmentCannotBeReplayedOrRecommitted() public {
        bytes32 commitment = names.makeCommitment(alice, "alice", 1, SECRET);
        uint256 id = _registerAlice();
        vm.warp(names.expiries(id) + GRACE + 1);
        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: P5}("alice", 1, SECRET);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.cancelCommitment(commitment);
        vm.expectRevert(GL1Names.CommitmentAlreadyExists.selector);
        names.commit(commitment);
        vm.stopPrank();
    }

    function test_OnlyCommitterCanCancelAndLiveCommitmentCannotBeReset() public {
        bytes32 commitment = _commit(alice, "alice", 1, SECRET);
        vm.prank(bob);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.cancelCommitment(commitment);

        vm.prank(alice);
        vm.expectRevert(GL1Names.CommitmentAlreadyExists.selector);
        names.commit(commitment);

        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());
        vm.startPrank(alice);
        names.cancelCommitment(commitment);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register{value: P5}("alice", 1, SECRET);
        vm.stopPrank();
    }

    function test_CompetingCommitmentsRequireMaturityAndFirstValidRevealWins() public {
        _commit(alice, "alice", 1, SECRET);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());
        bytes32 bobSecret = bytes32(uint256(2));
        _commit(bob, "alice", 1, bobSecret);

        vm.prank(bob);
        vm.expectRevert(GL1Names.CommitmentTooNew.selector);
        names.register{value: P5}("alice", 1, bobSecret);

        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());
        vm.prank(bob);
        uint256 id = names.register{value: P5}("alice", 1, bobSecret);
        vm.prank(alice);
        vm.expectRevert(GL1Names.NameNotAvailable.selector);
        names.register{value: P5}("alice", 1, SECRET);
        assertEq(names.ownerOf(id), bob);
        assertEq(names.resolve("alice"), bob);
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
        names.register{value: P3}("ab", 1, SECRET); // curto demais

        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}("Alice", 1, SECRET); // maiúscula

        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}("-alice", 1, SECRET);

        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}("alice-", 1, SECRET);

        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}("al_ice", 1, SECRET);

        bytes memory b = new bytes(64);
        for (uint256 i = 0; i < 64; i++) b[i] = "a";
        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P5}(string(b), 1, SECRET); // longo demais
        vm.stopPrank();
    }

    function test_ValidNamesWithHyphenAndDigits() public {
        _matureCommitment(alice, "my-name-1", 1);
        vm.prank(alice);
        names.register{value: P5}("my-name-1", 1, SECRET);
        assertEq(names.resolve("my-name-1"), alice);
    }

    function test_RevertDuplicate() public {
        _registerAlice();
        _matureCommitment(bob, "alice", 1);
        vm.prank(bob);
        vm.expectRevert(GL1Names.NameNotAvailable.selector);
        names.register{value: P5}("alice", 1, SECRET);
    }

    function test_RevertInsufficientPayment() public {
        _matureCommitment(alice, "alice", 1);
        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InsufficientPayment.selector);
        names.register{value: P5 - 1}("alice", 1, SECRET);
        uint256 id = names.register{value: P5}("alice", 1, SECRET);
        vm.stopPrank();
        assertEq(names.ownerOf(id), alice);
    }

    function test_RevertBadDuration() public {
        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.register{value: P5}("alice", 0, SECRET);
        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.register{value: P5 * 11}("alice", 11, SECRET);
        vm.stopPrank();
    }

    function test_RefundsExcess() public {
        _matureCommitment(alice, "alice", 1);
        uint256 before = alice.balance;
        vm.prank(alice);
        names.register{value: P5 + 5 ether}("alice", 1, SECRET);
        assertEq(alice.balance, before - P5);
        assertEq(address(names).balance, P5);
    }

    // ------------------------------------------------------------ expiração e renovação
    function test_ExpiredResolvesToZeroAndGrace() public {
        uint256 id = _registerAlice();
        uint256 exp = names.expiries(id);

        vm.warp(exp);
        assertEq(names.resolve("alice"), alice);

        vm.warp(exp + 1);
        assertEq(names.resolve("alice"), address(0));
        assertFalse(names.available("alice")); // ainda em carência

        vm.warp(exp + GRACE + 1);
        assertTrue(names.available("alice"));
    }

    function test_ReRegisterAfterGrace() public {
        uint256 id = _registerAlice();
        uint256 graceEnd = names.expiries(id) + GRACE;
        vm.warp(graceEnd - names.MIN_COMMITMENT_AGE());
        _matureCommitment(bob, "alice", 1);

        assertFalse(names.available("alice"));
        vm.prank(bob);
        vm.expectRevert(GL1Names.NameNotAvailable.selector);
        names.register{value: P5}("alice", 1, SECRET);

        vm.warp(graceEnd + 1);
        vm.prank(bob);
        names.register{value: P5}("alice", 1, SECRET);

        assertEq(names.ownerOf(id), bob);
        assertEq(names.resolve("alice"), bob);
        assertEq(uint256(names.expiries(id)), block.timestamp + YEAR);
    }

    function test_RenewExtendsFromCurrentExpiry() public {
        uint256 id = _registerAlice();
        uint256 exp = names.expiries(id);

        vm.warp(exp + GRACE); // último instante para renovar
        uint256 version = names.registrationVersions(id);
        vm.prank(bob); // qualquer um pode pagar a renovação
        names.renew{value: P5}("alice", 1, version);

        assertEq(uint256(names.expiries(id)), exp + YEAR);
        assertEq(names.ownerOf(id), alice);
        assertEq(names.registrationVersions(id), version);
    }

    function test_StaleRenewalRevertsAfterReregistration() public {
        uint256 id = _registerAlice();
        uint256 oldVersion = names.registrationVersions(id);
        vm.warp(names.expiries(id) + GRACE + 1);
        _matureCommitment(bob, "alice", 1);
        vm.prank(bob);
        assertEq(names.register{value: P5}("alice", 1, SECRET), id);

        uint256 exp = names.expiries(id);
        uint256 version = names.registrationVersions(id);
        assertGt(version, oldVersion);
        vm.prank(alice);
        vm.expectRevert(GL1Names.RegistrationChanged.selector);
        names.renew{value: P5}("alice", 1, oldVersion);
        assertEq(names.expiries(id), exp);
        assertEq(address(names).balance, 2 * P5);

        vm.prank(alice);
        names.renew{value: P5}("alice", 1, version);
        assertEq(names.ownerOf(id), bob);
        assertEq(names.expiries(id), exp + YEAR);
    }

    function test_StaleRenewalRevertsAfterSameOwnerReregistration() public {
        uint256 id = _registerAlice();
        uint256 oldVersion = names.registrationVersions(id);
        vm.warp(names.expiries(id) + GRACE + 1);
        bytes32 newSecret = bytes32(uint256(2));
        _commit(alice, "alice", 1, newSecret);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());
        vm.prank(alice);
        assertEq(names.register{value: P5}("alice", 1, newSecret), id);

        uint256 exp = names.expiries(id);
        uint256 version = names.registrationVersions(id);
        assertEq(version, oldVersion + 1);
        assertEq(names.ownerOf(id), alice);
        vm.prank(alice);
        vm.expectRevert(GL1Names.RegistrationChanged.selector);
        names.renew{value: P5}("alice", 1, oldVersion);
        assertEq(names.expiries(id), exp);
        assertEq(address(names).balance, 2 * P5);

        vm.prank(alice);
        names.renew{value: P5}("alice", 1, version);
        assertEq(names.expiries(id), exp + YEAR);
        assertEq(names.registrationVersions(id), version);
        assertEq(names.ownerOf(id), alice);
        assertEq(names.resolve("alice"), alice);
    }

    function test_RenewalVersionSurvivesTransferAndRenewal() public {
        uint256 id = _registerAlice();
        uint256 version = names.registrationVersions(id);
        uint256 exp = names.expiries(id);

        vm.prank(alice);
        names.transferFrom(alice, bob, id);

        vm.prank(bob);
        names.renew{value: P5}("alice", 1, version);
        vm.prank(alice);
        names.renew{value: P5}("alice", 1, version);

        assertEq(names.registrationVersions(id), version);
        assertEq(names.ownerOf(id), bob);
        assertEq(names.expiries(id), exp + 2 * YEAR);
    }

    function test_RevertRenewAfterGrace() public {
        uint256 id = _registerAlice();
        vm.warp(names.expiries(id) + GRACE + 1);
        uint256 version = names.registrationVersions(id);
        vm.prank(alice);
        vm.expectRevert(GL1Names.NameNotRenewable.selector);
        names.renew{value: P5}("alice", 1, version);
    }

    function test_RenewCappedAtMaxYears() public {
        uint256 id = _registerAlice(); // expira em +1 ano
        uint256 version = names.registrationVersions(id);
        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.renew{value: P5 * 10}("alice", 10, version); // +11 anos no total
        names.renew{value: P5 * 9}("alice", 9, version); // exatamente 10 anos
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
        vm.expectEmit(false, false, false, true, address(names));
        emit PricesChanged(1 ether, 2 ether, 3 ether);
        vm.prank(owner);
        names.setPrices(1 ether, 2 ether, 3 ether);
        assertEq(names.rentPrice("abc", 1), 1 ether);
        assertEq(names.rentPrice("abcd", 1), 2 ether);
        assertEq(names.rentPrice("abcde", 1), 3 ether);
        assertEq(names.rentPrice("abc", 10), 10 ether);
        assertEq(names.rentPrice("abcd", 10), 20 ether);
        assertEq(names.rentPrice("abcde", 10), 30 ether);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", alice));
        names.setPrices(4 ether, 5 ether, 6 ether);
        assertEq(names.price3(), 1 ether);
        assertEq(names.price4(), 2 ether);
        assertEq(names.price5(), 3 ether);
    }

    function test_ConstructorRejectsZeroPriceInEachTier() public {
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        new GL1Names("gl1", 0, P4, P5);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        new GL1Names("gl1", P3, 0, P5);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        new GL1Names("gl1", P3, P4, 0);
    }

    function test_SetPricesRejectsZeroPriceInEachTier() public {
        vm.startPrank(owner);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setPrices(0, P4, P5);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setPrices(P3, 0, P5);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setPrices(P3, P4, 0);
        vm.stopPrank();
        assertEq(names.price3(), P3);
        assertEq(names.price4(), P4);
        assertEq(names.price5(), P5);
    }

    function test_ConstructorRejectsOverflowPriceInEachTier() public {
        uint256 unsafePrice = type(uint256).max / 10 + 1;
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        new GL1Names("gl1", unsafePrice, P4, P5);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        new GL1Names("gl1", P3, unsafePrice, P5);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        new GL1Names("gl1", P3, P4, unsafePrice);
    }

    function test_SetPricesRejectsOverflowPriceInEachTier() public {
        uint256 unsafePrice = type(uint256).max / 10 + 1;
        vm.startPrank(owner);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setPrices(unsafePrice, P4, P5);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setPrices(P3, unsafePrice, P5);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setPrices(P3, P4, unsafePrice);
        vm.stopPrank();
        assertEq(names.price3(), P3);
        assertEq(names.price4(), P4);
        assertEq(names.price5(), P5);
    }

    function test_ConstructorAcceptsMaximumSafePricesAndEmitsEvent() public {
        uint256 maxPrice = type(uint256).max / 10;
        vm.expectEmit(false, false, false, true);
        emit PricesChanged(maxPrice, maxPrice, maxPrice);
        GL1Names registry = new GL1Names("gl1", maxPrice, maxPrice, maxPrice);
        _assertMaximumSafeQuotes(registry);
    }

    function test_SetPricesAcceptsMaximumSafePricesAndEmitsEvent() public {
        uint256 maxPrice = type(uint256).max / 10;
        vm.expectEmit(false, false, false, true, address(names));
        emit PricesChanged(maxPrice, maxPrice, maxPrice);
        vm.prank(owner);
        names.setPrices(maxPrice, maxPrice, maxPrice);
        _assertMaximumSafeQuotes(names);
    }

    function _assertMaximumSafeQuotes(GL1Names registry) internal view {
        uint256 expectedAnnual = type(uint256).max / 10;
        uint256 expectedTenYears = type(uint256).max - type(uint256).max % 10;
        assertEq(registry.price3(), expectedAnnual);
        assertEq(registry.price4(), expectedAnnual);
        assertEq(registry.price5(), expectedAnnual);
        assertEq(registry.rentPrice("abc", 1), expectedAnnual);
        assertEq(registry.rentPrice("abcd", 1), expectedAnnual);
        assertEq(registry.rentPrice("abcde", 1), expectedAnnual);
        assertEq(registry.rentPrice("abc", 10), expectedTenYears);
        assertEq(registry.rentPrice("abcd", 10), expectedTenYears);
        assertEq(registry.rentPrice("abcde", 10), expectedTenYears);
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
