// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {GL1Names} from "../src/GL1Names.sol";

contract GL1NamesTest is Test {
    event PricesChanged(uint256 price3, uint256 price4, uint256 price5);
    event ShortPricesChanged(uint256 price1, uint256 price2);
    event ShortNamesReleaseScheduled(uint256 openingTime);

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

    function test_BrowserCommitmentVectors() public {
        uint256 originalChainId = block.chainid;
        vm.chainId(31337);
        // Use fixed domains for the reference vectors in tests/commitment-hash.test.mjs.
        GL1Names registry = GL1Names(address(0x10000));
        GL1Names other = GL1Names(address(0x10001));
        vm.etch(address(registry), address(names).code);
        vm.etch(address(other), address(names).code);
        bytes32 secret = bytes32(uint256(3));
        assertEq(registry.makeCommitment(address(2), "lucas", 1, secret),
            hex"749a94a07eade3b0de94ab6b43f4dde65707942123243e77fe57d1b8845511f7");
        assertEq(other.makeCommitment(address(2), "lucas", 1, secret),
            hex"b9ba16c8242642876505a580f47725f99f389b1171d2bc4a583ffdf1e950f43c");
        assertEq(registry.makeCommitment(address(4), "lucas", 1, secret),
            hex"f12ff553e4a0b4f840bf8c086ca24f8f8e7b823766c2b525fc80fe9581c5cda8");
        assertEq(registry.makeCommitment(address(2), "lucas", 10, secret),
            hex"b2f15d5cc37bc30c028abfc18a897e7c57240fd71a1dc7a3f2d00bec9920ad89");
        assertEq(registry.makeCommitment(address(2), "lucas", 1, bytes32(uint256(5))),
            hex"fc3118aa980a541f5c5ac3775ba333cfe3a6c850b3084f1210916a52fb4f7535");
        assertEq(registry.makeCommitment(address(2), unicode"aé", 1, secret),
            hex"00906d1b1fbb375693e1cb4890b2d267a1b94fec5209f3d5406b8f877f6a43c9");

        uint256[5] memory lengths = [uint256(3), 31, 32, 33, 63];
        bytes32[5] memory digests = [
            bytes32(hex"4c8031229ad40806c244a6d0f4b2b648111f36b006ed1db2fb70b1b32dd4684b"),
            hex"b89ae87b484c8a0a24291487db25e6aee6140036fb21bd58f8a593066729bdde",
            hex"af4ecad44305601a284398dfc39f63458b66eac17c671a4aa3e25b021fb4e014",
            hex"96f2af85dc2e80a3f538e8c68cf89e120be04cc04af981fa24a749fd78d6a65e",
            hex"b6c048c499168155c1b32d43b0cfaf262dc2d7a0070f7eaf7718bc8e755b42fb"
        ];
        for (uint256 i = 0; i < lengths.length; i++) {
            bytes memory label = new bytes(lengths[i]);
            for (uint256 j = 0; j < label.length; j++) label[j] = "a";
            assertEq(registry.makeCommitment(address(2), string(label), 1, secret), digests[i]);
        }

        GL1Names savedRegistry = GL1Names(0x5FbDB2315678afecb367f032d93F642f64180aa3);
        vm.etch(address(savedRegistry), address(names).code);
        address savedAccount = address(bytes20(hex"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
        bytes32 savedSecret = hex"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        assertEq(savedRegistry.makeCommitment(savedAccount, "lucas", 1, savedSecret),
            hex"f030623e3af52fad92521e640deb7456bc75a5164f60bdc29b342b08ba902e84");
        assertEq(savedRegistry.makeCommitment(savedAccount, "lucas", 5, savedSecret),
            hex"c399ce8213e72c48c5baaa76a0232c8590b6994f526aee16f82a611ff87a0045");

        vm.chainId(29);
        assertEq(registry.makeCommitment(address(2), "lucas", 1, secret),
            hex"06197684b3fa9c35c88a8ed2a7e3782d754191117a7c60c10ea0f5bafb920406");
        vm.chainId(originalChainId);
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

    function test_ShortNamesStartReservedWithSeparateDefaultQuotes() public {
        assertTrue(names.isValid("a"));
        assertTrue(names.isValid("a0"));
        assertFalse(names.isValid("-"));
        assertFalse(names.isValid("a-"));
        assertFalse(names.isValid("-a"));
        assertEq(names.price1(), 100_000 ether);
        assertEq(names.price2(), 20_000 ether);
        assertEq(names.rentPrice("a", 10), 1_000_000 ether);
        assertEq(names.rentPrice("a0", 10), 200_000 ether);
        assertEq(names.shortNamesReleaseAt(), 0);
        assertFalse(names.available("a"));
        assertFalse(names.available("a0"));
        assertTrue(names.available("abc"));

        _matureCommitment(alice, "a0", 1);
        vm.prank(alice);
        vm.expectRevert(GL1Names.ShortNamesReserved.selector);
        names.register("a0", 1, SECRET);
        vm.prank(alice);
        vm.expectRevert(GL1Names.NameNotRenewable.selector);
        names.renew("a0", 1, 0);
    }

    function test_OnlyOwnerCanScheduleShortNamesAndScheduleCannotChange() public {
        uint256 openingTime = block.timestamp + 1 hours;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", alice));
        names.scheduleShortNamesRelease(openingTime);

        vm.startPrank(owner);
        vm.expectRevert(GL1Names.InvalidShortNamesReleaseTime.selector);
        names.scheduleShortNamesRelease(block.timestamp);
        vm.expectRevert(GL1Names.InvalidShortNamesReleaseTime.selector);
        names.scheduleShortNamesRelease(block.timestamp - 1);
        vm.expectEmit(false, false, false, true, address(names));
        emit ShortNamesReleaseScheduled(openingTime);
        names.scheduleShortNamesRelease(openingTime);
        vm.expectRevert(GL1Names.ShortNamesReleaseAlreadyScheduled.selector);
        names.scheduleShortNamesRelease(openingTime + 1 hours);
        vm.stopPrank();

        vm.warp(openingTime - 1);
        assertFalse(names.available("a"));
        assertFalse(names.available("a0"));
        vm.warp(openingTime);
        assertTrue(names.available("a"));
        assertTrue(names.available("a0"));
        vm.prank(owner);
        vm.expectRevert(GL1Names.ShortNamesReleaseAlreadyScheduled.selector);
        names.scheduleShortNamesRelease(0);
        assertEq(names.shortNamesReleaseAt(), openingTime);
    }

    function test_ShortPriceUpdatesAreIndependentAndCannotOpenRegistration() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", alice));
        names.setShortPrices(10 ether, 9 ether);

        uint256 maxPrice = type(uint256).max / 10;
        vm.startPrank(owner);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setShortPrices(0, 1);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setShortPrices(1, 0);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setShortPrices(maxPrice + 1, 1);
        vm.expectRevert(GL1Names.InvalidPrice.selector);
        names.setShortPrices(1, maxPrice + 1);
        vm.expectEmit(false, false, false, true, address(names));
        emit ShortPricesChanged(maxPrice, 9 ether);
        names.setShortPrices(maxPrice, 9 ether);
        vm.stopPrank();
        assertEq(names.rentPrice("a", 10), maxPrice * 10);
        assertEq(names.rentPrice("a0", 1), 9 ether);
        assertEq(names.price3(), P3);
        assertEq(names.price4(), P4);
        assertEq(names.price5(), P5);
        assertFalse(names.available("a"));
        assertFalse(names.available("a0"));
        assertEq(names.shortNamesReleaseAt(), 0);

        uint256 openingTime = block.timestamp + 1 hours;
        vm.startPrank(owner);
        names.scheduleShortNamesRelease(openingTime);
        names.setPrices(1 ether, 2 ether, 3 ether);
        assertEq(names.price1(), maxPrice);
        assertEq(names.price2(), 9 ether);
        names.setShortPrices(25 ether, 8 ether);
        vm.stopPrank();
        assertEq(names.shortNamesReleaseAt(), openingTime);
        assertFalse(names.available("a0"));
        vm.warp(openingTime);
        vm.prank(owner);
        names.setShortPrices(26 ether, 7 ether);
        assertEq(names.shortNamesReleaseAt(), openingTime);
        assertTrue(names.available("a0"));
        assertEq(names.rentPrice("a0", 1), 7 ether);
    }

    function test_ShortRevealRequiresCommitAtOrAfterOpeningAndSixtySeconds() public {
        uint256 openingTime = block.timestamp + 1 hours;
        vm.prank(owner);
        names.scheduleShortNamesRelease(openingTime);
        vm.warp(openingTime - 1);
        _commit(alice, "a", 1, SECRET);
        vm.warp(openingTime);
        bytes32 freshSecret = bytes32(uint256(2));
        _commit(alice, "a", 1, freshSecret);
        vm.deal(alice, 100_000 ether);

        vm.warp(openingTime + 59 seconds);
        vm.prank(alice);
        vm.expectRevert(GL1Names.ShortNameCommitmentBeforeRelease.selector);
        names.register{value: 100_000 ether}("a", 1, SECRET);
        vm.prank(alice);
        vm.expectRevert(GL1Names.CommitmentTooNew.selector);
        names.register{value: 100_000 ether}("a", 1, freshSecret);

        vm.warp(openingTime + 60 seconds);
        vm.prank(alice);
        uint256 id = names.register{value: 100_000 ether}("a", 1, freshSecret);
        assertEq(names.ownerOf(id), alice);
        assertEq(names.resolve("a"), alice);
        assertEq(uint256(names.expiries(id)), block.timestamp + YEAR);
        vm.prank(alice);
        vm.expectRevert(GL1Names.InvalidCommitment.selector);
        names.register("a", 1, freshSecret);
    }

    function test_LongNamesRegisterBeforeOpeningAndKeepEarlierCommitments() public {
        uint256 openingTime = block.timestamp + 1 hours;
        vm.prank(owner);
        names.scheduleShortNamesRelease(openingTime);

        _matureCommitment(alice, "abc", 1);
        vm.prank(alice);
        names.register{value: P3}("abc", 1, SECRET);
        assertEq(names.resolve("abc"), alice);

        vm.warp(openingTime - 1);
        _commit(alice, "abcd", 1, SECRET);
        vm.warp(openingTime + 59 seconds);
        vm.prank(alice);
        names.register{value: P4}("abcd", 1, SECRET);
        assertEq(names.resolve("abcd"), alice);
        assertEq(address(names).balance, P3 + P4);
    }

    function test_ShortNameLifecyclePreservesTransferRenewalAndGraceRules() public {
        uint256 openingTime = block.timestamp + 1;
        vm.prank(owner);
        names.scheduleShortNamesRelease(openingTime);
        vm.warp(openingTime);
        vm.deal(alice, 20_000 ether);
        vm.deal(bob, 40_000 ether);
        _matureCommitment(alice, "a0", 1);
        vm.prank(alice);
        uint256 id = names.register{value: 20_000 ether}("a0", 1, SECRET);
        uint256 version = names.registrationVersions(id);
        uint256 expiry = names.expiries(id);
        assertEq(id, names.idOf("a0"));
        assertEq(names.nameOf(id), "a0");

        vm.startPrank(alice);
        names.setAddr("a0", carol);
        names.transferFrom(alice, bob, id);
        vm.stopPrank();
        assertEq(names.resolve("a0"), bob);
        assertEq(names.registrationVersions(id), version);
        assertEq(uint256(names.expiries(id)), expiry);

        vm.warp(expiry + GRACE);
        assertFalse(names.available("a0"));
        assertEq(names.resolve("a0"), address(0));
        vm.prank(bob);
        vm.expectRevert(GL1Names.NameExpired.selector);
        names.transferFrom(bob, alice, id);
        vm.deal(carol, 20_000 ether);
        vm.prank(carol);
        names.renew{value: 20_000 ether}("a0", 1, version);
        assertEq(uint256(names.expiries(id)), expiry + YEAR);
        assertEq(names.ownerOf(id), bob);
        assertEq(names.resolve("a0"), bob);

        vm.warp(expiry + YEAR + GRACE + 1);
        assertTrue(names.available("a0"));
        vm.expectRevert(GL1Names.NameNotRenewable.selector);
        names.renew("a0", 1, version);
        _matureCommitment(bob, "a0", 1);
        vm.prank(bob);
        assertEq(names.register{value: 20_000 ether}("a0", 1, SECRET), id);
        assertEq(names.registrationVersions(id), version + 1);
        vm.prank(bob);
        vm.expectRevert(GL1Names.RegistrationChanged.selector);
        names.renew{value: 20_000 ether}("a0", 1, version);
    }

    function test_RevertInvalidNames() public {
        vm.startPrank(alice);
        vm.expectRevert(GL1Names.InvalidName.selector);
        names.register{value: P3}("", 1, SECRET);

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

    function test_QuotesRejectDurationsOutsideRegistrationAndRenewalRange() public {
        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.rentPrice("alice", 0);

        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.rentPrice("alice", 11);

        vm.expectRevert(GL1Names.InvalidDuration.selector);
        names.rentPrice("q", type(uint256).max);

        assertEq(names.rentPrice("alice", 1), P5);
        assertEq(names.rentPrice("alice", 10), 10 * P5);
    }

    function test_RefundsExcess() public {
        _matureCommitment(alice, "alice", 1);
        uint256 before = alice.balance;
        vm.prank(alice);
        names.register{value: P5 + 5 ether}("alice", 1, SECRET);
        assertEq(alice.balance, before - P5);
        assertEq(address(names).balance, P5);
    }

    function test_RejectingRegistrationRefundRollsBackAndPreservesCommitment() public {
        RefundRecipient recipient = new RefundRecipient(names, true);
        address registrant = address(recipient);
        vm.deal(registrant, 2 * P5);
        _matureCommitment(registrant, "refund", 1);

        vm.prank(registrant);
        vm.expectRevert(GL1Names.TransferFailed.selector);
        names.register{value: P5 + 1}("refund", 1, SECRET);

        uint256 id = names.idOf("refund");
        assertEq(names.registrationVersions(id), 0);
        assertEq(names.expiries(id), 0);
        assertEq(names.resolve("refund"), address(0));
        assertTrue(names.available("refund"));
        assertEq(address(names).balance, 0);
        assertEq(registrant.balance, 2 * P5);

        vm.prank(registrant);
        assertEq(names.register{value: P5}("refund", 1, SECRET), id);
        assertEq(names.ownerOf(id), registrant);
        assertEq(names.resolve("refund"), registrant);
        assertEq(address(names).balance, P5);
    }

    function test_RejectingRenewalRefundPreservesExpiryAndBalances() public {
        uint256 id = _registerAlice();
        RefundRecipient recipient = new RefundRecipient(names, true);
        address payer = address(recipient);
        vm.deal(payer, 2 * P5);
        uint256 expiry = names.expiries(id);
        uint256 version = names.registrationVersions(id);

        vm.prank(payer);
        vm.expectRevert(GL1Names.TransferFailed.selector);
        names.renew{value: P5 + 1}("alice", 1, version);

        assertEq(names.expiries(id), expiry);
        assertEq(payer.balance, 2 * P5);
        assertEq(address(names).balance, P5);

        vm.prank(payer);
        names.renew{value: P5}("alice", 1, version);
        assertEq(names.expiries(id), expiry + YEAR);
        assertEq(names.registrationVersions(id), version);
        assertEq(names.ownerOf(id), alice);
        assertEq(address(names).balance, 2 * P5);
    }

    function test_RegisterAndRenewRejectReentryFromRefundCallbacks() public {
        uint256 id = _registerAlice();
        RefundRecipient recipient = new RefundRecipient(names, false);
        address payer = address(recipient);
        vm.deal(payer, 4 * P5);
        _commit(payer, "nested", 1, SECRET);
        _matureCommitment(payer, "refund", 1);
        uint256 expiry = names.expiries(id);
        uint256 version = names.registrationVersions(id);

        vm.prank(payer);
        uint256 registered = names.register{value: P5 + 1}("refund", 1, SECRET);
        assertEq(recipient.refundsReceived(), 1);
        assertEq(names.ownerOf(registered), payer);
        assertEq(names.expiries(id), expiry);

        vm.prank(payer);
        names.renew{value: P5 + 1}("alice", 1, version);
        assertEq(recipient.refundsReceived(), 2);
        assertEq(names.expiries(id), expiry + YEAR);
        assertEq(names.registrationVersions(id), version);
        assertTrue(names.available("nested"));
        assertEq(address(names).balance, 3 * P5);
        assertEq(payer.balance, 2 * P5);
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

    function test_TokenApprovalAllowsTransferButNotResolutionAndClearsOnTransfer() public {
        uint256 id = _registerAlice();
        vm.prank(alice);
        names.approve(bob, id);

        vm.prank(bob);
        vm.expectRevert(GL1Names.NotAuthorized.selector);
        names.setAddr("alice", bob);
        assertEq(names.resolve("alice"), alice);

        vm.prank(bob);
        names.transferFrom(alice, carol, id);
        assertEq(names.ownerOf(id), carol);
        assertEq(names.getApproved(id), address(0));
        assertEq(names.resolve("alice"), carol);

        vm.prank(alice);
        vm.expectRevert(GL1Names.NotAuthorized.selector);
        names.setAddr("alice", alice);

        vm.prank(bob);
        vm.expectRevert(GL1Names.NotAuthorized.selector);
        names.setAddr("alice", bob);

        vm.prank(carol);
        names.setAddr("alice", bob);
        assertEq(names.resolve("alice"), bob);
    }

    function test_BlanketApprovalAllowsTransferButNotResolutionAfterReregistration() public {
        uint256 id = _registerAlice();
        vm.startPrank(alice);
        names.approve(bob, id);
        names.setApprovalForAll(carol, true);
        vm.stopPrank();

        vm.prank(carol);
        vm.expectRevert(GL1Names.NotAuthorized.selector);
        names.setAddr("alice", carol);

        vm.warp(uint256(names.expiries(id)) + GRACE + 1);
        bytes32 newSecret = bytes32(uint256(2));
        _commit(alice, "alice", 1, newSecret);
        vm.warp(vm.getBlockTimestamp() + names.MIN_COMMITMENT_AGE());
        vm.prank(alice);
        assertEq(names.register{value: P5}("alice", 1, newSecret), id);
        assertEq(names.getApproved(id), address(0));
        assertTrue(names.isApprovedForAll(alice, carol));

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InsufficientApproval.selector, bob, id));
        names.transferFrom(alice, bob, id);

        vm.prank(carol);
        vm.expectRevert(GL1Names.NotAuthorized.selector);
        names.setAddr("alice", carol);
        assertEq(names.resolve("alice"), alice);

        vm.prank(carol);
        names.transferFrom(alice, bob, id);
        assertEq(names.ownerOf(id), bob);
        assertEq(names.resolve("alice"), bob);

        vm.prank(carol);
        vm.expectRevert(GL1Names.NotAuthorized.selector);
        names.setAddr("alice", carol);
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

    function test_SafeTransferRejectsContractWithoutReceiverAndPreservesState() public {
        uint256 id = _registerAlice();
        RefundRecipient recipient = new RefundRecipient(names, true);
        vm.startPrank(alice);
        names.setAddr("alice", carol);
        names.approve(bob, id);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InvalidReceiver.selector, address(recipient)));
        names.safeTransferFrom(alice, address(recipient), id);
        vm.stopPrank();

        assertEq(names.ownerOf(id), alice);
        assertEq(names.getApproved(id), bob);
        assertEq(names.resolve("alice"), carol);
    }

    function test_SafeTransferReceiverCanForwardWithoutStaleOwnerOrResolver() public {
        uint256 id = _registerAlice();
        uint256 expiry = names.expiries(id);
        uint256 version = names.registrationVersions(id);
        ForwardingNameReceiver recipient = new ForwardingNameReceiver(names, bob);

        vm.prank(alice);
        names.safeTransferFrom(alice, address(recipient), id);

        assertEq(recipient.resolutionDuringCallback(), address(recipient));
        assertEq(names.ownerOf(id), bob);
        assertEq(names.resolve("alice"), bob);
        assertEq(names.expiries(id), expiry);
        assertEq(names.registrationVersions(id), version);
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

    function test_TreasuryAuthorityChangesOnlyAfterOwnershipAcceptance() public {
        uint256 id = _registerAlice();
        uint256 version = names.registrationVersions(id);
        vm.prank(owner);
        names.transferOwnership(bob);
        assertEq(names.owner(), owner);
        assertEq(names.pendingOwner(), bob);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        names.acceptOwnership();

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        names.withdraw();
        assertEq(address(names).balance, P5);

        uint256 initialOwnerBalance = owner.balance;
        vm.prank(owner);
        names.withdraw();
        assertEq(owner.balance, initialOwnerBalance + P5);

        vm.prank(bob);
        names.acceptOwnership();
        assertEq(names.owner(), bob);
        assertEq(names.pendingOwner(), address(0));

        vm.prank(alice);
        names.renew{value: P5}("alice", 1, version);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        names.withdraw();
        assertEq(address(names).balance, P5);

        uint256 newOwnerBalance = bob.balance;
        vm.prank(bob);
        names.withdraw();
        assertEq(bob.balance, newOwnerBalance + P5);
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

    function test_ConstructorRejectsUnexpectedNamespace() public {
        vm.expectRevert(GL1Names.InvalidNamespace.selector);
        new GL1Names(".gl1", P3, P4, P5);

        vm.expectRevert(GL1Names.InvalidNamespace.selector);
        new GL1Names("GL1", P3, P4, P5);

        vm.expectRevert(GL1Names.InvalidNamespace.selector);
        new GL1Names("", P3, P4, P5);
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
        assertEq(names.tld(), "gl1");
        bytes memory metadata = abi.encodePacked(
            '{"name":"alice.gl1","description":"GenesisL1 name","attributes":[{"trait_type":"expires",',
            '"display_type":"date","value":',
            Strings.toString(vm.getBlockTimestamp() + YEAR),
            "}]}"
        );
        assertEq(names.tokenURI(id), string.concat("data:application/json;base64,", Base64.encode(metadata)));
    }
}

// No ERC721Receiver hook. Exact-payment registration can still mint to this contract.
contract RefundRecipient {
    GL1Names private immutable _registry;
    bool private immutable _rejectRefunds;
    uint256 public refundsReceived;

    constructor(GL1Names registry, bool rejectRefunds) {
        _registry = registry;
        _rejectRefunds = rejectRefunds;
    }

    receive() external payable {
        require(!_rejectRefunds, "Refund rejected");
        ++refundsReceived;

        _expectReentrancyGuard(abi.encodeCall(GL1Names.register, ("nested", 1, bytes32(uint256(1)))));
        _expectReentrancyGuard(abi.encodeCall(GL1Names.renew, ("alice", 1, 1)));
    }

    function _expectReentrancyGuard(bytes memory data) private {
        (bool ok, bytes memory result) = address(_registry).call{value: 10 ether}(data);
        require(!ok && bytes4(result) == ReentrancyGuard.ReentrancyGuardReentrantCall.selector, "Expected guard");
    }
}

contract ForwardingNameReceiver is IERC721Receiver {
    GL1Names private immutable _registry;
    address private immutable _recipient;
    address public resolutionDuringCallback;

    constructor(GL1Names registry, address recipient) {
        _registry = registry;
        _recipient = recipient;
    }

    function onERC721Received(address, address, uint256 id, bytes calldata) external returns (bytes4) {
        require(msg.sender == address(_registry), "Unexpected NFT contract");
        resolutionDuringCallback = _registry.resolve(_registry.nameOf(id));
        _registry.transferFrom(address(this), _recipient, id);
        return IERC721Receiver.onERC721Received.selector;
    }
}
