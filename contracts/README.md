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

**FirstTensor** (`https://evm.genesisl1.firsttensor.com`) and **Vicky** (`https://evm.vicky.gl1infra.online`) are the fixed settlement pair. Vicky is the default read RPC, while FirstTensor remains the suggested wallet RPC. The official Genesis RPC (`https://rpc.genesisl1.org`) is a connectivity fallback only. Recovery waits when either settlement provider is unavailable, behind, or inconsistent. A third provider cannot override a conflict.

- **Canonical evidence.** Both providers must report chain ID 29 and agree on the numbered inclusion block and its hash, the transaction at the claimed index, the receipt status, and the ordered logs. They must also agree on the immediately linked descendant. Recovery rechecks the relevant signing anchors and numbered blocks before settlement. Multi-RPC agreement is not cryptographically authenticated finality and does not rely on `safe` or `finalized` RPC tags.
- **Operation checks.** Recovery verifies the configured registry and saved sender, destination, calldata, value, and nonce binding. Success also requires the operation-specific event. The policy applies to Commit, Reveal, renewals, transfers, address updates, and primary-name updates, including replacement, revert, and cancellation handling. Relevant registry state reads are pinned to an agreed block.
- **Bounded recovery.** Each attempt has a shared **56-read budget** across both providers, with capacity reserved for mandatory settlement and canonical rechecks. Genesis recovery uses a shared 15-second deadline, with historical replacement scanning limited to the first 10 seconds. Anvil retains its original deadlines. History scans resume from corroborated checkpoints. Where providers disagree, report incomplete evidence, or run out of time or requests, the unresolved record remains available for another check. The application never resubmits automatically.
- **Commitment lifecycle.** The current state and commitment history must agree at a pinned checkpoint with a linked descendant. A **five-minute freshness ceiling** rejects stale checkpoints. Browser time is used only to reject stale or future evidence, while expiry requires the agreed block timestamp to be strictly greater than the verified deadline. History progresses in batches of up to 2,048 blocks.
- **Hashless Commit and manual review.** When the wallet hash was lost, paired event discovery may locate a candidate in one attempt. A later attempt verifies the receipt and lifecycle state. This can establish that a commitment exists without binding the candidate hash or nonce to the original wallet request. Manual transaction hashes stay review-only unless independently bound to the saved wallet request through the original hash or a corroborated replacement nonce. Discovery alone cannot authorize discard, and unavailable receipts or conflicting evidence leave the attempt unresolved.
- **Expired hashless Commit.** Expiry at a verified block leaves the original wallet submission unresolved. Reveal and Discard are unavailable, and the retained registration still blocks other writes from that account. Keep the browser record and use **Check pending commitment** to check for a later on-chain recommit. Read-only features remain available.
- **Local safeguards.** Pending records are scoped by deployment and account. Recovery rechecks the wallet session and saved record before updating storage. Account-level Web Locks coordinate tabs. An unresolved Reveal blocks discard, including after expiry. A verified Reveal revert or cancellation preserves the commitment secret. Reveal calldata goes to the selected wallet for submission. Wallet-controlled simulation remains subject to the wallet’s RPC configuration.

## Genesis L1 deployment

| Field | Verified value |
| --- | --- |
| Chain and namespace | Genesis L1 EVM, chain ID 29, `.gl1` |
| Registry | `0x37fC8a647Ef9b366ee9c9181Ca739439c9d292DF` |
| Administrator | `0xB6466d6aEdE44f18cbCb6BAdd777C62e35B49b92` |
| Creation transaction | `0xe60f9292dd357b416214f3f5f298c27941782fbbfa3b519c5946f46717fc2d8c` |
| Deployment block | 14,091,743 |
| Block hash | `0x8a8b64fc95407b3d42ffdfc48313c06e76677737038f7088062ae8858e6a0eed` |
| Deployment time | 2026-11-24 18:18:56 UTC |
| Reference commit | `f71b5b2` |
| Runtime | 13,586 bytes |
| Runtime SHA-256 | `627881a492bcfc5fbdaa06451ddd4850d1a0901dc39d19222ca9e3527c628f4d` |

FirstTensor and Vicky agreed on the chain ID, creation transaction, successful receipt, ordered logs, canonical block, and linked descendant. Both providers confirmed the approved runtime fingerprint, administrator, namespace, annual prices of 100,000 / 20,000 / 750 / 150 / 15 L1 for one / two / three / four / five or more characters, and a zero `shortNamesReleaseAt()` at both deployment and a later shared block. One- and two-character names remain reserved.

