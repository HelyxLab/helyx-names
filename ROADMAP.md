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

- Public communication and community feedback.
- Developer outreach and resolver SDK integration.
- Evaluate improvements based on actual usage.

## Wallet integration

[Helyx Names Snap](https://github.com/HelyxLab/helyx-names-snap) extends the naming service to MetaMask without introducing another registry.

Version `0.1.0` is published on npm, validated in MetaMask Flask and awaiting MetaMask allowlisting.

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
