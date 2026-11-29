<img src="assets/images/helyx-avatar.svg" width="72" height="72" alt="Helyx Names logo">

# Helyx Names

Helyx Names is an independent on-chain naming service built for the Genesis L1 EVM. It maps human-readable `.gl1` names to EVM addresses and lets an address choose a primary name for reverse resolution.

**Status:** Live on Genesis L1 mainnet. GL1Names 5.1 is deployed on Genesis L1 EVM at `0x37fC8a647Ef9b366ee9c9181Ca739439c9d292DF`. Private mainnet testing has validated registration, renewal, transfers, address management, and primary names. The [public frontend](https://helyxnames.helyxlab.workers.dev) supports public transactions on Genesis L1.

## MVP

- Register expiring names through Commit–Reveal and hold them as ERC-721 tokens.
- Renew and transfer names, and set or clear their forward-resolution address.
- Set or clear a primary name. A name can be selected by the address it resolves to.
- Search for .gl1 names or discover the primary name of an EVM address using the integrated search selector, without connecting a wallet.
- Look up names and addresses programmatically with the read-only resolver SDK.

## Unified Search

The search selector switches between two lookup modes:

- **.gl1:** Check name availability, registration details, forward resolution, and primary-name status when applicable.
- **EVM:** Look up the primary .gl1 name associated with a Genesis L1 EVM address.

Both modes work without a connected wallet. Existing name validation and registration restrictions remain unchanged. Address lookups distinguish an unset primary name from a registry communication failure.

Reverse lookup requires a compatible GL1Names 5.1 deployment. Local development with GL1Names 5.0 retains name-only search.

## Architecture and security

The static HTML, CSS, and JavaScript frontend connects to an EVM wallet and reads the Solidity registry over JSON-RPC. A persistent backend is unnecessary. Local development uses Anvil.

For Genesis, the settlement policy requires agreement between FirstTensor and Vicky on transaction evidence and canonical block history. Provider agreement depends on those RPC operators and does not cryptographically authenticate consensus finality. Recovery retains unresolved records and registration secrets, checks wallet sessions, and coordinates browser tabs with Web Locks. The [settlement and deployment guide](contracts/README.md) describes the checks, trust assumptions, and release requirements.

## Developer integration

Use `createGl1Resolver()` from [`src/js/resolver-sdk.js`](src/js/resolver-sdk.js) for forward and reverse lookups. Supply the registry address and a Genesis L1 RPC URL that supports block-hash-pinned reads, or inject a trusted provider. Remote URLs require HTTPS. HTTP is allowed for `localhost`, `127.0.0.1`, and `[::1]` for development.

The SDK uses one RPC source. Block pinning and runtime verification still depend on that source to report accurate, current chain state. The SDK performs read-only lookups. Transaction settlement separately requires agreement from FirstTensor and Vicky. See the [developer guide](developers.html) and [settlement policy](contracts/README.md#genesis-transaction-settlement).

## Local development

Use Node.js 22 or later, Python 3, and Foundry with Solidity 0.8.24. Clone the repository with its Git submodules, or initialize them from an existing checkout.

```sh
git submodule update --init --recursive
node --test --experimental-test-isolation=none tests/*.test.mjs
(cd contracts && forge test)
python3 -m http.server 8000 --bind 127.0.0.1
```

Open [localhost:8000](http://127.0.0.1:8000). Name operations require a local Anvil chain and a registry matching [the local configuration](src/js/registry.local.js). Use a disposable development wallet. Keep the local chain and configuration separate from Genesis L1.

## Validation

The latest recorded validation includes 417 passing JavaScript tests and 83 previously passing Solidity tests. Unified Search has been validated through automated tests and browser-based lookups on Genesis L1. Private mainnet operations, browser-based lookups, and the public paused frontend have been validated. Public transaction signing and settlement have been validated with Rabby through a successful primary-name update.

Automated tests and private mainnet validation do not constitute an independent security audit. See the [validation record and remaining release requirements](contracts/README.md#mainnet-validation--2026-11-24).

## Roadmap

| Milestone | Status | Scope |
| --- | --- | --- |
| M1 · MVP and compatibility | Complete | Local registry and wallet validation, SDK, and read-only Genesis L1 compatibility review. |
| M2 · Multi-RPC settlement | Complete | M2.1 policy, M2.2 paired evidence, M2.3 shared recovery, M2.4 operation settlement, and M2.5 automated validation and documentation. |
| M3 · Deployment preparation | Complete | Rehearse and review the approved build, signer, constructor settings, fees, and wallet flow. |
| M4 · Deployment and verification | Complete | Verify the creation receipt, address, runtime fingerprint, administrator, and registry settings on Genesis L1. |
| M5 · Deployed registry validation | Complete | Private mainnet operations, SDK validation, security review, corrective changes, and integrated read-only validation. Remaining release risks are documented. |
| M6 · Release readiness | Complete | Production activation, public transaction validation, documented residual risks, and recovery-capable maintenance configuration. |
| M7 · Launch & Community Feedback | Pending | Public launch, ecosystem outreach, developer integration, and initial community feedback. |
| M8 · Wallet Integration & Interoperability | In progress | MetaMask Snap for forward and reverse .gl1 resolution, security validation, wallet integration, and ecosystem interoperability. |

## Documentation

- [Settlement and deployment guide](contracts/README.md)
- [Developer guide](developers.html)
- [About Helyx Names](about.html)
- [Legal & Transparency](legal.html)
- [Security policy](SECURITY.md)

## License

Helyx Names is released under the [MIT License](LICENSE). Third-party components retain their respective [license notices](licenses.html).