For a static read-only build, stage the HTML, `src/`, `assets/`, and `public/` files, then set `walletNetworkMode` to `'production'` in the staged copy of [`src/js/registry.local.js`](../src/js/registry.local.js). Serve the staged directory over HTTPS or localhost. The repository checkout defaults to Local Anvil. Production search uses Vicky and validates the chain ID and the registry's ABI 5.1 runtime fingerprint with block-hash-pinned reads. The resolver SDK accepts a compatible Genesis L1 RPC for forward and reverse lookups.

Public signing is off by default. At the top-level secure origin `https://helyxnames.helyxlab.workers.dev`, the production build keeps status checks and verified reconciliation available while signing is paused. Recovery requires the original browser profile, origin, and wallet account. Keep the browser's site data, including the locally stored registration secret. After separate activation approval, public signing at that origin requires a valid Genesis L1 wallet session and the same preflight and settlement checks as private testing. The private account allowlist applies only to the isolated loopback build.

Before release, validate CORS and read behavior from the intended frontend origin. Validate settlement and recovery against the deployed registry under separate authorization, including rejection, replacement, cancellation, slow or conflicting responses, reload, and a second tab. Public frontend signing has been approved and enabled in the production package. The repository defaults remain disabled. See the [mainnet validation record](#mainnet-validation--2026-11-24) for release approvals. The [Foundry deployment script](script/Deploy.s.sol) remains available as a reference for constructor and signer checks.

<a id="m53-private-mainnet-testing"></a>

## Private mainnet testing

After review, prepare a fresh static staging directory inside the isolated test environment. Run these commands from the reviewed Helyx Names checkout.

```sh
stage="/path/to/isolated-test-environment/private-mainnet"
mkdir "$stage" &&
  cp -R index.html about.html developers.html legal.html licenses.html src assets public "$stage/"
```

In the staged copy of `src/js/registry.local.js`, set `walletNetworkMode` to `'production'` and populate `privateGenesisTestAccounts` with the approved 20-byte EVM addresses. Keep those addresses in the isolated copy. Leave `genesisRegistry.writesEnabled` set to `false`. Serve the files from loopback.

```sh
python3 -m http.server 8766 --bind 127.0.0.1 --directory "$stage"
```

Open `http://127.0.0.1:8766` as a top-level page. Use a browser with Web Locks and a dedicated, approved test wallet on Genesis L1 chain 29. A different origin, an empty or invalid allowlist, an unlisted account, or the wrong chain blocks wallet transaction requests. Check those cases before requesting separate approval for live transactions. Preserve this origin and the browser profile’s storage so pending records and Reveal secrets remain recoverable.

Before signing, the frontend checks both fixed providers against the verified deployment block and runtime, pins operation state to a recent block with a linked descendant, and checks the wallet RPC against the signing block and runtime. The five-minute checkpoint freshness ceiling also applies to this preflight. The wallet can change transaction fields before signing. Verify the displayed chain, account, registry, action, value, and fees in the wallet. A provider disagreement or unavailable required RPC blocks preflight or leaves an already submitted intent pending. Use the original allowlisted wallet and the recovery controls before retrying an interrupted operation.

Genesis signing preflight has its own **15-second deadline** from the initial wallet authorization check through the paired rechecks and final authorization check. Each wallet read gets at most ten seconds or the time remaining, whichever is shorter. The wallet transaction request must start before the deadline, and the existing 56-read cap still applies to the paired RPC work. Discovery, quotes, and post-submission settlement and recovery use their own checks and deadlines. The signing deadline does not time out the wallet's approval or broadcast once the request has started.

If the final signing guard fails after the frontend saves a pending record, the frontend can restore the prior record or remove a newly created record while holding the account lock. It does so only when the stored record still matches exactly and the wallet request has yet to begin. A storage error or intervening change leaves the record for recovery.

This browser gate controls the staged frontend. The on-chain registry remains callable independently, and the gate assumes a trusted local server, browser profile, and wallet. The approved multi-RPC trust model still applies.

## Mainnet validation — 2026-11-24

Private mainnet testing was performed on Genesis L1 chain ID 29 using GL1Names 5.1, the isolated frontend, and Rabby.

| Operation | Result |
| --- | --- |
| Commit–Reveal registration | Passed |
| My Names ownership lookup | Passed |
| Renewal | Passed |
| Set and clear resolution address | Passed |
| Set and clear primary name | Passed |
| Primary name without NFT ownership | Passed |
| NFT transfer and return | Passed |
| Forward and reverse resolution | Passed |
| Administrator withdrawal via Remix | Passed |

Two names were registered: `helyx.gl1` and `lucas.gl1`. The latter was renewed for an additional year and used for address and ownership management tests.

Representative mainnet transactions:

| Operation | Transaction hash |
| --- | --- |
| First Commit | `0x06c76652baa095eb31fbcef7ce7b754cdad99b1dc7f4aade357c3d9724e9d06b` |
| First registration | `0x2189fbe44173c7a1b7f6ec62c79ab0644a318c900d416a6fc56cf6c94cece940` |
| Second registration | `0xe6e21aa21ba79f398fa1e4970b919c0c9391b68db7eb2eb0da97c77d3074b30e` |
| Renewal | `0xefa018fb7e385f7d31d24aefdd317b7f2cafa137d9d8539b10d3d764c74a7e54` |

The first Commit exposed a recovery timeout under real RPC latency. Commit `7990cd1` extended the Genesis recovery deadline from five to fifteen seconds without increasing the 56-read cap. The original commitment was recovered without resubmission, and subsequent registrations succeeded.

FirstTensor and Vicky agreed on final name ownership, forward resolution, expiry, and primary-name state. The administrator withdrawal recovered 45 L1 in registration and renewal payments. Subsequent checks confirmed a zero registry balance, preserved resolution, unchanged runtime fingerprint, the expected administrator, and no pending ownership transfer.

Subsequent security and SDK validation introduced additional regression tests and corrective changes. The resolver SDK was tested against FirstTensor and Vicky using Node.js and a local browser origin.

The automated validation recorded at this stage includes 409 passing JavaScript tests and 83 passing Solidity tests, including fuzz and invariant testing. Commit `0a6a474` introduced public transaction authorization and a recovery-capable pause. Private Rabby testing of this version confirmed a primary-name update and successful Commit–Reveal registration of `helyxlab.gl1`. The paused frontend was deployed to the public HTTPS origin, all 31 published assets matched the staged package, and both settlement RPCs returned chain ID 29 from the browser. Not all transaction operations were repeated with real wallets on this revision.

### Release validation and remaining limitations

- Completed: public paused-mode validation, asset integrity checks, and browser connectivity to both settlement RPCs.
- Completed: targeted private mainnet validation of the latest authorization changes.
- Completed on 2026-11-25: maintainer acceptance of the documented residual risks, including the unresolved hashless commitment limitation.
- Completed on 2026-11-25: public signing approval, production activation, and successful Rabby primary-name update restoring `helyx.gl1` at the approved HTTPS origin.
- Completed: integrity verification of all 31 active production assets against the staged `400bf8e-active` package.
- A recovery-capable paused package is retained for maintenance. Paused-mode operation was validated before activation; live recovery across an active-to-paused deployment remains untested.
- Public Commit–Reveal and other management operations were not individually repeated on the public origin; private mainnet and automated validation remain the recorded evidence for those paths.
- Preserve fail-closed recovery behavior and document remaining untested scenarios.

Successful private mainnet tests do not constitute an independent security audit or cryptographically authenticated consensus finality. Live rejection, replacement, cancellation, and deliberately induced provider conflicts have not been established by this validation record.

## Frontend maintenance — 2026-11-30

Commit `44a6726` unified the Helyx Names visual identity across the public website and repository using the official SVG shared with Helyx Names Snap.

- All 417 JavaScript tests passed.
- All 31 published assets matched the staged `44a6726-active` package through SHA-256 verification.
- The updated website was visually checked and approved by the maintainer in Brave.
- The production configuration, JavaScript implementation and registry contracts were unchanged.
- The preceding `2a7e133-active` package was retained for rollback.

This maintenance update does not constitute new live transaction or contract validation.

## Registry and administrator behavior

- Labels contain 1–63 lowercase ASCII letters, digits, or hyphens, with no leading or trailing hyphen. Names of one and two characters are reserved at deployment. Registration and renewal are in whole years, from one to ten, subject to the ten-year expiration limit. Anyone can renew a name during its renewal window. Expired names have a 30-day renewal grace period before becoming available again.
- The active NFT owner can change or clear forward resolution. A transfer resets resolution to the new owner. Expired names cannot be transferred. Safe transfers to contracts require ERC-721 receiver support. Initial registration mints directly, so a contract registrant must be able to manage the NFT. Overpayments revert if the payer rejects the refund.
- The creation sender is the initial administrator. The owner can update prices and withdraw accumulated native L1. To rotate the owner, call `transferOwnership()`, verify `pendingOwner()`, and have the incoming owner call `acceptOwnership()`. Confirm both final values and rehearse the recipient’s ability to receive withdrawals. Ownership renunciation is disabled.
- Reserved names start at annual prices of 100,000 L1 for one character and 20,000 L1 for two. Changing those prices does not open registration. The administrator can schedule one irreversible future opening with `scheduleShortNamesRelease()`. Short-name commitments must be made at or after that opening. Commitments require a 60-second wait and expire after 24 hours.
