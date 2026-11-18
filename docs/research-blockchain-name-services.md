# Comprehensive Research: Blockchain Name Services Architecture & Design for Helyx Names

**Author:** Blockchain Naming Service Expert  
**Date:** November 2026  
**Target Protocol:** Helyx Names on Cosmos EVM  

---

## Executive Summary

This research document analyzes existing blockchain naming architectures to guide the design and implementation of **Helyx Names**—a next-generation decentralized naming and digital identity service built on a Cosmos EVM blockchain.

We analyze:
1. **Ethereum Name Service (ENS)**: The industry benchmark for smart contract modularity, cryptographic name storage, lifecycle state machines, commit-reveal anti-front-running, and multichain resolution.
2. **Cosmos-Native Name Services**: Interchain Name Service (ICNS), Stargaze Names (`public-awesome/names`), and Archway Names (`ArchID`), highlighting cross-chain suffix mapping, TLD-less storage, updatable metadata, and CW-721 token standards.
3. **EVM on Cosmos Implementations**: Experiences from Evmos Domains and the Canto Identity/Namespace Protocol, focusing on EVM contract architecture vs. native Cosmos SDK modules, security audit lessons (Code4rena), and address duality.
4. **Technical Core Patterns**: Commit-reveal dynamics on CometBFT consensus, NFT ownership standards (ERC-721 vs. NameWrapper ERC-1155), secondary marketplace & atomic swap escrow designs, grace period/exponential decay Dutch auctions, and length-based pricing oracles.
5. **Client Resolution SDKs**: Architecture of `@ensdomains/ensjs`, `viem`, and the Universal Resolver pattern, defining a zero-overhead, dual-address TypeScript SDK for Helyx Names.

---

## 1. Ethereum Name Service (ENS) Deep Dive

ENS is the most battle-tested decentralized naming protocol. Its architecture cleanly decouples name ownership, record resolution, and registration business logic into distinct, swappable smart contracts.

### 1.1 Smart Contract Architecture

ENS operates on a three-tier separation of concerns:

```
                      +-------------------+
                      |   Root / Owner    |
                      +---------+---------+
                                |
                                v
                      +-------------------+
                      |   ENS Registry    | <--------------------+
                      |    (ENSRegistry)  |                      |
                      +---+-----------+---+                      |
                          |           |                          |
             owns ".eth"  |           | points to                | points to
                          v           v                          |
       +--------------------+      +--------------------+        |
       |   BaseRegistrar    |      |  Public Resolver   |        |
       |  (ERC-721 Token)   |      |  (EIP-137 / 2304)  |        |
       +----------+---------+      +--------------------+        |
                  |                                              |
      authorized  |                                              |
      controller  v                                              |
       +--------------------+                                    |
       | ETHRegistrar-      | -----------------------------------+
       | Controller         | (sets initial records & reverse name)
       +----------+---------+
                  |
                  v
       +--------------------+
       | Price Oracle       |
       | (StablePriceOracle)|
       +--------------------+
```

#### A. The Registry (`ENSRegistry.sol` / `ENS.sol`)
The central ledger of ENS is intentionally minimalist and immutable. It maintains a mapping:
```solidity
struct Record {
    address owner;
    address resolver;
    uint64 ttl;
}
mapping(bytes32 => Record) public records;
```
- **Key**: A 32-byte hash (`node`) representing any name (TLD, 2LD, or subdomain).
- **Functions**:
  - `setOwner(bytes32 node, address owner)`: Sets the owner of a node.
  - `setSubnodeOwner(bytes32 node, bytes32 label, address owner)`: Creates a subdomain `label.node` and sets its owner.
  - `setResolver(bytes32 node, address resolver)`: Points the node to a resolver contract.
  - `setTTL(bytes32 node, uint64 ttl)`: Caching duration for off-chain clients.

#### B. The Registrar Layer (`BaseRegistrarImplementation.sol`)
- Holds ownership of the top-level domain node (e.g., `namehash("eth")`) in the ENS Registry.
- Implements the **ERC-721** standard. Each minted token ID corresponds to `uint256(keccak256(bytes(label)))`.
- Tracks expiration timestamps in `mapping(uint256 => uint256) public expiries`.
- Exposes privileged functions (`register`, `renew`) callable **only** by authorized controller contracts.
- Enforces the **Grace Period** (90 days). During this period, the expired name cannot be registered by third parties, but the prior owner may renew it.

#### C. The Controller (`ETHRegistrarController.sol`)
- The user-facing orchestration contract.
- Handles registration workflows, payments, duration calculations, and front-running prevention via a commit-reveal mechanism.
- Queries a `PriceOracle` (e.g., `StablePriceOracle.sol` connected to Chainlink USD feeds) to quote rent in native currency pegged to USD.
- Allows callers to perform atomic multi-action registration: registering the name, setting the resolver, configuring initial records (e.g. EVM address, multichain addresses, text records), and claiming reverse records in a single transaction.

#### D. The Resolver (`PublicResolver.sol`)
- Resolvers hold the actual resource records associated with a name.
- Modular and swappable: domain owners can use the default `PublicResolver` or deploy custom resolver contracts (e.g., decentralized identity contracts, multisig-controlled resolvers, or Layer-2 off-chain gateways via EIP-3668 CCIP-Read).

---

### 1.2 How Names are Stored: The Namehash Algorithm & Normalization

