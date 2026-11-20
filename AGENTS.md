# Helyx Names development rules

## Project scope

Helyx Names is an independent, EVM-first naming service for Genesis L1.
The `.gl1` MVP provides human-readable names with on-chain ownership,
expiration, renewal, transfer, and EVM address resolution. Preserve the
static HTML, CSS, and JavaScript frontend, the Solidity contracts and Foundry
tooling, and the architecture without a persistent backend.

- Prioritize security, correctness, and MVP requirements over optional features.
- Preserve existing functionality. Choose the simplest solution and reuse existing utilities.
- Add dependencies only with a concrete justification. Keep changes minimal and explain any necessary scope expansion before proceeding.
- Treat research and planning documents as historical context. Use the current implementation and approved project decisions to establish behavior.

## Transaction safety

- Use verified on-chain data for ownership, prices, resolution, and transaction outcomes. Clearly label mocks and fixtures.
- Preserve fail-closed recovery, durable pending records, Web Locks, and cross-tab coordination. Keep read-only resolution independent of write locks.
- Keep uncertain operations blocked until sufficient verified evidence supports settlement or discard. A requested nonce, nonce movement, a missing hash, or an empty search cannot establish a submission outcome.
- Verify canonical receipts and expected events before reporting success. Preserve checks for wallet, chain history, registry identity, and transaction details.
- Never automatically retry or resubmit an uncertain transaction. Protect payments against duplicate submissions and use exact integer amounts.
- Protect registration secrets and wallet data. Keep secrets out of logs, diagnostics, and external RPC requests. Preserve secrets needed to recover an unresolved registration.

## Authorization and verification

- Change Solidity, pricing, or network configuration only when explicitly in scope. Keep Local Anvil development separate from Genesis L1 production.
- Obtain explicit authorization before sending any blockchain transaction or deploying, including on Local Anvil. Obtain explicit authorization before committing, pushing, or resetting Git state.
- Add focused regression tests for behavioral changes. Run relevant tests, JavaScript syntax checks where applicable, and `git diff --check` before reporting completion.
- Report modified files, checks and results, risks, and remaining limitations. Identify any verification that could not be completed.
