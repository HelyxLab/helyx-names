# Repository instructions

Keep implementation, validation and release readiness aligned with the [roadmap](ROADMAP.md).

## Engineering principles

Prioritize correctness, security, simplicity and maintainability. Prefer small, focused changes supported by reproducible evidence. Avoid speculative features, premature abstractions and unnecessary dependencies.

Maintain a coherent identity across the software, documentation, repository structure, visual presentation and public communication. Use clear, concise technical English. Preserve historical evidence without carrying temporary planning identifiers into public-facing documentation.

Respect the authorized task scope. Do not publish, deploy, push changes, submit new releases or modify other repositories without explicit authorization. Do not introduce paid services or use paid resources without approval.

## Project boundaries

Helyx Names is an independent, EVM-first naming service for Genesis L1.

Preserve the static HTML, CSS and JavaScript frontend, Solidity contracts, Foundry tooling and architecture without a persistent backend.

Preserve existing functionality, reuse existing utilities and justify any new dependency or necessary scope expansion before proceeding.

Treat research and planning documents as historical context. Use the current implementation and approved project decisions to establish behavior.

Helyx Names Snap is maintained in a separate repository. Preserve registry and resolver compatibility, distinguish the security models of each component and do not modify the Snap or its published artifacts without explicit authorization.

## Transaction safety

- Use verified on-chain data for ownership, prices, resolution, and transaction outcomes. Clearly label mocks and fixtures.
- Preserve fail-closed recovery, durable pending records, Web Locks, and cross-tab coordination. Keep read-only resolution independent of write locks.
- Keep uncertain operations blocked until sufficient verified evidence supports settlement or discard. A requested nonce, nonce movement, a missing hash, or an empty search cannot establish a submission outcome.
- Verify canonical receipts and expected events before reporting success. Preserve checks for wallet, chain history, registry identity, and transaction details.
- Never automatically retry or resubmit an uncertain transaction. Protect payments against duplicate submissions and use exact integer amounts.
- Protect registration secrets and wallet data. Keep secrets out of logs, diagnostics, and external RPC requests. Preserve secrets needed to recover an unresolved registration.

## Authorization, validation and documentation

- Change Solidity, pricing, or network configuration only when explicitly in scope. Keep Local Anvil development separate from Genesis L1 production.
- Obtain explicit authorization before sending any blockchain transaction or deploying, including on Local Anvil. Obtain explicit authorization before committing, pushing, or resetting Git state.
- Add focused regression tests for behavioral changes. Run relevant tests, JavaScript syntax checks where applicable, and `git diff --check` before reporting completion.
- Report modified files, checks and results, risks, and remaining limitations. Identify any verification that could not be completed.

Preserve the integrity of published artifacts and recorded release evidence. Distinguish verified results from pending validation and external approval.

Documentation-only changes must not modify production assets, contract configuration or release packages.
