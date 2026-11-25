# Security Policy

## Reporting a Vulnerability

Security is a priority for Helyx Names.

If you discover a potential vulnerability in the smart
contracts, frontend, resolver SDK, or transaction recovery
mechanisms, please report it privately to:

**lucas.helyx@gmail.com**

Please include, where applicable:

- A description of the vulnerability.
- The affected component and version.
- Steps to reproduce the issue.
- Potential impact.
- Relevant transaction hashes or sanitized diagnostic information.

Never include private keys, seed phrases, registration secrets,
or sensitive wallet credentials.

Please avoid publicly disclosing unresolved vulnerabilities
or exploiting them against live contracts or user assets.

## Scope

- GL1Names smart contracts.
- Helyx Names web interface.
- Transaction verification and recovery.
- Wallet integration.
- Resolver SDK.

Third-party wallets, RPC providers, and external services
are maintained independently and may have their own
security reporting policies.

## Security Model

Helyx Names uses transaction verification, multiple RPC
providers, account-scoped pending records, and fail-closed
recovery mechanisms.

These safeguards reduce risk but do not eliminate it.
Multi-RPC agreement is not cryptographic proof of consensus
finality.

Automated testing and private mainnet validation do not
constitute an independent security audit.

Pending registration secrets must remain in the original
browser profile and site origin. Do not clear site data
or resubmit an unresolved transaction.

The frontend can pause new transaction requests while
preserving recovery. This does not pause the smart contract,
extend commitment deadlines, revoke existing wallet requests,
or disable previously loaded active frontend versions.

See the [contract and deployment guide](contracts/README.md)
for technical details, trust assumptions, and known limitations.

## Responsible Disclosure

We encourage good-faith security research and coordinated
disclosure.

Please use isolated test environments whenever possible.
Do not access other users' data, interfere with network
operations, or perform unauthorized transactions.

Helyx Names does not currently operate a formal bug bounty
program.

## Project Status

Helyx Names is independently maintained by Helyx.
Security reports are reviewed on a best-effort basis.
