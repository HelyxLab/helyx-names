// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {GL1Names} from "../src/GL1Names.sol";

contract GL1NamesReverseTest is Test {
    GL1Names private names;
    uint256 private id;
    address private constant ALICE = address(0xA1);
    address private constant BOB = address(0xB0B);
    address private constant CAROL = address(0xC0);
    uint256 private constant PRICE = 10 ether;
    bytes32 private constant SECRET = bytes32(uint256(1));

    function setUp() public {
        names = new GL1Names("gl1", 150 ether, 50 ether, PRICE);
        vm.deal(ALICE, 100 ether);
        vm.deal(BOB, 100 ether);
        id = _register(ALICE, "alpha", SECRET);
    }

    function _register(address registrant, string memory label, bytes32 secret) private returns (uint256) {
        bytes32 commitment = names.makeCommitment(registrant, label, 1, secret);
        vm.prank(registrant);
        names.commit(commitment);
        vm.warp(block.timestamp + names.MIN_COMMITMENT_AGE());
        vm.prank(registrant);
        return names.register{value: PRICE}(label, 1, secret);
    }

    function _select(address account, string memory label) private {
        vm.prank(account);
        names.setPrimaryName(label);
    }

    function _pointAlpha(address target) private {
        vm.prank(ALICE);
        names.setAddr("alpha", target);
    }

    function test_SelectPrimaryAndReadCanonicalName() public {
        assertEq(names.reverseResolve(ALICE), "");
        vm.expectEmit(true, true, false, false, address(names));
        emit GL1Names.PrimaryNameSet(ALICE, id);
        _select(ALICE, "alpha");
        assertEq(names.reverseResolve(ALICE), "alpha.gl1");
        assertEq(names.resolve("alpha"), ALICE);
        assertEq(names.ownerOf(id), ALICE);
    }

    function test_OnlyResolvedAccountCanSelectOrClear() public {
        _pointAlpha(BOB);
        vm.prank(ALICE);
        names.approve(CAROL, id);
        _select(BOB, "alpha");
        assertEq(names.reverseResolve(BOB), "alpha.gl1");
        assertEq(names.ownerOf(id), ALICE);

        address[4] memory ineligible = [ALICE, CAROL, address(0xD0), names.owner()];
        for (uint256 i; i < ineligible.length; ++i) {
            vm.prank(ineligible[i]);
            vm.expectRevert(GL1Names.InvalidPrimaryName.selector);
            names.setPrimaryName("alpha");
            vm.prank(ineligible[i]);
            names.clearPrimaryName();
        }
        assertEq(names.reverseResolve(BOB), "alpha.gl1");
    }

    function test_ReplaceAndClearPrimary() public {
        _register(ALICE, "bravo", SECRET);
        _select(ALICE, "alpha");
        _select(ALICE, "bravo");
        assertEq(names.reverseResolve(ALICE), "bravo.gl1");
        assertEq(names.resolve("alpha"), ALICE);
        assertEq(names.resolve("bravo"), ALICE);

        vm.expectEmit(true, false, false, false, address(names));
        emit GL1Names.PrimaryNameCleared(ALICE);
        vm.prank(ALICE);
        names.clearPrimaryName();
        vm.prank(ALICE);
        names.clearPrimaryName();
        assertEq(names.reverseResolve(ALICE), "");
        assertEq(names.resolve("bravo"), ALICE);
    }

    function test_UnselectedNamesSharingAResolverDoNotInvalidatePrimary() public {
        uint256 otherId = _register(ALICE, "bravo", SECRET);
        _pointAlpha(BOB);
        vm.prank(ALICE);
        names.setAddr("bravo", BOB);
        _select(BOB, "alpha");

        vm.prank(ALICE);
        names.transferFrom(ALICE, CAROL, otherId);
        assertEq(names.reverseResolve(BOB), "alpha.gl1");
        assertEq(names.resolve("bravo"), CAROL);
    }

    function test_ResolverChangesRequireFreshOptInButSameAddressPreservesIt() public {
        _pointAlpha(BOB);
        _select(BOB, "alpha");
        _pointAlpha(BOB);
        assertEq(names.reverseResolve(BOB), "alpha.gl1");

        _pointAlpha(CAROL);
        _select(CAROL, "alpha");
        assertEq(names.reverseResolve(BOB), "");
        _pointAlpha(address(0));
        assertEq(names.resolve("alpha"), address(0));
        assertEq(names.reverseResolve(CAROL), "");
        _pointAlpha(BOB);
        assertEq(names.reverseResolve(BOB), "");
        _select(BOB, "alpha");
        assertEq(names.reverseResolve(BOB), "alpha.gl1");
    }

    function test_TransferToCurrentResolverInvalidatesSelection() public {
        _pointAlpha(BOB);
        _select(BOB, "alpha");
        vm.prank(ALICE);
        names.transferFrom(ALICE, BOB, id);
        assertEq(names.resolve("alpha"), BOB);
        assertEq(names.reverseResolve(BOB), "");
        _select(BOB, "alpha");
        assertEq(names.reverseResolve(BOB), "alpha.gl1");
    }

    function test_SelfTransferOnlyInvalidatesIfItChangesResolution() public {
        _select(ALICE, "alpha");
        vm.prank(ALICE);
        names.transferFrom(ALICE, ALICE, id);
        assertEq(names.reverseResolve(ALICE), "alpha.gl1");

        _pointAlpha(BOB);
        _select(BOB, "alpha");
        vm.prank(ALICE);
        names.transferFrom(ALICE, ALICE, id);
        assertEq(names.resolve("alpha"), ALICE);
        assertEq(names.reverseResolve(BOB), "");
        assertEq(names.reverseResolve(ALICE), "");
    }

    function test_SafeTransferInvalidatesBeforeReceiverCanSelectAndForward() public {
        _select(ALICE, "alpha");
        PrimaryNameReceiver receiver = new PrimaryNameReceiver(names);
        vm.prank(ALICE);
        names.safeTransferFrom(ALICE, address(receiver), id);

        assertEq(receiver.priorPrimary(), "");
        assertEq(receiver.selectedDuringCallback(), "alpha.gl1");
        assertEq(names.ownerOf(id), BOB);
        assertEq(names.resolve("alpha"), BOB);
        assertEq(names.reverseResolve(address(receiver)), "");
        assertEq(names.reverseResolve(BOB), "");
    }

    function test_RejectedSafeTransferRollsBackInvalidation() public {
        _select(ALICE, "alpha");
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InvalidReceiver.selector, address(names)));
        names.safeTransferFrom(ALICE, address(names), id);
        assertEq(names.reverseResolve(ALICE), "alpha.gl1");
        assertEq(names.resolve("alpha"), ALICE);
    }

    function test_ExpiryBoundaryAndClearWhileExpired() public {
        _select(ALICE, "alpha");
        uint256 expiry = names.expiries(id);
        vm.warp(expiry);
        assertEq(names.reverseResolve(ALICE), "alpha.gl1");
        assertEq(names.resolve("alpha"), ALICE);
        vm.warp(expiry + 1);
        assertEq(names.reverseResolve(ALICE), "");
        assertEq(names.resolve("alpha"), address(0));
        assertEq(names.ownerOf(id), ALICE);
        vm.prank(ALICE);
        vm.expectRevert(GL1Names.InvalidPrimaryName.selector);
        names.setPrimaryName("alpha");
        vm.prank(ALICE);
        names.clearPrimaryName();
        assertEq(names.reverseResolve(ALICE), "");
    }

    function test_ContinuousRenewalPreservesPrimaryAndGraceRenewalDoesNotReviveIt() public {
        _pointAlpha(BOB);
        _select(BOB, "alpha");
        uint256 version = names.registrationVersions(id);
        vm.warp(uint256(names.expiries(id)) - 1);
        vm.prank(ALICE);
        names.renew{value: PRICE}("alpha", 1, version);
        assertEq(names.reverseResolve(BOB), "alpha.gl1");

        vm.warp(uint256(names.expiries(id)) + 1);
        assertEq(names.reverseResolve(BOB), "");
        vm.prank(ALICE);
        names.renew{value: PRICE}("alpha", 1, version);
        assertEq(names.resolve("alpha"), BOB);
        assertEq(names.reverseResolve(BOB), "");
        _select(BOB, "alpha");
        assertEq(names.reverseResolve(BOB), "alpha.gl1");
    }

    function test_ReregistrationWithSameTokenIdAndOwnerDoesNotRevivePrimary() public {
        _select(ALICE, "alpha");
        vm.warp(uint256(names.expiries(id)) + names.GRACE_PERIOD() + 1);
        assertEq(_register(ALICE, "alpha", bytes32(uint256(2))), id);
        assertEq(names.resolve("alpha"), ALICE);
        assertEq(names.reverseResolve(ALICE), "");
        _select(ALICE, "alpha");
        assertEq(names.reverseResolve(ALICE), "alpha.gl1");
    }

    function test_ReregistrationWithDifferentOwnerDoesNotRevivePrimaryWhenRepointed() public {
        _select(ALICE, "alpha");
        vm.warp(uint256(names.expiries(id)) + names.GRACE_PERIOD() + 1);
        assertEq(_register(BOB, "alpha", SECRET), id);
        assertEq(names.resolve("alpha"), BOB);
        assertEq(names.reverseResolve(BOB), "");
        vm.prank(BOB);
        names.setAddr("alpha", ALICE);
        assertEq(names.resolve("alpha"), ALICE);
        assertEq(names.reverseResolve(ALICE), "");
    }

    function test_InvalidNonexistentAndUnresolvedNamesCannotBeSelected() public {
        vm.startPrank(ALICE);
        vm.expectRevert(GL1Names.InvalidName.selector);
        names.setPrimaryName("alpha.gl1");
        vm.expectRevert(GL1Names.InvalidName.selector);
        names.setPrimaryName("");
        vm.expectRevert(GL1Names.InvalidPrimaryName.selector);
        names.setPrimaryName("nonexistent");
        vm.stopPrank();
        _pointAlpha(address(0));
        vm.prank(ALICE);
        vm.expectRevert(GL1Names.InvalidPrimaryName.selector);
        names.setPrimaryName("alpha");
        assertEq(names.reverseResolve(address(0)), "");
    }
}

contract PrimaryNameReceiver is IERC721Receiver {
    GL1Names private immutable _names;
    string public priorPrimary;
    string public selectedDuringCallback;

    constructor(GL1Names names_) {
        _names = names_;
    }

    function onERC721Received(address, address from, uint256 tokenId, bytes calldata) external returns (bytes4) {
        priorPrimary = _names.reverseResolve(from);
        _names.setPrimaryName(_names.nameOf(tokenId));
        selectedDuringCallback = _names.reverseResolve(address(this));
        _names.transferFrom(address(this), address(0xB0B), tokenId);
        return IERC721Receiver.onERC721Received.selector;
    }
}