#### The Namehash Algorithm (EIP-137)
Blockchains cannot efficiently query variable-length dot-separated strings (like `alice.helyx` or `pay.user.alice.helyx`). ENS converts hierarchical domain names into fixed 256-bit cryptographic identifiers through recursive hashing:

$$\text{namehash}('') = 0x0000000000000000000000000000000000000000000000000000000000000000$$
$$\text{namehash}(\text{label}.\text{remainder}) = \text{keccak256}(\text{namehash}(\text{remainder}) \,\|\, \text{keccak256}(\text{label}))$$

*Example for `alice.eth`:*
1. `node_eth = keccak256(0x00...00 || keccak256("eth"))`
2. `node_alice_eth = keccak256(node_eth || keccak256("alice"))`

#### Name Normalization: From UTS-46 to ENSIP-15
Before computing `namehash`, human input must be strictly canonicalized. Otherwise:
- `Alice.eth` and `alice.eth` would generate different hashes.
- Malicious actors could exploit Unicode homoglyphs (e.g., Cyrillic 'а' `U+0430` vs. Latin 'a' `U+0061`) to spoof identities.
- Zero-width spaces, invisible characters, or malformed emoji sequences could lead to unresolvable domains or phishing traps.

**ENSIP-15** is the current ENS normalization standard. It supersedes basic Unicode UTS-46 by combining:
1. Canonical Unicode normalization (NFC).
2. UTS-51 emoji sequence parsing (preserving valid multi-code-point emoji ligatures while disallowing illegal modifiers).
3. Confusable script detection (preventing mixed-script spoofing).
4. Disallowing invisible characters, directionality overrides, and control characters.

---

### 1.3 Registration Flow & Commit-Reveal Mechanism

To prevent MEV bots and malicious validators from monitoring the public mempool and front-running domain registrations, ENS employs a two-phase **commit-reveal** scheme:

```
   User / Client                              ETHRegistrarController
         │                                               │
         ├────── 1. makeCommitment(...) ─────────────────┤ (Computes hash off-chain or view)
         │       hash = keccak256(name, owner, duration, │
         │                        secret, resolver, ...) │
         │                                               │
         ├────── 2. commit(hash) ───────────────────────►│ (Tx 1: Stores commitment timestamp)
         │                                               │  commitments[hash] = block.timestamp
         │                                               │
         │ ─── WAIT minCommitmentAge (e.g. 60s) ──────── │ (Guarantees commitment is mined & hidden)
         │                                               │
         ├────── 3. register(name, owner, duration, ────►│ (Tx 2: Verifies commitment & mints)
         │                   secret, resolver, data...)  │
         │          + msg.value (Rent + Premium)         │  a) Recomputes commitment hash
         │                                               │  b) Requires minAge <= age <= maxAge
         │                                               │  c) Deletes commitment (prevents replay)
         │                                               │  d) Calls BaseRegistrar.register()
         │                                               │  e) Sets Resolver records & Reverse
         ▼                                               ▼
```

- **Commitment parameters**:
  - `name`: Second-level label (e.g., `"alice"`).
  - `owner`: Address receiving the NFT.
  - `duration`: Registration duration in seconds.
  - `secret`: 32-byte cryptographic salt generated on the client side.
  - `resolver`: Desired resolver contract address.
  - `data`: Calldata array for batching record initializations (multicall).
  - `reverseRecord`: Boolean indicating whether to set the primary reverse ENS name.
  - `ownerControlledFuses`: Bitmask fuses if minting directly into the `NameWrapper`.

- **Time Windows**:
  - `minCommitmentAge`: 60 seconds (must be long enough to prevent mempool sniping and reorgs).
  - `maxCommitmentAge`: 86,400 seconds (24 hours; prevents stale commitments from being used indefinitely).

---

### 1.4 Expiration, Grace Period, and Premium Decay Auction

When a domain expires (`block.timestamp > expiries[tokenId]`), it passes through a deterministic state machine:

```
[ Active ] ────► [ Grace Period ] ────► [ Exponential Premium Auction ] ────► [ Open / Available ]
 (Registered)       (90 Days)                    (21 Days)                       (Base Price)
                   Only prior owner             Open to all;                    Open to all;
                   can renew.                   Price = Base + Premium(t)       Price = Base
```

1. **Grace Period (90 Days)**:
   - The domain ceases to resolve.
   - However, **only the previous owner** can call `renew()`.
   - Protects users against forgotten renewals, wallet unavailability, or temporary lack of funds.
2. **Exponential Premium Decay Auction (21 Days)**:
   - If the grace period lapses without renewal, the domain becomes publicly claimable.
   - To eliminate gas wars and MEV bot sniping on high-value expired domains, ENS starts the registration fee at an astronomical premium (e.g. \$100,000,000 or \$2,000 depending on protocol version), which decays exponentially over 21 days toward \$0:
     $$P(t) = P_{\text{start}} \cdot \left(\frac{1}{2}\right)^{t / \text{halfLife}}$$
   - Anyone can register at any time by paying:
     $$\text{Cost} = \text{BaseRent}(\text{duration}) + \text{CurrentPremium}(t)$$
3. **Open Registration**:
   - Once the auction concludes, premium is 0, and the name can be registered for the baseline length-dependent fee.

---

### 1.5 ERC-721 Representation & NameWrapper (ERC-1155)

