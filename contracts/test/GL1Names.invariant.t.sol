// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {GL1Names} from "../src/GL1Names.sol";

/// Faz chamadas aleatórias ao registro e acompanha receitas, saques e registros concluídos.
contract Handler is Test {
    GL1Names public names;
    uint256 public ghostPaid; // soma do que o contrato deveria ter recebido
    uint256 public ghostWithdrawn;
    bool public ghostWithdrawalFailed;
    mapping(uint256 => uint256) public ghostRegistrations;
    bool public ghostResolveBroken;
    bool public ghostShortReleaseBroken;
    uint256 private _commitNonce;

    string[] internal pool;
    address[3] internal actors = [address(0xA1), address(0xB2), address(0xC3)];

    constructor(GL1Names n) {
        names = n;
        pool.push("abc");
        pool.push("abcd");
        pool.push("alpha");
        pool.push("bravo");
        pool.push("charlie");
        pool.push("delta");
        pool.push("echo1");
        pool.push("golf");
        pool.push("q");
        pool.push("q0");
    }

    function poolLength() external view returns (uint256) {
        return pool.length;
    }

    function poolName(uint256 i) external view returns (string memory) {
        return pool[i];
    }

    function accounts() external view returns (address[3] memory) {
        return actors;
    }

    function register(uint256 idx, uint256 yrs, uint256 extra, uint256 who) external {
        string memory n = pool[idx % pool.length];
        yrs = bound(yrs, 1, 10);
        extra = bound(extra, 0, 5 ether);
        address a = actors[who % actors.length];
        uint256 cost = names.rentPrice(n, yrs);
        uint256 committedAt = vm.getBlockTimestamp();
        bytes32 secret = bytes32(++_commitNonce);
        bytes32 commitment = names.makeCommitment(a, n, yrs, secret);
        vm.prank(a);
        names.commit(commitment);
        vm.warp(committedAt + names.MIN_COMMITMENT_AGE());

        vm.deal(a, cost + extra);
        vm.prank(a);
        try names.register{value: cost + extra}(n, yrs, secret) returns (uint256 id) {
            ghostPaid += cost;
            ++ghostRegistrations[id];
            if (bytes(n).length < 3) {
                uint256 openingTime = names.shortNamesReleaseAt();
                if (openingTime == 0 || committedAt < openingTime) ghostShortReleaseBroken = true;
            }
        } catch {
            vm.prank(a);
            names.cancelCommitment(commitment);
        }
    }

    function renew(uint256 idx, uint256 yrs, uint256 extra, uint256 who) external {
        string memory n = pool[idx % pool.length];
        yrs = bound(yrs, 1, 10);
        extra = bound(extra, 0, 5 ether);
        address a = actors[who % actors.length];
        uint256 cost = names.rentPrice(n, yrs);
        uint256 version = names.registrationVersions(names.idOf(n));
        vm.deal(a, cost + extra);
        vm.prank(a);
        try names.renew{value: cost + extra}(n, yrs, version) {
            ghostPaid += cost;
        } catch {}
    }

    function transferName(uint256 idx, uint256 who) external {
        string memory n = pool[idx % pool.length];
        uint256 id = names.idOf(n);
        address to = actors[who % actors.length];
        try names.ownerOf(id) returns (address o) {
            vm.prank(o);
            try names.transferFrom(o, to, id) {
                // se a transferência deu certo, o nome apontava para o novo dono
                if (names.resolve(n) != to) ghostResolveBroken = true;
            } catch {}
        } catch {}
    }

    function setResolver(uint256 idx, uint256 who) external {
        string memory label = pool[idx % pool.length];
        try names.ownerOf(names.idOf(label)) returns (address tokenOwner) {
            vm.prank(tokenOwner);
            try names.setAddr(label, actors[who % actors.length]) {} catch {}
        } catch {}
    }

    function selectPrimaryName(uint256 idx) external {
        string memory label = pool[idx % pool.length];
        address resolved = names.resolve(label);
        if (resolved == address(0)) return;
        vm.prank(resolved);
        names.setPrimaryName(label);
    }

    function clearPrimaryName(uint256 who) external {
        vm.prank(actors[who % actors.length]);
        names.clearPrimaryName();
    }

    function passTime(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 400 days));
    }

    function scheduleShortRelease(uint256 delay) external {
        if (names.shortNamesReleaseAt() != 0) return;
        uint256 openingTime = block.timestamp + bound(delay, 1, 400 days);
        vm.prank(names.owner());
        names.scheduleShortNamesRelease(openingTime);
    }

    function withdraw() external {
        address treasury = names.owner();
        uint256 beforeWithdrawal = treasury.balance;
        vm.prank(treasury);
        try names.withdraw() {
            ghostWithdrawn += treasury.balance - beforeWithdrawal;
        } catch {
            ghostWithdrawalFailed = true;
        }
    }
}

contract GL1NamesInvariantTest is Test {
    GL1Names names;
    Handler handler;

    function setUp() public {
        vm.prank(address(0xD0)); // Tesouraria EOA que pode receber L1.
        names = new GL1Names("gl1", 750 ether, 150 ether, 15 ether);
        handler = new Handler(names);
        targetContract(address(handler));
    }

    /// o saldo do contrato é exatamente o que foi cobrado menos o que foi sacado
    function invariant_BalanceEqualsPaymentsMinusWithdrawals() public view {
        assertFalse(handler.ghostWithdrawalFailed());
        assertEq(address(names).balance, handler.ghostPaid() - handler.ghostWithdrawn());
    }

    /// nenhum nome expira a mais de 10 anos no futuro
    function invariant_ExpiryNeverBeyondMax() public view {
        for (uint256 i = 0; i < handler.poolLength(); i++) {
            uint256 id = names.idOf(handler.poolName(i));
            assertLe(uint256(names.expiries(id)), block.timestamp + 10 * 365 days);
        }
    }

    function invariant_VersionTracksRegistrationsAndExpiredNamesDoNotResolve() public view {
        for (uint256 i = 0; i < handler.poolLength(); i++) {
            string memory label = handler.poolName(i);
            uint256 id = names.idOf(label);
            assertEq(names.registrationVersions(id), handler.ghostRegistrations(id));
            if (block.timestamp > names.expiries(id)) assertEq(names.resolve(label), address(0));
        }
    }

    /// transferência nunca deixa a resolução apontando para o dono antigo
    function invariant_TransferNeverLeavesStaleResolution() public view {
        assertFalse(handler.ghostResolveBroken());
    }

    function invariant_NonemptyReverseResolutionMatchesActiveForwardResolution() public view {
        address[3] memory accounts = handler.accounts();
        uint256 labelCount = handler.poolLength();
        for (uint256 i; i < accounts.length; ++i) {
            bytes memory fullName = bytes(names.reverseResolve(accounts[i]));
            if (fullName.length == 0) continue;
            bool found;
            for (uint256 j; j < labelCount; ++j) {
                string memory label = handler.poolName(j);
                if (keccak256(bytes(string.concat(label, ".gl1"))) == keccak256(fullName)) {
                    assertEq(names.resolve(label), accounts[i]);
                    found = true;
                    break;
                }
            }
            assertTrue(found, "reverse name is outside the registered label pool");
        }
    }

    function invariant_ShortRegistrationRequiresPostOpeningCommit() public view {
        assertFalse(handler.ghostShortReleaseBroken());
        uint256 openingTime = names.shortNamesReleaseAt();
        if (openingTime == 0 || block.timestamp < openingTime) {
            assertEq(names.registrationVersions(names.idOf("q")), 0);
            assertEq(names.registrationVersions(names.idOf("q0")), 0);
        }
    }
}
