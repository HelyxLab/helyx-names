# Roadmap

Helyx Names provides on-chain name ownership and resolution for Genesis L1.

Development prioritizes correctness, security, simplicity and interoperability.

## Current release

The GL1Names 5.1 registry and public frontend are operational on Genesis L1 mainnet.

The current implementation provides:

- ERC-721 name ownership, registration, renewal and transfers.
- Forward and reverse resolution.
- Primary names and wallet-independent unified search.
- Read-only resolver SDK.
- Multi-RPC transaction verification and recovery.
- Browser-tab coordination and durable pending operation records.
- Recovery-capable maintenance configuration.

Local compatibility validation, settlement implementation, deployment preparation, registry verification, private mainnet validation and production activation have been completed.

The recorded validation includes 417 passing JavaScript tests and 83 previously passing Solidity tests.

The [settlement and deployment guide](contracts/README.md) documents the validation evidence and remaining limitations.

## Ecosystem adoption

Helyx Names was publicly introduced to the Genesis L1 community on December 2, 2026.

- Gather community feedback and suggestions.
- Developer outreach and resolver SDK integration.
- Evaluate improvements based on actual usage.

## Wallet integration

[Helyx Names Snap](https://github.com/HelyxLab/helyx-names-snap) is designed to extend the naming service to MetaMask without introducing another registry.

Version `0.1.0` is published on npm, validated in MetaMask Flask and submitted for allowlisting.

MetaMask paused new third-party Snap submissions on November 30, 2026. The Helyx Names Snap submission preceded the pause, but its review status remains unconfirmed. See the [official MetaMask documentation](https://docs.metamask.com/snaps/how-to/get-allowlisted/).

- Address reviewer feedback and required changes.
- Validate installation and resolution in standard MetaMask.
- Complete outstanding website integration checks.
- Integrate the reviewed Snap into the public website after allowlisting and standard extension validation.

The [Snap roadmap](https://github.com/HelyxLab/helyx-names-snap/blob/main/ROADMAP.md) maintains the detailed integration and validation plan.

## Ongoing maintenance

- Maintain registry, frontend and SDK compatibility.
- Preserve transaction verification and recovery guarantees.
- Review security findings and operational risks.
- Maintain accurate documentation and reproducible release records.

Future development remains subject to technical validation and project approval.