- In `BaseRegistrarImplementation`, second-level domains (`.eth`) are ERC-721 NFTs.
- **The Subdomain Problem**: Subdomains (e.g. `pay.alice.eth`) in traditional ENS are not NFTs; they are merely nodes in the ENS Registry. If Alice grants Bob `bob.alice.eth`, Bob has no standard NFT representation to transfer or trade, and Alice can revoke Bob's subdomain at any time by calling `setSubnodeOwner`.
- **The Solution: ENS NameWrapper (`NameWrapper.sol`)**:
  - An ERC-1155 contract that wraps both ERC-721 root domains and subdomains into uniform tokens.
  - Introduces **Fuses**: Bitmasks burned into a domain that permanently lock specific rights until expiration:
    - `CANNOT_UNWRAP`: Locks the domain inside the wrapper.
    - `CANNOT_BURN_FUSES`: Prevents burning further permission fuses.
    - `CANNOT_TRANSFER`: Non-transferable (soulbound / verified credential use-case).
    - `CANNOT_SET_RESOLVER`: Resolver address becomes immutable.
    - `CANNOT_CREATE_SUBDOMAIN`: Disallows further subdomain branching.
    - `PARENT_CANNOT_CONTROL`: Emancipates a subdomain so its parent owner cannot alter or delete it.

---

### 1.6 Resolver Pattern & Multi-Chain Address Resolution

Resolvers implement EIP-165 interface detection. The `PublicResolver` implements:

| Standard | Interface ID | Function Signatures | Purpose |
| :--- | :--- | :--- | :--- |
| **EIP-137** | `0x3b3b579f` | `addr(bytes32 node) returns (address)`<br>`setAddr(bytes32 node, address a)` | Legacy Ethereum address (20 bytes) |
| **EIP-2304 / ENSIP-9** | `0xf14fcbc8` | `addr(bytes32 node, uint256 coinType) returns (bytes)`<br>`setAddr(bytes32 node, uint256 coinType, bytes a)` | Multichain address storage (variable bytes) |
| **ENSIP-5** | `0x5997d660` | `text(bytes32 node, string key) returns (string)`<br>`setText(bytes32 node, string key, string value)` | Key-value metadata (email, twitter, avatar, url) |
| **ENSIP-7** | `0xbc1c58d1` | `contenthash(bytes32 node) returns (bytes)`<br>`setContenthash(bytes32 node, bytes hash)` | IPFS, IPNS, Swarm, Arweave content hashes |
| **EIP-205** | `0x2444e47a` | `ABI(bytes32 node, uint256 contentTypes) returns (uint256, bytes)` | Smart contract ABI publishing |

#### Multi-Chain Address Representation (EIP-2304 / ENSIP-9 / SLIP-0044)
`addr(bytes32 node, uint256 coinType)` returns raw `bytes`. The `coinType` follows the **SLIP-0044** standard:
- `coinType = 60`: Ethereum / EVM (`0x...` 20 bytes).
- `coinType = 118`: Cosmos Hub (`cosmos1...` 20-byte payload decoded from Bech32).
- `coinType = 0`: Bitcoin (`1...`, `3...`, `bc1...` base58 or bech32 payload).
- `coinType = 501`: Solana (base58 32-byte public key).
- Layer-2 / EVM chains: ENS uses the formula $\text{coinType} = 0x80000000 \,|\, \text{chainId}$ to map EVM chain IDs without colliding with SLIP-0044.

#### Reverse Resolution Architecture
Reverse resolution maps an address `0x1234...abcd` to its human-readable canonical name:
1. Ethereum address is converted to lowercase hex string without `0x`.
2. Appended to `.addr.reverse`: `1234...abcd.addr.reverse`.
3. Compute `node = namehash("1234...abcd.addr.reverse")`.
4. Query ENS Registry for the resolver of `node`.
5. Call `name(node)` on the resolver, returning `"alice.eth"`.
6. **Mandatory Bidirectional Check**: The client must query `addr(namehash("alice.eth"))` and verify it matches `0x1234...abcd`. If forward and reverse records do not match, the reverse name is forged and must be rejected!

---

## 2. Cosmos-Based Name Services

Cosmos-native name services are built using the **CosmWasm** framework in Rust, operating within the Cosmos SDK appchain environment.

```
+-----------------------------------------------------------------------------------+
|                           Cosmos Ecosystem Name Services                          |
+---------------------+-------------------------------+-----------------------------+
|        ICNS         |        Stargaze Names         |          ArchID             |
|   (Interchain Names)|       (public-awesome)        |         (Archway)           |
+---------------------+-------------------------------+-----------------------------+
| Multi-chain suffix  | TLD-less storage              | Updatable CW-721 metadata   |
| mapping (alice.osmo,| (bobo -> bobo.stars,          | (gas-efficient updates      |
| alice.cosmos, etc.) |  bobo.cosmos)                 |  without token burning)     |
| Oracle handle verif.| Character-length pricing      | Built-in subdomains         |
| CW-721 NFT          | Built-in secondary market     | arch3.js / arch3.rs         |
| Keplr / Mintscan    | Annual auction lease model    | Cosmos SDK + CometBFT L1    |
+---------------------+-------------------------------+-----------------------------+
```

### 2.1 ICNS (Interchain Name Service)
- **Host / Ecosystem**: Anchored on Osmosis, designed for IBC interchain routing.
- **Suffix-Domain Architecture**: Unlike ENS's single `.eth` TLD, ICNS implements chain-level suffix domains matching standard bech32 Human Readable Prefixes (HRP):
  - Handle: `@alice`
  - Osmosis resolution: `alice.osmo` $\rightarrow$ `osmo1...`
  - Cosmos Hub resolution: `alice.cosmos` $\rightarrow$ `cosmos1...`
  - Juno resolution: `alice.juno` $\rightarrow$ `juno1...`
