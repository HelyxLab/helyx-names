# GL1Names contract and deployment guide

GL1Names 5.1 is the ERC-721 registry for the `.gl1` namespace on Genesis L1 EVM, chain ID 29. The approved build uses Solidity 0.8.24, the Paris EVM target, optimizer enabled with 200 runs, and OpenZeppelin Contracts v5.0.2. Foundry dependencies are pinned in [foundry.lock](foundry.lock).

## Build and test

With the repository submodules initialized, run these commands from `contracts/`.

```sh
forge build
forge test -vv
```

The suite includes unit, fuzz, and invariant tests. The [root README](../README.md) covers frontend development and JavaScript tests.

## Genesis transaction settlement

**FirstTensor** (`https://evm.genesisl1.firsttensor.com`) and **Vicky** (`https://evm.vicky.gl1infra.online`) are the fixed settlement pair. The official Genesis RPC (`https://rpc.genesisl1.org`) is a connectivity fallback only. Recovery waits when either settlement provider is unavailable, behind, or inconsistent. A third provider cannot override a conflict.

- **Canonical evidence.** Both providers must report chain ID 29 and agree on the numbered inclusion block and its hash, the transaction at the claimed index, the receipt status, and the ordered logs. They must also agree on the immediately linked descendant. Recovery rechecks the relevant signing anchors and numbered blocks before settlement. Multi-RPC agreement is not cryptographically authenticated finality and does not rely on `safe` or `finalized` RPC tags.
- **Operation checks.** Recovery verifies the configured registry and saved sender, destination, calldata, value, and nonce binding. Success also requires the operation-specific event. The policy applies to Commit, Reveal, renewals, transfers, address updates, and primary-name updates, including replacement, revert, and cancellation handling. Relevant registry state reads are pinned to an agreed block.
- **Bounded recovery.** Each attempt has a shared **56-read budget** across both providers, with capacity reserved for mandatory settlement and canonical rechecks. History scans resume from corroborated checkpoints. Where providers disagree, report incomplete evidence, or run out of time or requests, the unresolved record remains available for another check. The application never resubmits automatically.
- **Commitment lifecycle.** The current state and commitment history must agree at a pinned checkpoint with a linked descendant. A **five-minute freshness ceiling** rejects stale checkpoints. Browser time is used only to reject stale or future evidence, while expiry requires the agreed block timestamp to be strictly greater than the verified deadline. History progresses in batches of up to 2,048 blocks.
- **Hashless Commit and manual review.** When the wallet hash was lost, paired event discovery may locate a candidate in one attempt. A later attempt verifies the receipt and lifecycle state. This can establish that a commitment exists without binding the candidate hash or nonce to the original wallet request. Manual transaction hashes stay review-only unless independently bound to the saved wallet request through the original hash or a corroborated replacement nonce. Discovery alone cannot authorize discard, and unavailable receipts or conflicting evidence leave the attempt unresolved.
- **Local safeguards.** Pending records are scoped by deployment and account. Recovery rechecks the wallet session and saved record before updating storage. Account-level Web Locks coordinate tabs. An unresolved Reveal blocks discard, including after expiry. A verified Reveal revert or cancellation preserves the commitment secret. Reveal calldata goes to the selected wallet for submission. Wallet-controlled simulation remains subject to the wallet’s RPC configuration.

## Mainnet preparation

Production writes are disabled and the production deployment is unconfigured. Follow the [roadmap](../README.md#roadmap) for the order of review and approvals.

1. **Approve and rehearse the deployment inputs.** Use Remix and Rabby for the planned signing flow. Compare the unsigned creation payload with the approved Foundry build and constructor arguments. The constructor takes `gl1` without the dot. Prices are positive integers denominated in native L1 base units, with 18 decimals. The proposed annual prices are 750 L1 for three characters, 150 L1 for four, and 15 L1 for five or more. Verify the final amounts, signer, chain identity, admission, transaction type, and fees in rehearsal before requesting mainnet authorization. The [Foundry deployment script](script/Deploy.s.sol) enforces chain ID 29, the external `.gl1` namespace, valid prices, and signer consistency.
2. **Verify live RPC and browser behavior.** From the intended frontend origin, verify both settlement endpoints’ CORS, timeouts, numbered and block-hash-pinned reads, historical logs, and commitment probe responses. Rehearse with the intended wallet, including rejection, replacement, cancellation, slow or conflicting responses, reload, and recovery in a second tab. Existing public RPC probes and local wallet tests cover parts of this work. Genesis browser and deployed-registry validation remain pending.
3. **Verify the deployed registry after separately authorized creation.** Record the address, creation transaction hash and receipt, canonical block, and approved runtime fingerprint. Read back `owner()`, `tld()`, all five prices, and `shortNamesReleaseAt()`. The release timestamp starts at zero. Validate registry reads, settlement, and recovery against the deployed contract before separately authorizing production writes. Resolve an ambiguous creation outcome by checking the receipt and signer nonce before any further submission.

## Registry and administrator behavior

- Labels contain 1–63 lowercase ASCII letters, digits, or hyphens, with no leading or trailing hyphen. Names of one and two characters are reserved at deployment. Registration and renewal are in whole years, from one to ten, subject to the ten-year expiration limit. Anyone can renew a name during its renewal window. Expired names have a 30-day renewal grace period before becoming available again.
- The active NFT owner can change or clear forward resolution. A transfer resets resolution to the new owner. Expired names cannot be transferred. Safe transfers to contracts require ERC-721 receiver support. Initial registration mints directly, so a contract registrant must be able to manage the NFT. Overpayments revert if the payer rejects the refund.
- The creation sender is the initial administrator. The owner can update prices and withdraw accumulated native L1. To rotate the owner, call `transferOwnership()`, verify `pendingOwner()`, and have the incoming owner call `acceptOwnership()`. Confirm both final values and rehearse the recipient’s ability to receive withdrawals. Ownership renunciation is disabled.
- Reserved names start at annual prices of 100,000 L1 for one character and 20,000 L1 for two. Changing those prices does not open registration. The administrator can schedule one irreversible future opening with `scheduleShortNamesRelease()`. Short-name commitments must be made at or after that opening. Commitments require a 60-second wait and expire after 24 hours.
