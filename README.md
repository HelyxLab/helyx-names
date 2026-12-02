<p align="center">
  <img src="public/helyx-names-icon.svg" alt="Helyx Names" width="80">
</p>

<h1 align="center">Helyx Names</h1>

<p align="center">
  Your identity on Genesis L1.
</p>

<p align="center">
  <a href="https://helyxnames.helyxlab.workers.dev">Website</a> ·
  <a href="https://helyxnames.helyxlab.workers.dev/developers.html">Developers</a> ·
  <a href="https://github.com/HelyxLab/helyx-names-snap">MetaMask Snap (pending)</a>
</p>

Helyx Names is an on-chain naming service live on Genesis L1 mainnet, connecting human-readable `.gl1` names with EVM addresses through forward and reverse resolution.

The service includes a web interface, an ERC-721 registry and a resolver SDK.

**MetaMask Snap status:** Version `0.1.0` has been submitted for review. Allowlisting remains pending. Helyx Names operates independently of the Snap.

An independent, open-source project by Helyx.

## Name ownership and resolution

- Register expiring names through Commit–Reveal and hold them as ERC-721 tokens.
- Renew and transfer names, and set or clear their forward-resolution address.
- Set or clear a primary name. A name can be selected by the address it resolves to.
- Search for .gl1 names or discover the primary name of an EVM address using the integrated search selector, without connecting a wallet.
- Look up names and addresses programmatically with the read-only resolver SDK.

## Unified search

The search selector switches between two lookup modes:

- **.gl1:** Check name availability, registration details, forward resolution, and primary-name status when applicable.
- **EVM:** Look up the primary .gl1 name associated with a Genesis L1 EVM address.

Both modes work without a connected wallet. Existing name validation and registration restrictions remain unchanged. Address lookups distinguish an unset primary name from a registry communication failure.

Reverse lookup requires a compatible GL1Names 5.1 deployment. Local development with GL1Names 5.0 retains name-only search.

<p align="center">
  <img src="docs/media/readme-forward-resolution.png" alt="Forward resolution of helyx.gl1 on Genesis L1" width="680">
</p>

<p align="center">
  <sub>Forward resolution and name details.</sub>
</p>

<p align="center">
  <img src="docs/media/readme-reverse-resolution.png" alt="Reverse resolution returning helyx.gl1 as the primary name" width="680">
</p>

<p align="center">
  <sub>Reverse resolution to a primary name.</sub>
</p>

Both screenshots were captured on Genesis L1 mainnet on November 30, 2026, without a connected wallet.

## Availability

Helyx Names is live on Genesis L1 mainnet, with public transactions enabled.

| Registry | Details |
| --- | --- |
| Network | Genesis L1 EVM |
| Chain ID | 29 |
| Contract | GL1Names 5.1 |
| Address | `0x37fC8a647Ef9b366ee9c9181Ca739439c9d292DF` |
| Name extension | `.gl1` |

## Architecture and security

The static HTML, CSS, and JavaScript frontend connects to an EVM wallet and reads the Solidity registry over JSON-RPC. A persistent backend is unnecessary. Local development uses Anvil.

For Genesis, the settlement policy requires agreement between FirstTensor and Vicky on transaction evidence and canonical block history. Provider agreement depends on those RPC operators and does not cryptographically authenticate consensus finality. Recovery retains unresolved records and registration secrets, checks wallet sessions, and coordinates browser tabs with Web Locks. The [settlement and deployment guide](contracts/README.md) describes the checks, trust assumptions, and release requirements.

## Developer integration

Use `createGl1Resolver()` from [`src/js/resolver-sdk.js`](src/js/resolver-sdk.js) for forward and reverse lookups. Supply the registry address and a Genesis L1 RPC URL that supports block-hash-pinned reads, or inject a trusted provider. Remote URLs require HTTPS. HTTP is allowed for `localhost`, `127.0.0.1`, and `[::1]` for development.

The SDK uses one RPC source. Block pinning and runtime verification still depend on that source to report accurate, current chain state. The SDK performs read-only lookups. Transaction settlement separately requires agreement from FirstTensor and Vicky. See the [developer guide](developers.html) and [settlement policy](contracts/README.md#genesis-transaction-settlement).

## MetaMask integration

Helyx Names Snap is designed to bring native forward and reverse `.gl1` resolution to MetaMask using the existing GL1Names registry.

The Snap is read-only and verifies resolution through two RPC endpoints at a recent common canonical block. Reverse results are verified through same-block forward resolution. Provider agreement is not cryptographic proof of consensus finality. It does not register names, manage accounts, sign or submit transactions.

Version `0.1.0` is published on npm and has been validated in MetaMask Flask. It has been submitted for review but is not yet available in standard MetaMask.

Public website integration is deferred until allowlisting and standard extension validation.

See the [Snap repository](https://github.com/HelyxLab/helyx-names-snap) for its architecture, validation evidence and release status.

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

See the [project roadmap](ROADMAP.md) for current progress and future development.

## Documentation

- [Settlement and deployment guide](contracts/README.md)
- [Developer guide](developers.html)
- [About Helyx Names](about.html)
- [Legal & Transparency](legal.html)
- [Helyx Names Snap](https://github.com/HelyxLab/helyx-names-snap)

## Community

Community feedback, suggestions and contributions are welcome.

[Helyx on X](https://x.com/_Helyx_) · [GitHub Issues](https://github.com/HelyxLab/helyx-names/issues)

## Security

Please report vulnerabilities responsibly through our [security policy](SECURITY.md).

## License

Released under the [MIT License](LICENSE). Third-party components retain their respective [license notices](licenses.html).