- **Smart Contracts**:
  - `icns-registrar`: Enforces initial claim rules and oracle verification (e.g. verifying Twitter handles via cryptographic oracle signatures).
  - `icns-nft`: Custom CW-721 contract minting deed tokens for verified handles.
  - `icns-resolver`: Cross-chain resolver mapping names to bech32 addresses and handling reverse lookups.

### 2.2 Stargaze Names (`public-awesome/names`)
- **Host / Ecosystem**: Stargaze NFT chain (`stars1...`).
- **TLD-less Name Storage**:
  - Names are stored in the state machine **without TLDs** (e.g. `"bobo"`, not `"bobo.stars"`).
  - Because Cosmos chains derive addresses from the standard Cosmos SECP256K1 path (coin type `118`), a single 20-byte address payload maps deterministically to `bobo.stars` on Stargaze, `bobo.cosmos` on Cosmos Hub, and `bobo.osmo` on Osmosis.
- **Contract Modules**:
  1. `sgs721-name`: Specialized CW-721 NFT with rich on-chain metadata:
     ```rust
     pub struct TextRecord {
         pub name: String,          // e.g. "twitter", "github", "discord"
         pub value: String,         // e.g. "developer_handle"
         pub verified: Option<bool> // Cryptographically verified via oracle
     }
     ```
     Includes a pointer to a `profile_nft` (PFP image token contract & ID).
  2. `name-minter`: Enforces character-length pricing rules (3 chars, 4 chars, 5+ chars) and minting access controls.
  3. `name-marketplace`: A dedicated, tightly coupled secondary market supporting direct purchases, top-bids, and Dutch/English auctions for names.
  4. `whitelist`: Manages community allocations and presale phases.
- **Economic Lease Model**: Uses an annual fee / upkeep lease system. If not renewed, names enter auction or public mint availability.

### 2.3 Archway Names (ArchID)
- **Host / Ecosystem**: Archway Network (`archid-protocol`).
- **Key Innovation**: `cw721-updatable` / on-chain metadata.
  - In standard CW-721 / ERC-721, changing domain metadata or extending expiry dates in some implementations required burning and re-minting. ArchID implements in-place mutable metadata extensions, drastically reducing gas consumption for renewals and DNS/text record modifications.
- **Subdomain Routing**: Native parent-child subdomain hierarchy handled inside CosmWasm contracts.
- **Developer Ecosystem**: Supported by `arch3.js` and `arch3.rs`.

---

## 3. Name Services on EVM-Compatible Cosmos Chains

Cosmos EVM chains (e.g. Evmos, Canto, Berachain, Cronos, Kava) present a unique architecture: they combine the **Cosmos SDK + CometBFT** base layer with an **EVM execution layer** (such as Ethermint or evmOS `x/evm`).

### 3.1 Architectural Comparison: Solidity vs. Cosmos SDK Module vs. CosmWasm

When building a name service on a Cosmos EVM chain, architects face three potential implementation paths:

| Architectural Metric | Solidity Contracts on EVM (Recommended) | Native Cosmos SDK Module (Go) | CosmWasm Smart Contracts (Rust) |
| :--- | :--- | :--- | :--- |
| **Tooling & DevEx** | Foundry, Hardhat, Remix, OpenZeppelin | Go, Cosmos SDK CLI, Ignite CLI | Rust, cargo-wasm, CosmWasm CLI |
| **Wallet Interoperability** | **100% Native**: MetaMask, Rabby, Coinbase Wallet, WalletConnect | Requires Keplr, Leap, Cosmostation; zero EVM wallet support | Requires Keplr / Cosmos wallets; complex EVM interaction |
| **DeFi & NFT Composability** | **Immediate**: ERC-721 tradeable on Seaport, OpenSea, Reservoir, AMMs | Not accessible in EVM without custom stateful precompiles | Requires cross-VM bridging precompiles |
| **Upgradability** | Standard ERC-1967 UUPS / Transparent Proxies | Requires coordinated chain-wide hard fork / governance upgrade | CosmWasm contract migration via governance / admin |
| **Standards Compliance** | ENSIP / EIP compatible; standard viem/ethers integration | Custom Cosmos protobuf queries; non-standard for Web3 | CW-721 compatible, non-standard for EVM dApps |

> **Conclusion for Helyx Names**: Deploying as **Solidity smart contracts on the EVM layer** is undeniably the optimal architectural choice. It grants instant compatibility with the entire Ethereum dApp, wallet, and marketplace ecosystem while still interacting with Cosmos capabilities via stateful precompiles.

---

### 3.2 Solving the Bech32 / Hex Address Duality

In Cosmos EVM chains (Ethermint / evmOS), accounts share the exact same underlying 20-byte cryptographic public key hash, but are represented in two formats depending on context:

```
                          Secp256k1 Public Key
                                   │
                                   ▼
                    Keccak256(pubkey)[12:] (20 bytes)
                     0x4381dc2ab14285160c808659aee005d51255add7
                                   │
                 ┌─────────────────┴─────────────────┐
                 │                                   │
                 ▼                                   ▼
          [ EVM Context ]                   [ Cosmos SDK Context ]
           Hex Representation                 Bech32 Representation
      0x4381dc2ab14285160c808659...         helyx19nj8hate4y2w0va69...
      (Used by MetaMask, EVM RPC,           (Used by Keplr, Staking, Gov,
       Solidity address type)                IBC Transfers, Bank Module)
```

Because the underlying 20 bytes are mathematically identical, conversion between hex and bech32 is purely a re-encoding operation:
1. EVM hex $\rightarrow$ decode hex to 20 raw bytes $\rightarrow$ convert 8-bit bytes to 5-bit chunks $\rightarrow$ Bech32 encode with prefix (e.g. `helyx`).
2. Cosmos Bech32 $\rightarrow$ Bech32 decode $\rightarrow$ convert 5-bit chunks to 8-bit bytes $\rightarrow$ encode to hex string with `0x`.

#### On-Chain Bech32 Precompile
Ethermint and evmOS provide a built-in stateful **Bech32 Precompile** located at fixed address `0x0000000000000000000000000000000000000400`:
```solidity
interface IBech32Precompile {
    function hexToBech32(address addr, string memory prefix) external view returns (string memory);
    function bech32ToHex(string memory bech32Address) external view returns (address);
}
```

#### How Helyx Names Resolver Handles Duality
Instead of requiring users to maintain separate records for their EVM address (`0x...`) and their Cosmos address (`helyx1...`), the **Helyx Resolver** leverages this duality:
- When a user sets `addr(node, 60)` (EVM), the resolver automatically supports resolving `addr(node, 118)` or `addr(node, HELYX_COIN_TYPE)` by calling the precompile or performing on-the-fly bech32 encoding!
- When Cosmos wallets query `alice.helyx` via JSON-RPC, the resolver can directly return the native `helyx1...` bech32 address.

---

### 3.3 Case Study: Canto Namespace Protocol & Audit Findings

The Canto Identity Protocol (CID) and Canto Namespace Protocol provide critical architectural and security lessons for EVM name services:

#### Protocol Mechanics
- **Trays (`Tray.sol`)**: Users purchase trays of character tiles in varying fonts and rarities.
- **Namespaces (`Namespace.sol`)**: Users fuse tiles from trays to mint custom human-readable namespaces as ERC-721 NFTs.
- **On-chain Metadata**: Generates fully on-chain SVG and JSON metadata in `tokenURI`.

#### Security Audit Vulnerabilities (Code4rena March 2023 Contest)
1. **SVG & JSON Injection Flaws**:
   - *Vulnerability*: User-supplied text records or characters were concatenated directly into SVG `<text>` and JSON strings without escaping quotes (`"`), ampersands (`&`), or angle brackets (`<`, `>`).
   - *Impact*: Injected payloads corrupted the `data:application/json;base64,...` payload, causing marketplaces (OpenSea) and wallets to crash or fail to render the NFT, or enabling Cross-Site Scripting (XSS) in dApp frontends.
   - *Lesson for Helyx Names*: Implement strict Unicode sanitization, forbid raw control characters, and use hardened Base64 / JSON encoding libraries for on-chain metadata.
2. **Malformed Byte Sequences ("Poison Strings")**:
   - *Vulnerability*: Unusual UTF-8 byte sequences broke string slice calculations in `Utils.sol`, reverting `tokenURI()` and freezing the NFT.
   - *Lesson for Helyx Names*: Offload complex Unicode parsing to ENSIP-15 client-side normalization and keep on-chain string manipulation minimal.
3. **Immutable Subprotocol Front-Running**:
   - *Vulnerability*: Subprotocols were registered by plain name in a single transaction; malicious front-runners sniped official protocol names in the mempool.
   - *Lesson for Helyx Names*: Always protect critical administrative and registration flows with commit-reveal or access-controlled initialization.

---

## 4. Technical Patterns & Mechanism Design

### 4.1 Commit-Reveal Anti-Front-Running Pattern

```
Transaction 1: Commit                           Transaction 2: Reveal & Register
[Client]                                       [Client]
   │                                              │
   │ Secret = randBytes(32)                       │ Submits raw parameters + msg.value
   │ Hash = keccak256(name, owner, salt, ...)     │
   ▼                                              ▼
commit(bytes32 commitment)                     register(name, owner, salt, ...)
   │                                              │
   ├─► Store block.timestamp                      ├─► Recompute hash == commitment
   │   Gas: ~45,000                               ├─► Check minAge <= elapsed <= maxAge
   │                                              ├─► Delete commitment (Gas refund)
   │                                              ├─► BaseRegistrar.register()
   │                                              ├─► PublicResolver.setAddr()
   │                                              ▼
   ▼                                           Gas: ~240,000 - 320,000
[Mined in Block N]                             [Mined in Block N + K]
```

#### Gas Cost Breakdown
- **Phase 1 (`commit`)**: ~45,000 gas. Involves a single `SSTORE` writing `block.timestamp` to `mapping(bytes32 => uint256)`.
- **Phase 2 (`register`)**: ~240,000 to ~320,000 gas. Executes hash verification, zeroing out commitment storage (granting an EVM storage gas refund), minting ERC-721 token in `BaseRegistrar`, setting resolver record in `ENSRegistry`, and initializing default address records in `PublicResolver`.

#### UX Trade-offs & CometBFT Adaptations
- **Ethereum UX**: With 12-second block times, ENS enforces `minCommitmentAge = 60s` (5 blocks). Users experience significant drop-off waiting 1 full minute in their browser.
- **Cosmos EVM Advantage**: Cosmos chains utilizing CometBFT consensus feature **deterministic 1 to 2-second block times** with single-slot finality (instant finality, no reorgs!).
- **Recommendation for Helyx Names**:
  - Set `minCommitmentAge = 10 to 15 seconds` (approx. 5-7 blocks on CometBFT).
  - This drastically improves UX (users only wait 10 seconds between clicks) while remaining mathematically immune to mempool front-running bots.
  - Set `maxCommitmentAge = 86,400 seconds` (24 hours).

---

### 4.2 NFT-Based Name Ownership (ERC-721)

Every registered second-level name (`<label>.helyx`) is minted as an ERC-721 token:
- **Token ID**:
  $$\text{tokenId} = \text{uint256}(\text{keccak256}(\text{bytes}(\text{label})))$$
- **On-chain Metadata**:
  - Implements `tokenURI(uint256 tokenId)` returning an RFC-2397 `data:application/json;base64,...` data URI.
  - Generates dynamic, SVG cards showing the domain name, expiration date, and character tier directly on-chain.
- **Royalties (ERC-2981)**:
  - Implements `royaltyInfo(uint256 tokenId, uint256 salePrice)` to enforce secondary sales royalties (e.g., 2.5% to the Helyx DAO Treasury).

---

### 4.3 Marketplace & Escrow Patterns for Name Trading

Trading blockchain names requires either integration with decentralized marketplace protocols or specialized on-chain escrow contracts:

```
                            Marketplace Patterns
                                     │
           ┌─────────────────────────┴─────────────────────────┐
           ▼                                                   ▼
   [ Off-chain Orders ]                                [ On-chain Escrow ]
 (Seaport / Reservoir)                             (Native Helyx Exchange)
- EIP-712 typed signatures                       - Direct on-chain listings
- Gasless listing & cancellation                 - Atomic instant swaps
- Partial fills & criteria offers                - Native escrow holding
- Full ERC-2981 royalty support                  - Protected against reentrancy
```

#### Atomic Swap Escrow Mechanics
For a dedicated native Helyx marketplace:
1. **Listing**:
   - Seller calls `listItem(address nftContract, uint256 tokenId, uint256 price, address currency)`.
   - NFT is transferred to the Escrow contract via `transferFrom` (or seller approves Escrow).
   - Listing details stored in `mapping(bytes32 => Listing)`.
2. **Purchase**:
   - Buyer calls `buyItem(bytes32 listingId)` sending payment tokens.
   - Escrow executes atomic multi-transfer:
     1. Calculates platform fee (e.g. 1%) and royalty fee (e.g. 2.5%).
     2. Transfers royalty to royalty recipient (via ERC-2981).
     3. Transfers protocol fee to DAO treasury.
     4. Transfers net proceeds to seller.
     5. Transfers NFT to buyer.
3. **Safety Guidelines**:
   - Enforce **ReentrancyGuard** on all swap functions.
   - Employ the **Pull-over-Push** pattern for seller payouts (crediting a balance mapping) if payments are made in native currency, preventing malicious smart contracts from DoS-ing the marketplace.
   - Apply Checks-Effects-Interactions (CEI) strictly.

---

### 4.4 Expiration State Machine & Pricing Models

#### Expiration Lifecycle Timing
```solidity
enum DomainState {
    Available,      // Never registered or fully expired
    Active,         // block.timestamp < expiry
    GracePeriod,    // expiry <= block.timestamp < expiry + 90 days
    PremiumAuction  // expiry + 90 days <= block.timestamp < expiry + 111 days
}
```

#### Length-Based Pricing Tiers
Shorter names carry higher prestige and squatting risk; they are priced in annual rent tiers pegged to USD:
- **3 characters** (e.g., `btc.helyx`, `dao.helyx`): **\$640 / year**
- **4 characters** (e.g., `defi.helyx`, `atom.helyx`): **\$160 / year**
- **5+ characters** (e.g., `developer.helyx`): **\$5 / year**

#### The StablePriceOracle Pattern
The controller queries `IPriceOracle(oracle).price(name, duration)`:
- Fetches real-time native token / USD exchange rates from Chainlink, Pyth Network, or the native Cosmos SDK oracle module.
- Computes required native token payment:
  $$\text{NativeAmount} = \frac{\text{USDRent} \times 10^{18}}{\text{PriceFeedUSD}}$$
- Refunds any excess `msg.value` sent by the user.

#### Exponential Premium Decay Formula
During the 21-day Dutch auction phase:
$$\text{Premium}(t) = \text{START\_PREMIUM} \times \left(\frac{1}{2}\right)^{\frac{t}{\text{HALF\_LIFE}}}$$
Where:
- $\text{START\_PREMIUM} = \$100,000$ (or $\$2,000$ for standard tiers)
- $\text{HALF\_LIFE} = 48\text{ hours}$
- At $t = 0$: Premium = \$100,000
- At $t = 2\text{ days}$: Premium = \$50,000
- At $t = 14\text{ days}$: Premium = \$781
- At $t = 21\text{ days}$: Premium = \$0

---

## 5. JavaScript / TypeScript Resolution SDK Architecture

### 5.1 How Modern ENS Resolves Names (`viem` & Universal Resolver)

Historically, resolving an ENS name required three consecutive RPC round trips:
1. `eth_call` to `ENSRegistry` $\rightarrow$ returns Resolver contract address.
2. `eth_call` to `Resolver.supportsInterface()` $\rightarrow$ checks EIP-165 support.
3. `eth_call` to `Resolver.addr(node)` $\rightarrow$ returns address.

**The Modern Solution: `UniversalResolver.sol`**
ENS introduced `UniversalResolver.sol` (`0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`). It collapses the entire lookup into **a single `eth_call`**:
```solidity
function resolve(bytes calldata name, bytes calldata data) 
    external view returns (bytes memory result, address resolverAddress);
```
Under the hood, `UniversalResolver`:
1. Parses DNS-encoded name bytes.
2. Traverses the registry to find the authoritative resolver.
3. Handles EIP-2544 / ENSIP-10 wildcard resolution for subdomains.
4. Executes EIP-3668 (CCIP-Read) if records reside off-chain or on L2.
5. Returns the decoded result and resolver address in one trip.

Modern libraries like **viem** natively wrap this contract:
```typescript
import { createPublicClient, http } from 'viem';
import { normalize } from 'viem/ens';

const client = createPublicClient({ chain: helyxMainnet, transport: http() });
const address = await client.getEnsAddress({ name: normalize('alice.helyx') });
```

---

### 5.2 Architectural Blueprint: `@helyx/names-sdk`

To provide best-in-class developer experience, the Helyx Names SDK should be designed with the following principles:
- **Zero Heavy Dependencies**: Lightweight footprint, compatible with both `viem` and `ethers v6`.
- **Integrated ENSIP-15 Normalization**: Automatically canonicalizes domains and prevents homoglyph attacks.
- **Universal Resolver Engine**: 1 RPC round trip per lookup.
- **Native Dual Address Resolution**: Instant conversion between EVM `0x...` and Cosmos `helyx1...`.
- **Built-in Reverse Resolution with Bidirectional Forward Verification**.
- **In-Memory LRU Caching**: Configurable TTL cache to eliminate redundant RPC round trips in web dApps.

#### SDK Reference Implementation (`@helyx/names-sdk`)

```typescript
import { createPublicClient, http, toHex, keccak256, encodeFunctionData, decodeFunctionResult } from 'viem';
import { ensNormalize } from '@adraffy/ens-normalize';
import { bech32 } from 'bech32';

export interface HelyxConfig {
  rpcUrl: string;
  universalResolverAddress: `0x${string}`;
  registryAddress: `0x${string}`;
  bech32Prefix: string; // e.g., "helyx"
}

export class HelyxNames {
  private client: any;
  private config: HelyxConfig;
  private cache: Map<string, { val: string; exp: number }> = new Map();

  constructor(config: HelyxConfig) {
    this.config = config;
    this.client = createPublicClient({ transport: http(config.rpcUrl) });
  }

  /**
   * Normalizes a name according to ENSIP-15 specifications
   */
  public normalize(name: string): string {
    return ensNormalize(name);
  }

  /**
   * Computes recursive namehash for any domain
   */
  public namehash(name: string): `0x${string}` {
    const normalized = this.normalize(name);
    if (!normalized) return '0x' + '00'.repeat(32);
    
    const labels = normalized.split('.');
    let node: `0x${string}` = '0x' + '00'.repeat(32);
    
    for (let i = labels.length - 1; i >= 0; i--) {
      const labelHash = keccak256(toHex(labels[i]));
      node = keccak256(`0x${node.slice(2)}${labelHash.slice(2)}`);
    }
    return node;
  }

  /**
   * Converts an EVM 0x address into a native Cosmos Bech32 address
   */
  public hexToBech32(hexAddress: `0x${string}`, prefix = this.config.bech32Prefix): string {
    const cleanHex = hexAddress.startsWith('0x') ? hexAddress.slice(2) : hexAddress;
    const words = bech32.toWords(Buffer.from(cleanHex, 'hex'));
    return bech32.encode(prefix, words);
  }

  /**
   * Converts a Cosmos Bech32 address into an EVM 0x address
   */
  public bech32ToHex(bech32Address: string): `0x${string}` {
    const { words } = bech32.decode(bech32Address);
    const bytes = Buffer.from(bech32.fromWords(words));
    return `0x${bytes.toString('hex')}`;
  }

  /**
   * Resolves a name to an address (EVM or Bech32 format)
   */
  public async resolveAddress(name: string, format: 'hex' | 'bech32' = 'hex'): Promise<string | null> {
    const normalized = this.normalize(name);
    const cached = this.cache.get(`${normalized}:${format}`);
    if (cached && cached.exp > Date.now()) return cached.val;

    const node = this.namehash(normalized);

    // Call UniversalResolver.resolve(name, addrCallData)
    // Returns 20-byte EVM address
    const hexAddress = await this.queryUniversalResolver(node, normalized);
    if (!hexAddress) return null;

    const result = format === 'bech32' ? this.hexToBech32(hexAddress) : hexAddress;
    this.cache.set(`${normalized}:${format}`, { val: result, exp: Date.now() + 60_000 });
    return result;
  }

  /**
   * Performs reverse resolution with mandatory bidirectional verification
   */
  public async lookupAddress(address: string): Promise<string | null> {
    const hexAddress = address.startsWith('0x') 
      ? (address.toLowerCase() as `0x${string}`) 
      : this.bech32ToHex(address).toLowerCase() as `0x${string}`;

    // 1. Compute reverse node: <address_without_0x>.addr.reverse
    const reverseDomain = `${hexAddress.slice(2)}.addr.reverse`;
    const reverseNode = this.namehash(reverseDomain);

    // 2. Query reverse name
    const claimedName = await this.queryReverseName(reverseNode);
    if (!claimedName) return null;

    // 3. MANDATORY SECURITY CHECK: Bidirectional Forward Verification
    const forwardAddress = await this.resolveAddress(claimedName, 'hex');
    if (!forwardAddress || forwardAddress.toLowerCase() !== hexAddress) {
      console.warn(`[HelyxSecurity] Reverse record mismatch: ${claimedName} does not point to ${hexAddress}`);
      return null;
    }

    return claimedName;
  }

  private async queryUniversalResolver(node: `0x${string}`, name: string): Promise<`0x${string}` | null> {
    // Universal Resolver query logic via viem
    // Encodes DNS wire format + addr(node) query
    // ...
    return '0x0000000000000000000000000000000000000000'; // Stub for illustration
  }

  private async queryReverseName(reverseNode: `0x${string}`): Promise<string | null> {
    // Reverse resolution query logic
    // ...
    return null;
  }
}
```

---

## 6. Strategic Recommendations for Helyx Names

Based on the synthesis of ENS, Cosmos, and Cosmos-EVM ecosystems, we propose the following concrete architectural blueprint for **Helyx Names**:

### 1. Smart Contract Architecture
- **TLD**: `.helyx` (Top-Level Domain).
- **Registry**: `HelyxRegistry.sol` (Minimalist, immutable, EIP-137 namehash).
- **Base Registrar**: `HelyxBaseRegistrar.sol` (ERC-721 token representing second-level ownership, managing expiries and grace periods).
- **Controller**: `HelyxRegistrarController.sol` (Commit-reveal registration, USD price oracle, multi-record initialization).
- **Default Resolver**: `HelyxPublicResolver.sol` (Multichain ENSIP-9, text records ENSIP-5, contenthash ENSIP-7).
- **Universal Resolver**: `HelyxUniversalResolver.sol` (Single RPC round-trip resolver).
- **Reverse Registrar**: `HelyxReverseRegistrar.sol` (Default reverse lookup registry).

### 2. Tailoring Commit-Reveal to CometBFT
- Because the underlying chain runs CometBFT with 1-2 second block times and instant finality, set:
  - `minCommitmentAge = 12 seconds` (~6 blocks).
  - `maxCommitmentAge = 86,400 seconds` (24 hours).
- This delivers **sub-15-second registration UX** from start to finish while fully thwarting mempool front-running searchers.

### 3. Native Address Duality Handling
- Integrate with the Ethermint/evmOS **Bech32 Precompile** (`0x0000000000000000000000000000000000000400`).
- The `HelyxPublicResolver` automatically maps coin type `60` (EVM) to coin type `118` / native Helyx coin type using this precompile. Users never have to configure their Cosmos address separately from their EVM address.

### 4. Robust Expiration & Anti-Squatting
- **Active Period**: Configurable from 1 to 10 years.
- **Grace Period**: 90 days (renewal restricted to previous owner).
- **Exponential Decay Premium Auction**: 21 days starting at \$100,000 premium with a 48-hour half-life, decaying to \$0.
- **Pricing**: USD-denominated via `StablePriceOracle` connected to native oracles ($5/yr for 5+ chars, $160/yr for 4 chars, $640/yr for 3 chars).

### 5. Client Library Ecosystem
- Ship a lightweight `@helyx/names-sdk` alongside a viem plugin.
- Support both Keplr and MetaMask out of the box.
- Provide direct CLI tools for domain registration, resolution, and reverse record setup.

---

## 7. Sources & Reference Material

1. **Ethereum Name Service (ENS)**:
   - [ENS Contracts Repository](https://github.com/ensdomains/ens-contracts)
   - [ENS Documentation & Specifications](https://docs.ens.domains)
   - [ENSIP-15: Normalization Standard](https://docs.ens.domains/ensips/15)
   - [ENSIP-9 / EIP-2304: Multichain Address Resolution](https://docs.ens.domains/ensips/9)
   - [ENS Universal Resolver Specification](https://docs.ens.domains/resolvers/universal)
2. **Cosmos Ecosystem Name Services**:
   - [ICNS Protocol (Interchain Name Service)](https://github.com/icns-xyz)
   - [Stargaze Names (`public-awesome/names`)](https://github.com/public-awesome/names)
   - [ArchID Protocol (Archway Names)](https://github.com/archid-protocol)
3. **Cosmos EVM & Address Duality**:
   - [Evmos EVM Extensions & Precompiles](https://docs.evmos.org/develop/smart-contracts/precompiles)
   - [Ethermint Address Conversion & Bech32 Precompile](https://github.com/evmos/ethermint)
   - [Canto Identity & Namespace Protocols (Code4rena Audit)](https://github.com/code-423n4/2023-03-canto-identity)
   - [Code4rena Canto Identity Findings](https://github.com/code-423n4/2023-03-canto-identity-findings)
4. **Tooling & Standards**:
   - [Viem ENS Implementation](https://viem.sh/docs/ens/getEnsAddress)
   - [`@ensdomains/address-encoder`](https://github.com/ensdomains/address-encoder)
   - [SLIP-0044: Registered Cryptocurrency Coin Types](https://github.com/satoshilabs/slips/blob/master/slip-0044.md)
   - [CometBFT & Skip Protocol MEV Architecture](https://skip.money)
