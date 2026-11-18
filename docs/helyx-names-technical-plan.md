# HELYX NAMES — Planejamento Técnico, Arquitetura e Viabilidade

**"Your identity on Genesis L1."**

**Data:** 2026-11-18
**Status:** PLAN MODE — Nenhum código implementado, nenhum arquivo criado no projeto.

---

## Sumário

1. [Resumo Executivo](#1-resumo-executivo)
2. [Viabilidade do Helyx Names na Genesis L1](#2-viabilidade-do-helyx-names-na-genesis-l1)
3. [Resultados da Investigação do MCP do GL1X](#3-resultados-da-investigação-do-mcp-do-gl1x)
4. [Análise do Address Converter](#4-análise-do-address-converter)
5. [Análise do Código-fonte do GL1X](#5-análise-do-código-fonte-do-gl1x)
6. [Arquitetura Recomendada](#6-arquitetura-recomendada)
7. [Arquitetura dos Contratos](#7-arquitetura-dos-contratos)
8. [Modelo de Dados e Resolução](#8-modelo-de-dados-e-resolução)
9. [Associação Cosmos/EVM](#9-associação-cosmosevm)
10. [Registro, Expiração e Renovação](#10-registro-expiração-e-renovação)
11. [Marketplace](#11-marketplace)
12. [Integração com Carteiras](#12-integração-com-carteiras)
13. [Infraestrutura e Hospedagem](#13-infraestrutura-e-hospedagem)
14. [Integração com Outros Aplicativos](#14-integração-com-outros-aplicativos)
15. [Segurança](#15-segurança)
16. [Estrutura de Diretórios](#16-estrutura-de-diretórios)
17. [Roadmap](#17-roadmap)
18. [Decisões Pendentes](#18-decisões-pendentes)
19. [Riscos e Limitações](#19-riscos-e-limitações)
20. [Próximos Passos Recomendados](#20-próximos-passos-recomendados)

---

## 1. Resumo Executivo

O **Helyx Names** é um serviço de identidade e resolução de endereços para o ecossistema **Genesis L1**. Permitirá que usuários registrem nomes legíveis como `lucas.genesis` e os associem a endereços Cosmos (`genesis1...`) e EVM (`0x...`), com propriedade representada por NFTs (ERC-721), marketplace integrado, e uma biblioteca pública para resolução por terceiros.

### Conclusão de viabilidade

> [!IMPORTANT]
> **O Helyx Names é tecnicamente viável na Genesis L1.** A rede suporta contratos Solidity, ERC-721, e compartilha a mesma chave criptográfica entre endereços Cosmos e EVM (EthSecp256k1, coin-type 60). Isso simplifica significativamente a associação de endereços.

A arquitetura recomendada é baseada em **contratos Solidity na EVM da Genesis L1**, um **frontend estático hospedado na Cloudflare Pages**, e consultas diretas via **JSON-RPC** — sem backend permanente.

---

## 2. Viabilidade do Helyx Names na Genesis L1

### 2.1. Parâmetros confirmados da Genesis L1

| Parâmetro | Valor | Status |
|---|---|---|
| **Arquitetura** | Cosmos SDK + CometBFT | ✅ Confirmado |
| **EVM** | Integrada (Ethermint/Cronos fork) | ✅ Confirmado |
| **Chain ID Cosmos** | `genesis_29-2` | ✅ Confirmado |
| **Chain ID EVM** | `29` (`0x1d`) | ✅ Confirmado |
| **Bech32 Prefix** | `genesis` | ✅ Confirmado |
| **Token nativo** | L1 (L1 coin) | ✅ Confirmado |
| **Denominação base** | `el1` (18 decimais) | ✅ Confirmado |
| **Coin Type (BIP-44)** | `60` (padrão Ethereum) | ✅ Confirmado |
| **Chave criptográfica** | `EthSecp256k1` | ✅ Confirmado |
| **Suporte a Solidity** | Sim (Hardhat/Foundry) | ✅ Confirmado |
| **Suporte a ERC-721** | Sim (OpenZeppelin) | ✅ Confirmado |
| **Foco do ecossistema** | DeSci (Ciência descentralizada) | ✅ Confirmado |

**Fontes:** genesisl1.com, l1coin.com, chainlist.org, thirdweb.com, cosmos.directory

### 2.2. Endpoints de rede

| Tipo | URL | Status |
|---|---|---|
| **EVM JSON-RPC** | `https://rpc.genesisl1.org` | ✅ Confirmado |
| **EVM RPC Alt 1** | `https://evm.genesisl1.firsttensor.com` | ✅ Confirmado |
| **EVM RPC Alt 2** | `https://29.rpc.thirdweb.com` | ✅ Confirmado |
| **Tendermint RPC** | `https://26657.genesisl1.org` | ✅ Confirmado |
| **Cosmos REST/LCD** | `https://1317.genesisl1.org` | ✅ Confirmado |
| **Explorer** | `https://explorer.genesisl1.org` | ✅ Confirmado |
| **GL1X Explorer** | `https://gl1x.com` | ✅ Confirmado |

**Fontes:** chainlist.org, l1coin.com, genesisl1.org

### 2.3. Repositórios GitHub

| Repositório | Descrição |
|---|---|
| `GenesisL1/genesis-crypto` | Mainnet (fork do Cronos) |
| `GenesisL1/genesis-ethermint` | Legacy (fork do Evmos, blocos 0-7.400.000) |

**Fonte:** github.com/GenesisL1

### 2.4. Suporte a contratos inteligentes

A Genesis L1 suporta a implantação de contratos Solidity padrão usando:
- **Hardhat** com `chainId: 29` e `url: "https://rpc.genesisl1.org"`
- **Foundry** (pode requerer flag `--legacy` para compatibilidade com fee market)
- **OpenZeppelin** para ERC-721, `Ownable`, `ReentrancyGuard`
- **Verificação** via Blockscout/Sourcify no explorer

> [!NOTE]
> A flag `--legacy` no Foundry pode ser necessária porque algumas chains Cosmos-EVM não implementam completamente EIP-1559. Isso precisa ser validado na prática.

### 2.5. Funcionalidades a validar

| Funcionalidade | Status |
|---|---|
| Recebimento de L1 nativo por contratos (`payable`) | ⚠️ Hipótese — precisa de teste |
| Transferência de L1 de contratos (`call{value}`) | ⚠️ Hipótese — precisa de teste |
| `block.timestamp` confiável para expiração | ⚠️ Hipótese — precisa de teste |
| Existência de testnet pública | ⚠️ Não confirmada claramente |
| Faucet para desenvolvimento | ⚠️ Não confirmado |
| Gas price stability | ⚠️ Precisa de investigação |

---

## 3. Resultados da Investigação do MCP do GL1X

### 3.1. O que é o MCP do GL1X

O GL1X disponibiliza um servidor **Model Context Protocol (MCP)** em `https://gl1x.com/mcp`:
- **87 ferramentas read-only** acessíveis sem API key
- Conexão via SSE/HTTP transport stream
- Compatível com assistentes AI (Claude, ChatGPT)
- Combina dados blockchain com bioinformática

**Fonte:** Morningstar/PR Newswire, genesisl1.com

### 3.2. Ferramentas relevantes para o Helyx Names

> [!IMPORTANT]
> **Limitação:** Não foi possível conectar diretamente ao MCP para enumerar as 87 ferramentas. O MCP não está disponível como plugin no Marketplace do Antigravity, e o acesso direto via HTTP requer um client MCP configurado. As informações abaixo são baseadas em documentação pública e press releases.

#### Categorias de ferramentas documentadas

| Categoria | Relevância para Helyx Names | Uso potencial |
|---|---|---|
| **Consulta de blocos e transações** | 🟢 Alta | Verificar transações de registro/renovação, debug |
| **Consulta de contas e balanços** | 🟢 Alta | Verificar propriedade de endereços, balanços para registros |
| **Validadores e staking** | 🟡 Média | Suporte a identidades de validadores |
| **Supply e métricas de L1** | 🟡 Média | Precificação, economia do serviço |
| **Governança** | 🔴 Baixa | Não diretamente aplicável |
| **Bioinformática (BLAST, PDB, etc.)** | 🔴 Baixa | Não aplicável ao Helyx Names |
| **PubMed search** | 🔴 Baixa | Não aplicável |

#### Ferramentas que poderiam ajudar no desenvolvimento

1. **Consulta de contas**: Verificar endereços, confirmar relação Cosmos↔EVM de contas reais
2. **Consulta de blocos**: Validar timestamps para lógica de expiração
3. **Validadores**: Mapear `genesisvaloper1...` para contas, suporte futuro a identidade de validadores
4. **Métricas de supply**: Informar precificação e economia

### 3.3. Recomendação para investigação do MCP

Para investigar completamente, seria necessário:

1. **Configurar um client MCP** (ex: via Claude Desktop ou similar) apontando para `https://gl1x.com/mcp`
2. **Listar todas as ferramentas** e seus schemas
3. **Testar consultas** de contas, blocos e validadores
4. **Documentar** quais ferramentas retornam dados úteis para o Helyx Names

> [!TIP]
> Se o MCP do GL1X for instalado como plugin (MCP server) no Antigravity, seria possível investigar as 87 ferramentas diretamente. Recomenda-se configurar isso como passo prático na Fase 1 do roadmap.

---

## 4. Análise do Address Converter

### 4.1. Mecanismo de conversão

A conversão entre endereços `genesis1...` (Cosmos bech32) e `0x...` (EVM hex) na Genesis L1 é uma **transformação matemática determinística**, não uma consulta a banco de dados.

```mermaid
flowchart LR
    A["Chave Privada<br/>(EthSecp256k1)"] --> B["Chave Pública<br/>(uncompressed)"]
    B --> C["20 bytes<br/>(últimos 20 bytes do hash Keccak-256)"]
    C --> D["0x... (hex)"]
    C --> E["genesis1... (bech32)"]
    
    style C fill:#f9f,stroke:#333,stroke-width:2px
```

> [!IMPORTANT]
> **Descoberta fundamental:** Na Genesis L1, como em toda chain Cosmos-EVM com coin-type 60 e EthSecp256k1, o endereço Cosmos `genesis1...` e o endereço EVM `0x...` representam **os mesmos 20 bytes subjacentes**, apenas com encodings diferentes (bech32 vs hexadecimal).

### 4.2. Detalhes técnicos da conversão

**EVM → Bech32:**
1. Remove o prefixo `0x` do endereço EVM
2. Decodifica os 40 caracteres hex em 20 bytes
3. Converte os 20 bytes (8-bit) para palavras de 5-bit (padrão bech32)
4. Codifica com prefixo `genesis` e checksum bech32

**Bech32 → EVM:**
1. Decodifica o endereço bech32 (extrai prefixo e palavras de 5-bit)
2. Converte as palavras de 5-bit de volta para 20 bytes (8-bit)
3. Codifica os 20 bytes como string hexadecimal com prefixo `0x`

**Biblioteca padrão:** `bech32` (npm) — a mesma usada em toda chain Cosmos.

### 4.3. Implicações para o Helyx Names

| Implicação | Análise |
|---|---|
| **Associação automática** | Um `genesis1...` e seu correspondente `0x...` pertencem **necessariamente** à mesma chave privada |
| **Prova de propriedade** | Demonstrar controle sobre um endereço prova controle sobre o outro (mesma chave) |
| **Simplicidade** | Não é necessário provar separadamente a posse de cada endereço |
| **Armazenamento** | Basta armazenar um (tokenId baseado em um formato), o outro é derivável |

### 4.4. Distinção importante: conversão vs. associação

> [!WARNING]
> **Embora a conversão seja determinística, isso NÃO significa que todo endereço `genesis1...` observado na rede tenha obrigatoriamente sido criado com `ethsecp256k1`.** Contas importadas de ferramentas Cosmos puras podem usar `secp256k1` padrão (coin-type 118), caso em que a conversão bech32↔hex NÃO representaria a mesma conta. No entanto, como a Genesis L1 é configurada nativamente para coin-type 60 e `ethsecp256k1`, na prática **contas normais** na rede compartilham a mesma chave.

### 4.5. Estratégia recomendada para o Helyx Names

1. **Para o registro via EVM (MetaMask):** O contrato Solidity captura `msg.sender` (endereço `0x...`). O endereço `genesis1...` correspondente pode ser derivado no frontend via conversão bech32.
2. **Para o registro via Cosmos (Keplr):** Captura o endereço `genesis1...`. O `0x...` correspondente é derivável.
3. **Associação de endereços "externos":** Se um usuário quiser associar um endereço de outra rede (ex: outro Cosmos chain), aí sim seria necessário prova de propriedade por assinatura.

### 4.6. Endereços de validador

O prefixo `genesisvaloper1...` é derivado dos **mesmos 20 bytes** do endereço de conta `genesis1...`, apenas com prefixo bech32 diferente (`genesisvaloper` ao invés de `genesis`). Portanto:

- `genesis1abc...` → `genesisvaloperabc...` → `0xABC...` : todos representam a mesma chave
- Se o Helyx Names registrar um nome para `0xABC...`, o nome pode ser associado automaticamente ao validador operado pela mesma chave

---

## 5. Análise do Código-fonte do GL1X

### 5.1. Limitação de acesso

> [!NOTE]
> O código-fonte do GL1X não foi encontrado em repositório público no GitHub sob a organização `GenesisL1`. O GL1X é descrito como open-source (licença MIT para componentes do explorer), mas o repositório específico do frontend/explorer não foi localizado nos resultados de busca. Repositórios encontrados referem-se ao nó da blockchain (`genesis-crypto`, `genesis-ethermint`), não ao explorer.

### 5.2. Componentes inferidos do GL1X

Com base na investigação de funcionalidades do gl1x.com:

| Componente | Tecnologia provável | Referência para Helyx Names |
|---|---|---|
| **Frontend** | React/Next.js ou similar SPA | ✅ Padrão de referência |
| **Conexão EVM RPC** | ethers.js ou viem | ✅ Reutilizável |
| **Conexão Cosmos RPC** | @cosmjs/stargate | ✅ Reutilizável |
| **Address Converter** | Biblioteca `bech32` | ✅ Reutilizável diretamente |
| **MCP Server** | Protocolo MCP (SSE/HTTP) | 🟡 Referência para futuro |
| **Broccoli** | Engine de clustering de busca | 🔴 Não aplicável |
| **Bioinformática** | BLAST, PDB parsers | 🔴 Não aplicável |

### 5.3. Padrões úteis do ecossistema

Do repositório `genesis-crypto` (fork do Cronos):

1. **Configuração de chave:** `config.SetCoinType(60)` — confirma o uso de derivação Ethereum
2. **Módulos Cosmos:** `x/evm`, `x/bank`, `x/staking`, `x/gov` — módulos padrão disponíveis
3. **Suporte a IBC:** Inter-Blockchain Communication habilitado

### 5.4. Bibliotecas JavaScript a considerar

Baseado no stack do ecossistema:

| Biblioteca | Propósito | Uso no Helyx Names |
|---|---|---|
| `ethers.js` ou `viem` | Interação com EVM, contratos, carteiras | Essencial |
| `@cosmjs/stargate` | Interação Cosmos SDK | Secundário (consultas nativas) |
| `@cosmjs/encoding` | Conversão bech32 | Essencial para address converter |
| `bech32` (npm) | Encoding/decoding bech32 puro | Alternativa leve ao cosmjs |
| `@openzeppelin/contracts` | Contratos ERC-721, segurança | Essencial |

---

## 6. Arquitetura Recomendada

### 6.1. Visão geral

```mermaid
flowchart TB
    subgraph "Frontend (Cloudflare Pages)"
        UI["Helyx Names UI<br/>(React SPA)"]
        SDK["helyx-resolver SDK"]
    end
    
    subgraph "Carteiras"
        MM["MetaMask"]
        KP["Keplr"]
    end
    
    subgraph "Genesis L1 Blockchain"
        REG["HelixRegistry.sol<br/>(ERC-721 + Registro)"]
        RES["HelixResolver.sol<br/>(Resolução de nomes)"]
        MKT["HelixMarketplace.sol<br/>(Compra/Venda)"]
    end
    
    subgraph "RPC Endpoints"
        RPC["JSON-RPC<br/>(rpc.genesisl1.org)"]
    end
    
    UI --> MM
    UI --> KP
    UI --> RPC
    SDK --> RPC
    RPC --> REG
    RPC --> RES
    RPC --> MKT
    MM --> RPC
    KP --> RPC
```

### 6.2. Decisões arquiteturais

| Decisão | Escolha | Justificativa |
|---|---|---|
| **Plataforma de contratos** | Solidity na EVM | Genesis L1 suporta nativamente; maior ecossistema de ferramentas |
| **Padrão de propriedade** | ERC-721 | Padrão maduro, transferível, compatível com marketplace |
| **Frontend** | React SPA estático | Cloudflare Pages, sem backend |
| **Backend** | Nenhum | Consultas diretas ao RPC |
| **Banco de dados** | Nenhum | On-chain é a fonte da verdade |
| **Hospedagem** | Cloudflare Pages (free) | Bandwidth ilimitado, SSL incluso |
| **Framework de contratos** | Hardhat (recomendado) | Melhor docs para iniciantes que Foundry |
| **Interação EVM** | ethers.js v6 | Maduro, bem documentado |

### 6.3. Por que Solidity e não CosmWasm?

| Critério | Solidity (EVM) | CosmWasm |
|---|---|---|
| Suporte na Genesis L1 | ✅ Nativo | ⚠️ Não confirmado |
| Ferramentas (Hardhat, Foundry) | ✅ Amplas | 🟡 Limitadas |
| ERC-721 (NFTs) | ✅ Padrão | CW-721 (diferente) |
| MetaMask | ✅ Nativo | ❌ Não suporta |
| Ecosystem de auditorias | ✅ Amplo | 🟡 Menor |
| Referências (ENS) | ✅ Diretas | ❌ Incompatíveis |

> [!IMPORTANT]
> **Recomendação:** Usar Solidity na EVM. CosmWasm não é confirmado como disponível na Genesis L1 e traria complexidade desnecessária.

---

## 7. Arquitetura dos Contratos

### 7.1. Separação de contratos

Seguindo o padrão ENS (adaptado para menor complexidade):

```mermaid
classDiagram
    class HelixRegistry {
        +mapping names
        +ERC-721 ownership
        +register(name, duration)
        +renew(name, duration)
        +setResolver(name, resolver)
        +ownerOf(tokenId)
        +nameExpiry(tokenId)
    }
    
    class HelixResolver {
        +mapping cosmosAddr
        +mapping evmAddr
        +mapping metadata
        +setCosmosAddress(tokenId, addr)
        +setEvmAddress(tokenId, addr)
        +resolve(name) → addresses
        +reverseResolve(address) → name
    }
    
    class HelixMarketplace {
        +mapping listings
        +listName(tokenId, price)
        +buyName(listingId)
        +cancelListing(listingId)
        +buyAndRenew(listingId, duration)
    }
    
    HelixRegistry --> HelixResolver : "aponta para"
    HelixMarketplace --> HelixRegistry : "transfere NFTs"
```

### 7.2. Contrato HelixRegistry (Principal)

**Responsabilidades:**
- Herda de ERC-721 (OpenZeppelin)
- Registra nomes (mint de NFT)
- Gerencia expiração e renovação
- Implementa commit-reveal (anti-front-running)
- Calcula `tokenId` como `keccak256(name)` (similar ao namehash do ENS, simplificado por haver apenas um TLD)

**Mapeamentos principais:**
```
mapping(bytes32 => uint256) nameToExpiry;      // tokenId => timestamp de expiração
mapping(bytes32 => bool) commitments;           // commit-reveal
mapping(uint256 => string) tokenIdToName;       // tokenId => nome legível
```

### 7.3. Contrato HelixResolver

**Responsabilidades:**
- Armazena endereços associados ao nome
- Permite resolução direta (nome → endereço) e reversa (endereço → nome)
- Apenas o proprietário do NFT pode atualizar os registros

**Mapeamentos principais:**
```
mapping(bytes32 => bytes) cosmosAddress;    // tokenId => endereço Cosmos (bytes)
mapping(bytes32 => address) evmAddress;     // tokenId => endereço EVM
mapping(bytes32 => string) textRecords;     // tokenId => metadados opcionais
mapping(address => bytes32) reverseEvm;     // endereço EVM => tokenId (reverso)
```

### 7.4. Contrato HelixMarketplace

**Responsabilidades:**
- Listar nomes para venda
- Escrow do NFT durante listagem
- Compra atômica (transferência simultânea de NFT e pagamento)
- Taxa do marketplace
- Opção de renovação integrada à compra

### 7.5. Avaliação: contrato único vs. separados

| Abordagem | Prós | Contras |
|---|---|---|
| **Contrato único** | Simples, menos chamadas | Maior tamanho, difícil upgrade |
| **Contratos separados** (recomendado) | Modular, upgradeable, auditável | Mais complexo, mais gas em interações |

**Recomendação:** 3 contratos separados (Registry, Resolver, Marketplace). O Registry e Resolver são essenciais para o MVP; o Marketplace pode ser adicionado depois.

---

## 8. Modelo de Dados e Resolução

### 8.1. Estrutura do nome

| Campo | Especificação |
|---|---|
| **TLD** | `.genesis` (fixo, não registrável) |
| **SLD** | O nome registrável (ex: `lucas` em `lucas.genesis`) |
| **Formato completo** | `{nome}.genesis` |
| **TokenId** | `keccak256(bytes(nome))` — hash do SLD apenas |

### 8.2. Regras de nomenclatura

| Regra | Valor | Justificativa |
|---|---|---|
| **Comprimento mínimo** | 3 caracteres | Nomes curtos têm alto valor, previne squatting |
| **Comprimento máximo** | 64 caracteres | Limite prático |
| **Caracteres permitidos** | `a-z`, `0-9`, `-` (hífen) | Simplicidade, compatibilidade |
| **Restrições** | Não pode começar/terminar com `-` | Padrão DNS |
| **Case** | Case-insensitive (normalizado para lowercase) | Conveniência do usuário |

### 8.3. Nomes reservados (proposta)

Deve existir uma lista de nomes reservados para:
- Nomes do protocolo: `helyx`, `genesis`, `l1`, `admin`, `system`, `validator`
- Nomes ofensivos ou abusivos
- Nomes de chains: `cosmos`, `ethereum`, `bitcoin`
- Termos técnicos que poderiam causar confusão: `null`, `undefined`, `0x`

> [!NOTE]
> A lista exata de nomes reservados é uma **decisão pendente** que deve ser definida antes do deploy.

### 8.4. Modelo de resolução

```mermaid
sequenceDiagram
    participant App as Aplicação
    participant SDK as helyx-resolver
    participant RPC as Genesis L1 RPC
    participant Reg as HelixRegistry
    participant Res as HelixResolver
    
    App->>SDK: resolve("lucas.genesis")
    SDK->>SDK: Normaliza nome, calcula tokenId
    SDK->>RPC: call HelixRegistry.nameExpiry(tokenId)
    RPC->>Reg: Verifica se nome existe e está válido
    Reg-->>RPC: expiry timestamp
    
    alt Nome válido (não expirado)
        SDK->>RPC: call HelixResolver.resolve(tokenId)
        RPC->>Res: Busca endereços
        Res-->>RPC: {cosmos: "genesis1...", evm: "0x..."}
        RPC-->>SDK: Endereços
        SDK-->>App: {cosmos, evm, owner, expiry}
    else Nome expirado ou inexistente
        SDK-->>App: null (nome não registrado)
    end
```

### 8.5. Resolução reversa

A resolução reversa (endereço → nome) é mais complexa:

1. O proprietário do nome define um **registro reverso** no HelixResolver
2. O contrato verifica que `msg.sender` é o endereço sendo registrado
3. Um endereço só pode ter **um** nome reverso por vez
4. A resolução reversa é **opt-in** (o proprietário deve explicitamente configurar)

---

## 9. Associação Cosmos/EVM

### 9.1. Modelo simplificado (recomendado para MVP)

Graças à arquitetura da Genesis L1 (coin-type 60, EthSecp256k1):

> **Registrar via EVM = automaticamente ter ambos os endereços.**

Quando um usuário registra um nome via MetaMask ou Keplr (modo EVM), o `msg.sender` (`0x...`) é capturado. O endereço `genesis1...` correspondente pode ser:

1. **Derivado no frontend** via conversão bech32 (zero custo on-chain)
2. **Armazenado opcionalmente** no Resolver para facilitar consultas

```mermaid
flowchart LR
    A["Registro via MetaMask<br/>msg.sender = 0xABC..."] --> B["Contrato armazena<br/>owner = 0xABC..."]
    B --> C["Frontend calcula<br/>genesis1... = bech32(0xABC...)"]
    B --> D["Resolver armazena<br/>evmAddr = 0xABC..."]
    C --> E["Resolver armazena<br/>cosmosAddr = genesis1..."]
```

### 9.2. Prova de propriedade

| Cenário | Mecanismo | Complexidade |
|---|---|---|
| **Mesmo par Genesis (Cosmos/EVM)** | Conversão matemática | 🟢 Trivial |
| **Endereço de outra chain Cosmos** | Assinatura off-chain + verificação on-chain | 🟡 Médio |
| **Endereço de outra EVM chain** | Não aplicável (escopo futuro) | 🔴 Fora do escopo MVP |

### 9.3. Associação de endereços externos (futuro)

Para associar um endereço de outra rede (ex: `cosmos1...` do Cosmos Hub), seria necessário:

1. O usuário assina uma mensagem off-chain com a chave do endereço externo
2. A mensagem contém: nome, endereço do proprietário no Helyx, nonce
3. A assinatura é verificada off-chain (ou on-chain se houver suporte)
4. O Resolver registra a associação

> [!WARNING]
> Verificação de assinaturas Cosmos SDK (`secp256k1` standard, coin-type 118) em contratos Solidity é **não-trivial**. Para o MVP, recomenda-se focar apenas nos endereços nativos Genesis L1 (mesmo par de chaves).

### 9.4. Consequências da transferência de NFT

Quando um nome é transferido (venda ou transferência direta):

1. **O NFT é transferido** para o novo proprietário
2. **Os registros de resolução devem ser limpos** ou mantidos com aviso
3. **O novo proprietário configura** seus próprios endereços
4. **Registros reversos** do antigo proprietário são invalidados

**Recomendação:** Limpar automaticamente os registros de resolução na transferência. O novo proprietário deve configurar seus endereços explicitamente. Isso previne que endereços do antigo proprietário sejam erroneamente resolvidos sob o novo nome.

### 9.5. Identidades de validadores

A Genesis L1 usa o padrão Cosmos para validadores:

| Tipo | Prefixo | Relação |
|---|---|---|
| Conta | `genesis1...` | Endereço base |
| Operador do validador | `genesisvaloper1...` | Mesmo 20 bytes, prefixo diferente |
| Consenso | `genesisvalcons1...` | Mesmo 20 bytes, prefixo diferente |

**Para o Helyx Names:**
- Se `genesis1abc...` registra `meunome.genesis`, e `genesisvaloperabc...` é um validador, então `meunome.genesis` pode ser exibido como identidade do validador
- O GL1X poderia mostrar nomes de validadores automaticamente via resolução reversa
- **Não é necessário** um mecanismo separado de registro de validadores — a conversão de prefixo bech32 é suficiente

---

## 10. Registro, Expiração e Renovação

### 10.1. Máquina de estados do ciclo de vida

```mermaid
stateDiagram-v2
    [*] --> Disponível: Nome nunca registrado
    Disponível --> Comprometido: commit(hash)
    Comprometido --> Ativo: register(nome, salt) + pagamento
    Comprometido --> Disponível: Timeout do commit (24h)
    Ativo --> Ativo: renew() + pagamento
    Ativo --> Carência: Expiração (1 ano)
    Carência --> Ativo: renew() + pagamento
    Carência --> Disponível: 30 dias sem renovação
    
    Ativo --> ListadoVenda: listForSale()
    ListadoVenda --> Ativo: cancelListing() / nome vendido
    ListadoVenda --> Carência: Expiração durante listagem
    
    note right of Ativo
        Proprietário pode:
        - Configurar endereços
        - Renovar
        - Transferir
        - Listar para venda
    end note
    
    note right of Carência
        30 dias de carência
        Apenas o proprietário
        pode renovar
    end note
```

### 10.2. Regras de registro

| Parâmetro | Valor |
|---|---|
| **Duração padrão** | 1 ano (365 dias) |
| **Período de carência** | 30 dias após expiração |
| **Renovação antecipada** | Permitida a qualquer momento |
| **Acúmulo de renovações** | Sim (pode renovar por múltiplos anos) |
| **Commit-reveal** | 60 segundos de espera mínima, 24 horas de validade |

### 10.3. Cálculo de validade

```
expiryTimestamp = block.timestamp + (duration * 365 days)
// Se renovação:
expiryTimestamp = max(currentExpiry, block.timestamp) + (duration * 365 days)
```

### 10.4. Implementação do commit-reveal

**Fase 1 — Commit (oculta a intenção):**
```
commitment = keccak256(abi.encodePacked(name, owner, salt))
```
- O usuário gera um `salt` aleatório no frontend
- Envia `commitment` para o contrato (tx de ~50k gas)
- Ninguém sabe qual nome está sendo registrado

**Fase 2 — Espera (mínimo 60 segundos):**
- Pelo menos 60 segundos devem passar
- O commit expira após 24 horas

**Fase 3 — Reveal/Register:**
- O usuário envia `name`, `salt` e `msg.value` (pagamento)
- O contrato recalcula o hash e verifica com o commitment armazenado
- Se válido e tempo correto: registra o nome, minta o NFT

**Custo/benefício do commit-reveal:**

| Aspecto | Avaliação |
|---|---|
| Proteção contra front-running | ✅ Excelente |
| Custo em gas | 🟡 Uma transação extra (~50k gas) |
| Complexidade UX | 🟡 Duas transações em vez de uma |
| Implementação | 🟢 Padrão bem estabelecido (ENS) |

### 10.5. Concorrência para nomes liberados

Quando um nome sai do período de carência:
1. Qualquer pessoa pode iniciar um commit-reveal para o nome
2. O primeiro commit não garante o registro (precisa do reveal)
3. Se dois commits forem feitos para o mesmo nome, o primeiro a fazer o reveal com sucesso registra
4. O commit-reveal naturalmente protege contra corrida

### 10.6. Segurança de timestamps

| Risco | Mitigação |
|---|---|
| Validadores podem manipular `block.timestamp` | Variação típica de poucos segundos; irrelevante para períodos de dias/anos |
| Clock skew | O CometBFT mantém timestamps consistentes entre validadores |
| Expiração exata | Não depende de segundo preciso; carência de 30 dias absorve qualquer imprecisão |

### 10.7. Efeitos da expiração

| Estado | NFT | Endereços | Marketplace |
|---|---|---|---|
| **Ativo** | ✅ Válido, transferível | ✅ Resolvíveis | ✅ Pode ser listado |
| **Carência** | ⚠️ Existe, não transferível | ⚠️ Resolvíveis com aviso | ❌ Listagem cancelada |
| **Expirado** | 🔥 Deve ser queimado/invalidado | ❌ Não resolvíveis | ❌ Não listável |

> [!TIP]
> O NFT pode ser implementado como "não transferível" durante o período de carência para evitar que nomes quase expirados sejam vendidos sem o comprador saber.

---

## 11. Marketplace

### 11.1. Fluxo de compra

```mermaid
sequenceDiagram
    participant Vendedor
    participant Marketplace as HelixMarketplace
    participant Registry as HelixRegistry
    participant Comprador
    
    Vendedor->>Registry: approve(marketplace, tokenId)
    Vendedor->>Marketplace: listName(tokenId, preço)
    Marketplace->>Registry: transferFrom(vendedor, marketplace, tokenId)
    Note over Marketplace: NFT em escrow
    
    Comprador->>Marketplace: buyName(listingId) + L1
    Marketplace->>Marketplace: Calcula taxa do marketplace
    Marketplace->>Vendedor: Transfere (preço - taxa)
    Marketplace->>Registry: transferFrom(marketplace, comprador, tokenId)
    Note over Comprador: Comprador é novo proprietário
    Comprador->>Registry: Configura novos endereços
```

### 11.2. Compra com renovação

Uma funcionalidade diferenciada: o comprador pode renovar o nome no mesmo fluxo da compra.

```
function buyAndRenew(uint256 listingId, uint256 renewalYears) payable {
    // 1. Verifica pagamento: preço + taxa de renovação
    // 2. Executa compra (transfere NFT)
    // 3. Renova o nome (estende expiração)
    // Tudo atômico em uma única transação
}
```

**Benefícios:**
- Evita que o comprador adquira um nome prestes a expirar
- Reduz fricção (uma transação em vez de duas)
- Garante que o comprador recebe o nome com validade conhecida

### 11.3. Regras do marketplace

| Regra | Detalhe |
|---|---|
| **Escrow** | NFT transferido para o contrato durante listagem |
| **Atomicidade** | Transferência de NFT e pagamento na mesma transação |
| **Cancelamento** | Vendedor pode cancelar a qualquer momento |
| **Alteração de preço** | Cancelar e recriar listagem |
| **ReentrancyGuard** | Obrigatório em todas as funções com transferência de valor |
| **Nome vencido** | Listagem automaticamente inválida se nome expirar |
| **Nome em carência** | Não pode ser listado (ou listagem é cancelada automaticamente) |

### 11.4. Taxa do marketplace

> [!NOTE]
> **Decisão pendente.** Valores sugeridos para discussão:

| Modelo | Taxa | Destinação |
|---|---|---|
| **Opção A** | 2.5% sobre cada venda | Treasury do projeto |
| **Opção B** | 5% sobre cada venda | 50% treasury + 50% community pool |
| **Opção C** | Taxa fixa por listagem | Independente do preço de venda |

### 11.5. Proteção contra front-running no marketplace

Diferente do registro de nomes, o marketplace tem front-running diferente:

| Risco | Mitigação |
|---|---|
| Bot observa `buyName` no mempool e compra primeiro | Escrow já possui o NFT; só o listingId válido permite compra |
| Vendedor altera preço após ver compradores | Preço é fixo na listagem; requer cancelar e relistar |
| Sandwiching | O preço é determinístico; não há oráculo de preço |

### 11.6. Histórico de vendas

Eventos Solidity (`event`) registram todas as transações:
- `NameListed(tokenId, seller, price, timestamp)`
- `NameSold(tokenId, seller, buyer, price, timestamp)`
- `ListingCancelled(tokenId, timestamp)`

O frontend pode indexar esses eventos via `eth_getLogs`.

---

## 12. Integração com Carteiras

### 12.1. Carteiras suportadas

| Carteira | Tipo | Suporte | Prioridade |
|---|---|---|---|
| **MetaMask** | EVM | ✅ Nativo (chain ID 29) | 🟢 Alta |
| **Keplr** | Cosmos + EVM | ✅ Via `suggestChain` + `keplr.ethereum` | 🟢 Alta |
| **Rabby** | EVM | ✅ Via chain ID 29 | 🟡 Média |
| **Leap** | Cosmos + EVM | ✅ Via CosmosKit | 🟡 Média |
| **WalletConnect** | Multi | 🟡 Via providers | 🔴 Futuro |

### 12.2. Configuração do Keplr para Genesis L1

```javascript
const genesisL1ChainInfo = {
  chainId: "genesis_29-2",
  chainName: "Genesis L1",
  rpc: "https://26657.genesisl1.org",
  rest: "https://1317.genesisl1.org",
  bip44: { coinType: 60 },
  bech32Config: {
    bech32PrefixAccAddr: "genesis",
    bech32PrefixAccPub: "genesispub",
    bech32PrefixValAddr: "genesisvaloper",
    bech32PrefixValPub: "genesisvaloperpub",
    bech32PrefixConsAddr: "genesisvalcons",
    bech32PrefixConsPub: "genesisvalconspub",
  },
  currencies: [{
    coinDenom: "L1",
    coinMinimalDenom: "el1",
    coinDecimals: 18,
  }],
  feeCurrencies: [{
    coinDenom: "L1",
    coinMinimalDenom: "el1",
    coinDecimals: 18,
    gasPriceStep: {
      low: 25000000000,
      average: 25000000000,
      high: 40000000000,
    },
  }],
  stakeCurrency: {
    coinDenom: "L1",
    coinMinimalDenom: "el1",
    coinDecimals: 18,
  },
  features: ["evm"],
};
```

### 12.3. MetaMask para Genesis L1

Adicionar rede customizada:
- **Network Name:** Genesis L1
- **RPC URL:** `https://rpc.genesisl1.org`
- **Chain ID:** 29
- **Currency Symbol:** L1
- **Block Explorer:** `https://explorer.genesisl1.org`

### 12.4. Estratégia de conexão dual

```mermaid
flowchart TB
    Start["Usuário acessa Helyx Names"] --> Choice{"Qual carteira?"}
    
    Choice -->|MetaMask| MM["Conecta MetaMask<br/>Chain ID 29"]
    Choice -->|Keplr| KP["suggestChain Genesis L1<br/>Conecta via keplr.ethereum"]
    
    MM --> EVM["Obtém endereço 0x..."]
    KP --> EVM
    
    EVM --> Convert["Frontend calcula<br/>genesis1... = bech32(0x...)"]
    
    Convert --> Ready["Pronto para interagir<br/>com contratos Solidity"]
    
    Ready --> Actions["Registrar / Renovar /<br/>Configurar / Listar"]
```

> [!IMPORTANT]
> **Como o Helyx Names usa contratos Solidity na EVM**, toda a interação acontece via JSON-RPC EVM, independente da carteira. Keplr suporta isso via `window.keplr.ethereum` e pode ser usado com ethers.js da mesma forma que MetaMask.

### 12.5. Limitações conhecidas

| Limitação | Impacto | Mitigação |
|---|---|---|
| Carteiras não reconhecem `.genesis` nativamente | Não há resolução de nomes dentro das carteiras | O Helyx Names resolve no frontend, envia o endereço real para a carteira |
| Keplr pode não ter Genesis L1 pré-configurada | Requer `suggestChain` | Implementar sugestão automática no frontend |
| Gas price pode variar | UX imprevisível | Estimar gas antes de enviar transação |

---

## 13. Infraestrutura e Hospedagem

### 13.1. Stack de infraestrutura

```mermaid
flowchart LR
    subgraph "Cloudflare (Free Tier)"
        CF["Cloudflare Pages<br/>(SPA estático)"]
        CW["Cloudflare Workers<br/>(Opcional: cache/proxy)"]
    end
    
    subgraph "Genesis L1"
        RPC1["rpc.genesisl1.org"]
        RPC2["29.rpc.thirdweb.com"]
        RPC3["evm.genesisl1.firsttensor.com"]
    end
    
    CF --> RPC1
    CW --> RPC1
    CW --> RPC2
    CW --> RPC3
```

### 13.2. Cloudflare Pages (Free Tier)

| Recurso | Limite | Suficiente? |
|---|---|---|
| **Bandwidth** | Ilimitado | ✅ |
| **Requisições estáticas** | Ilimitadas | ✅ |
| **Builds/mês** | 500 | ✅ (pode usar builds externos) |
| **Builds simultâneos** | 1 | ✅ |
| **Arquivos por deploy** | 20.000 | ✅ |
| **Tamanho por arquivo** | 25 MiB | ✅ |
| **Domínios customizados** | 100 | ✅ |
| **Preview deployments** | Ilimitados | ✅ |
| **Workers (se necessário)** | 100k req/dia | ✅ |

**Configuração essencial:** Arquivo `_redirects` com `/* /index.html 200` para roteamento SPA.

### 13.3. Estratégia de RPC

| Estratégia | Detalhe |
|---|---|
| **RPC primário** | `https://rpc.genesisl1.org` |
| **Fallback 1** | `https://29.rpc.thirdweb.com` |
| **Fallback 2** | `https://evm.genesisl1.firsttensor.com` |
| **Rate limiting** | Implementar retry com exponential backoff no frontend |
| **Cache** | Cachear resultados de resolução por ~60 segundos no frontend |

### 13.4. Necessidade de serviços intermediários

| Serviço | Necessário? | Justificativa |
|---|---|---|
| **Backend API** | ❌ Não | Consultas diretas ao RPC |
| **Banco de dados** | ❌ Não | On-chain é a fonte da verdade |
| **Indexador** | ❌ Não para MVP | Eventos podem ser consultados via RPC |
| **Cloudflare Worker** | 🟡 Opcional | Útil para cache de RPC ou proxy de rate-limiting |
| **Docker** | ❌ Não | Sem backend para containerizar |
| **Servidor Ubuntu** | ❌ Não | Tudo estático + RPC |

> [!TIP]
> **Para uma versão avançada**, um Cloudflare Worker poderia fazer cache de resoluções populares, reduzindo chamadas ao RPC. Isso pode ser implementado no free tier (100k req/dia) sem custo adicional.

### 13.5. Indexação de eventos (futuro)

Para funcionalidades como:
- Histórico completo de vendas do marketplace
- Lista de todos os nomes registrados
- Busca por nomes

Será necessário indexar eventos on-chain. Opções:

| Opção | Complexidade | Custo |
|---|---|---|
| `eth_getLogs` via RPC | 🟢 Simples | Gratuito (limitado por RPC) |
| Cloudflare Worker com cache | 🟡 Médio | Free tier (100k/dia) |
| The Graph (subgraph) | 🟡 Médio | Pode ter custo |
| Indexador próprio | 🔴 Alto | Requer servidor |

**Recomendação para MVP:** `eth_getLogs` direto via RPC, com cache no frontend. Migrar para Cloudflare Worker se necessário.

---

## 14. Integração com Outros Aplicativos

### 14.1. Biblioteca pública: `helyx-resolver`

Uma biblioteca JavaScript/TypeScript para resolução de nomes:

```
npm install @helyx/resolver
```

**API proposta:**

```typescript
interface HelyxResolver {
  // Resolução direta
  resolve(name: string): Promise<{
    cosmos: string | null;    // genesis1...
    evm: string | null;       // 0x...
    owner: string;            // 0x... do proprietário
    expiry: Date;
    isActive: boolean;
  } | null>;
  
  // Resolução reversa
  reverseLookup(address: string): Promise<string | null>;  // → "lucas.genesis"
  
  // Verificação de disponibilidade
  isAvailable(name: string): Promise<boolean>;
  
  // Utilitários
  normalizeNome(name: string): string;
  evmToGenesis(evmAddress: string): string;
  genesisToEvm(genesisAddress: string): string;
}
```

### 14.2. Integração com o GL1X

O GL1X poderia integrar o Helyx Names para:

| Funcionalidade | Como |
|---|---|
| **Exibir nomes em contas** | Resolução reversa do endereço da conta |
| **Exibir nomes em transações** | Resolução reversa de from/to |
| **Exibir nomes de validadores** | Resolução reversa de `genesisvaloper1...` (via conversão de prefixo) |
| **Link para perfil Helyx** | Link para `helyx.app/name/lucas.genesis` |

**Requisitos para a integração:**
1. Importar `@helyx/resolver` como dependência opcional
2. Fazer resolução reversa quando disponível
3. Exibir endereço completo quando não houver nome registrado
4. Nunca bloquear a UI esperando resolução

**Exemplo de integração:**
```typescript
import { HelyxResolver } from '@helyx/resolver';

const resolver = new HelyxResolver({ 
  rpcUrl: 'https://rpc.genesisl1.org' 
});

// Na página de conta do GL1X:
const name = await resolver.reverseLookup('0xABC...');
if (name) {
  displayName.textContent = name; // "lucas.genesis"
} else {
  displayName.textContent = shortenAddress('0xABC...');
}
```

### 14.3. Documentação para desenvolvedores

Será necessária documentação cobrindo:
- Instalação e configuração do `@helyx/resolver`
- Referência da API
- Exemplos de integração (React, Vue, vanilla JS)
- Endereços dos contratos
- ABIs dos contratos
- Guia de contribuição

---

## 15. Segurança

### 15.1. Análise de riscos

| Risco | Probabilidade | Impacto | Mitigação |
|---|---|---|---|
| **Front-running de registro** | Alta | Alto | Commit-reveal (60s espera) |
| **Reentrância** | Média | Crítico | `ReentrancyGuard` em todas as funções com transferência de valor |
| **Roubo de NFT** | Baixa | Crítico | Padrão ERC-721, `onlyOwner` para configurações |
| **Associação indevida de endereços** | Baixa | Alto | Apenas `msg.sender` e endereço derivável matematicamente |
| **Transferências não autorizadas** | Baixa | Crítico | Padrão ERC-721 (`approve`, `transferFrom`) |
| **Manipulação de timestamps** | Muito baixa | Baixo | Carência de 30 dias absorve qualquer imprecisão |
| **Manipulação de anúncios no marketplace** | Média | Médio | Escrow, validação de propriedade antes de listar |
| **Expiração incorreta** | Baixa | Médio | Lógica simples, testes extensivos |
| **Abuso de permissões admin** | Baixa | Alto | Minimizar admin; considerar multisig ou timelock |
| **Dependência de RPCs** | Média | Médio | Múltiplos RPCs com fallback |
| **Registros automatizados (squatting)** | Alta | Médio | Commit-reveal, pricing por comprimento, rate limiting |
| **Indisponibilidade de serviços** | Média | Baixo | Frontend estático + múltiplos RPCs |
| **Overflow/underflow** | Muito baixa | Crítico | Solidity 0.8.x (checks nativos) |

### 15.2. Mecanismos de proteção

#### Commit-Reveal
- **Custo:** 1 transação extra (~50k gas, poucos centavos em L1)
- **Benefício:** Elimina completamente front-running de registros
- **Implementação:** Padrão ENS, bem testado
- **Recomendação:** ✅ Obrigatório para registros; não necessário para renovações

#### ReentrancyGuard
- **Implementação:** OpenZeppelin `ReentrancyGuard`
- **Aplicar em:** Todas as funções `payable` e que fazem transferências
- **Especialmente:** `buyName()`, `buyAndRenew()`, `cancelListing()`

#### Checks-Effects-Interactions
- Atualizar estado antes de fazer transferências
- Exemplo: marcar listing como inativa ANTES de transferir ETH

#### Rate Limiting / Anti-Squatting
- Pricing progressivo por comprimento (nomes curtos = mais caros)
- Commit-reveal impede automação em massa
- Possibilidade de rate-limit por endereço (máximo de registros por período)

### 15.3. Permissões administrativas

| Função Admin | Risco | Recomendação |
|---|---|---|
| Pausar contratos | Baixo | Implementar `Pausable` para emergências |
| Alterar taxa do marketplace | Médio | Timelock de 48h, limite máximo no contrato |
| Adicionar nomes reservados | Baixo | Permitir apenas adição, não remoção |
| Alterar preço de registro | Médio | Timelock de 48h |
| Upgrade de contratos | Alto | **Não usar proxies upgradeáveis** no MVP; deploy de novos contratos + migração |

> [!CAUTION]
> **Não usar padrões proxy upgradeáveis no MVP.** A complexidade de segurança é alta e desnecessária para o lançamento. Se precisar de upgrades, deployar novos contratos e migrar dados. O Registry + NFT deve ser imutável após o deploy.

### 15.4. Estratégia de auditoria

| Fase | Ação |
|---|---|
| **Desenvolvimento** | Testes unitários e de integração extensivos (Hardhat) |
| **Pré-deploy** | Revisão de código por pares; análise estática (Slither, Mythril) |
| **Testnet** | Deploy em testnet (se disponível) ou fork local |
| **Auditoria formal** | Auditoria por empresa especializada antes do mainnet |
| **Bug bounty** | Programa de recompensa após o lançamento |

### 15.5. Testes de segurança recomendados

1. **Testes unitários:** Cobertura completa de todas as funções
2. **Testes de integração:** Fluxos completos (registro → configuração → venda → compra)
3. **Testes de edge cases:**
   - Registro com nome no limite de caracteres
   - Renovação exatamente no momento da expiração
   - Compra de nome em período de carência
   - Transferência durante listagem ativa
   - Compra com pagamento insuficiente/excessivo
4. **Testes de reentrância:** Contrato malicioso tenta reentrar
5. **Análise estática:** Slither e/ou Mythril
6. **Fuzzing:** Foundry fuzz tests para encontrar edge cases

---

## 16. Estrutura de Diretórios

### 16.1. Proposta de organização

```
helyx-names/
├── contracts/                    # Smart contracts Solidity
│   ├── src/
│   │   ├── HelixRegistry.sol     # ERC-721 + registro de nomes
│   │   ├── HelixResolver.sol     # Resolução de nomes
│   │   ├── HelixMarketplace.sol  # Marketplace
│   │   └── interfaces/
│   │       ├── IHelixRegistry.sol
│   │       └── IHelixResolver.sol
│   ├── test/
│   │   ├── HelixRegistry.test.js
│   │   ├── HelixResolver.test.js
│   │   ├── HelixMarketplace.test.js
│   │   └── integration/
│   │       └── FullFlow.test.js
│   ├── scripts/
│   │   ├── deploy.js
│   │   └── verify.js
│   ├── hardhat.config.js
│   └── package.json
│
├── resolver/                     # Biblioteca pública de resolução
│   ├── src/
│   │   ├── index.ts
│   │   ├── resolver.ts
│   │   ├── converter.ts          # bech32 ↔ hex
│   │   ├── normalize.ts          # normalização de nomes
│   │   └── types.ts
│   ├── test/
│   │   └── resolver.test.ts
│   ├── tsconfig.json
│   └── package.json
│
├── frontend/                     # Frontend React SPA
│   ├── src/
│   │   ├── components/
│   │   │   ├── ConnectWallet.tsx
│   │   │   ├── NameSearch.tsx
│   │   │   ├── RegisterName.tsx
│   │   │   ├── ManageName.tsx
│   │   │   ├── Marketplace.tsx
│   │   │   ├── Profile.tsx
│   │   │   └── common/
│   │   ├── hooks/
│   │   │   ├── useWallet.ts
│   │   │   ├── useRegistry.ts
│   │   │   ├── useResolver.ts
│   │   │   └── useMarketplace.ts
│   │   ├── utils/
│   │   │   ├── contracts.ts
│   │   │   ├── converter.ts
│   │   │   └── constants.ts
│   │   ├── pages/
│   │   │   ├── Home.tsx
│   │   │   ├── Search.tsx
│   │   │   ├── Register.tsx
│   │   │   ├── Manage.tsx
│   │   │   ├── Marketplace.tsx
│   │   │   └── Profile.tsx
│   │   ├── styles/
│   │   ├── App.tsx
│   │   └── main.tsx
│   ├── public/
│   ├── _redirects                # Cloudflare Pages SPA routing
│   ├── vite.config.ts
│   └── package.json
│
├── docs/                         # Documentação
│   ├── architecture.md
│   ├── contracts-api.md
│   ├── integration-guide.md
│   ├── security.md
│   └── deployment.md
│
├── .github/
│   └── workflows/
│       ├── test.yml              # CI: testes automatizados
│       └── deploy.yml            # CD: deploy Cloudflare Pages
│
├── README.md
├── LICENSE
└── .gitignore
```

### 16.2. Monorepo vs. repositórios separados

| Abordagem | Prós | Contras |
|---|---|---|
| **Monorepo** (recomendado para início) | Simplicidade, versões alinhadas, CI único | Acoplamento |
| **Repos separados** | Independência, releases separados | Mais complexo, versioning difícil |

**Recomendação:** Iniciar como monorepo. Se a biblioteca de resolução crescer significativamente, extraí-la para um repositório próprio no futuro.

---

## 17. Roadmap

### Fase 1: Pesquisa e Validação (1-2 semanas)

| Item | Detalhe |
|---|---|
| **Objetivo** | Confirmar viabilidade técnica com testes práticos |
| **Entregáveis** | Relatório de validação com testes executados |
| **Atividades** | Deploy de contrato de teste na Genesis L1; Testar `payable`, `call{value}`, `block.timestamp`; Configurar Keplr/MetaMask com Genesis L1; Investigar MCP do GL1X com client MCP; Testar conversão de endereços |
| **Dependências** | Acesso a um RPC funcional; Tokens L1 para gas |
| **Riscos** | Falta de faucet/tokens para testes; RPC instável |
| **Critério de conclusão** | Todas as funcionalidades essenciais confirmadas como funcionais ou bloqueios documentados |

### Fase 2: Contratos Inteligentes — MVP (2-3 semanas)

| Item | Detalhe |
|---|---|
| **Objetivo** | Implementar HelixRegistry e HelixResolver |
| **Entregáveis** | Contratos Solidity, testes unitários, scripts de deploy |
| **Atividades** | HelixRegistry (ERC-721, registro, renovação, commit-reveal); HelixResolver (resolução direta/reversa); Testes extensivos (Hardhat); Deploy em testnet ou fork local |
| **Dependências** | Fase 1 concluída com sucesso |
| **Riscos** | Incompatibilidades da EVM da Genesis L1 |
| **Critério de conclusão** | 100% de cobertura de testes; deploy funcional |

### Fase 3: Biblioteca de Resolução (1 semana)

| Item | Detalhe |
|---|---|
| **Objetivo** | Criar `@helyx/resolver` |
| **Entregáveis** | Pacote npm publicável, documentação da API |
| **Atividades** | Implementar resolver.ts, converter.ts, normalize.ts; Testes unitários; Documentação |
| **Dependências** | Contratos da Fase 2 deployados |
| **Riscos** | Baixo |
| **Critério de conclusão** | Biblioteca funcional, testada, documentada |

### Fase 4: Frontend — MVP (2-3 semanas)

| Item | Detalhe |
|---|---|
| **Objetivo** | Interface web para registro e consulta |
| **Entregáveis** | SPA React funcional |
| **Atividades** | Integração MetaMask + Keplr; Busca de nomes; Registro (commit-reveal com UX); Configuração de endereços; Visualização de perfil; Responsividade |
| **Dependências** | Fases 2 e 3 concluídas |
| **Riscos** | Complexidade de UX do commit-reveal |
| **Critério de conclusão** | Fluxo completo de registro e consulta funcional |

### Fase 5: Renovação e Gestão (1 semana)

| Item | Detalhe |
|---|---|
| **Objetivo** | Funcionalidades de gestão do nome |
| **Entregáveis** | Renovação, transferência, atualização de endereços |
| **Atividades** | Tela de gestão no frontend; Renovação com extensão de período; Transferência de NFT; Atualização de registros de resolução |
| **Dependências** | Fase 4 concluída |
| **Riscos** | Baixo |
| **Critério de conclusão** | Todas as funções de gestão operacionais |

### Fase 6: Marketplace (2-3 semanas)

| Item | Detalhe |
|---|---|
| **Objetivo** | Contrato e interface do marketplace |
| **Entregáveis** | HelixMarketplace.sol, interface de marketplace |
| **Atividades** | Contrato de marketplace com escrow; Listar, comprar, cancelar; Buy-and-renew; Histórico de vendas; Testes de segurança |
| **Dependências** | Fase 5 concluída |
| **Riscos** | Vulnerabilidades em transferência de valor |
| **Critério de conclusão** | Fluxo completo de compra/venda funcional e seguro |

### Fase 7: Infraestrutura e Deploy (1 semana)

| Item | Detalhe |
|---|---|
| **Objetivo** | Deploy em produção |
| **Entregáveis** | Frontend na Cloudflare Pages, contratos no mainnet |
| **Atividades** | Configurar Cloudflare Pages; CI/CD via GitHub Actions; Deploy de contratos no mainnet Genesis L1; Verificação de contratos no explorer; Domínio customizado |
| **Dependências** | Fases 1-6 concluídas |
| **Riscos** | Custos de deploy; disponibilidade de L1 tokens |
| **Critério de conclusão** | Sistema operacional em produção |

### Fase 8: Integração e Documentação (1-2 semanas)

| Item | Detalhe |
|---|---|
| **Objetivo** | Documentação e integração com GL1X |
| **Entregáveis** | Docs para desenvolvedores, exemplo de integração GL1X |
| **Atividades** | Publicar `@helyx/resolver` no npm; Documentação de integração; Exemplo de integração para GL1X; Guia para desenvolvedores |
| **Dependências** | Fase 7 concluída |
| **Riscos** | Acesso ao código-fonte do GL1X para propor PR |
| **Critério de conclusão** | Documentação publicada, biblioteca no npm |

### Fase 9: Auditoria e Hardening (2-4 semanas)

| Item | Detalhe |
|---|---|
| **Objetivo** | Segurança validada |
| **Entregáveis** | Relatório de auditoria, correções aplicadas |
| **Atividades** | Análise estática (Slither, Mythril); Auditoria por pares; Auditoria formal (se orçamento disponível); Bug bounty; Hardening |
| **Dependências** | Fase 7 concluída |
| **Riscos** | Custo de auditoria formal |
| **Critério de conclusão** | Nenhuma vulnerabilidade crítica/alta em aberto |

### Timeline estimada

```mermaid
flowchart LR
    F1["Fase 1<br/>Validação<br/>1-2 sem"] --> F2["Fase 2<br/>Contratos<br/>2-3 sem"]
    F2 --> F3["Fase 3<br/>Resolver SDK<br/>1 sem"]
    F3 --> F4["Fase 4<br/>Frontend MVP<br/>2-3 sem"]
    F4 --> F5["Fase 5<br/>Gestão<br/>1 sem"]
    F5 --> F6["Fase 6<br/>Marketplace<br/>2-3 sem"]
    F6 --> F7["Fase 7<br/>Deploy<br/>1 sem"]
    F7 --> F8["Fase 8<br/>Docs/Integração<br/>1-2 sem"]
    F7 --> F9["Fase 9<br/>Auditoria<br/>2-4 sem"]
```

**Tempo total estimado: 13-21 semanas (3-5 meses)**
**MVP funcional (Fases 1-4): 6-9 semanas**

---

## 18. Decisões Pendentes

As seguintes decisões precisam ser tomadas antes ou durante a implementação:

| # | Decisão | Opções | Impacto |
|---|---|---|---|
| 1 | **Preço de registro (1 ano)** | Fixo em L1 / Por comprimento / Leilão | Alto — economia do serviço |
| 2 | **Preço de renovação** | Mesmo do registro / Desconto / Fixo | Médio |
| 3 | **Pricing por comprimento** | 3 chars = X L1, 4 chars = Y L1, 5+ = Z L1 | Alto — anti-squatting |
| 4 | **Taxa do marketplace** | 2.5% / 5% / Fixa | Médio — receita |
| 5 | **Destinação das receitas** | Treasury / Community pool / Burn | Alto — sustentabilidade |
| 6 | **Lista de nomes reservados** | Definir lista completa | Baixo |
| 7 | **Framework frontend** | React (Vite) / Next.js / Svelte | Médio |
| 8 | **Domínio do projeto** | helyx.app / helyxnames.xyz / outro | Baixo |
| 9 | **Testnet** | Testnet Genesis L1 / Fork local / Hardhat local | Médio |
| 10 | **Administração** | Multisig / Timelock / Single owner | Alto — governança |
| 11 | **Suporte a subdomínios** | `sub.lucas.genesis` | Baixo — pode ser futuro |
| 12 | **Limite de renovações acumuladas** | Sem limite / Máximo 5 anos | Baixo |
| 13 | **Nomes com caracteres especiais** | Unicode / Emoji / Apenas ASCII | Médio |
| 14 | **Licença do código** | MIT / Apache 2.0 / GPLv3 | Baixo |

---

## 19. Riscos e Limitações

### 19.1. Riscos técnicos

| Risco | Probabilidade | Mitigação |
|---|---|---|
| **EVM da Genesis L1 incompatível com algum opcode** | Baixa | Testar todos os contratos localmente e na rede antes do deploy |
| **Falta de testnet/faucet** | Média | Usar fork local do mainnet para testes; solicitar tokens à equipe Genesis |
| **RPCs públicos instáveis ou com rate-limiting** | Média | Múltiplos RPCs com fallback; considerar nó próprio para funcionalidades críticas |
| **Gas prices altos ou imprevisíveis** | Baixa | Estimar gas antes de cada transação; exibir custo ao usuário |
| **Incompatibilidade do Keplr com Genesis L1** | Baixa | Testar `suggestChain` cuidadosamente; MetaMask como alternativa principal |
| **ERC-721 comportamento inesperado na EVM customizada** | Muito baixa | Usar OpenZeppelin sem modificações; testar extensivamente |

### 19.2. Riscos de produto

| Risco | Probabilidade | Mitigação |
|---|---|---|
| **Baixa adoção** | Média | Lançar com integração no GL1X; foco em utilidade real |
| **Squatting massivo** | Alta | Pricing por comprimento; commit-reveal; possível rate-limit |
| **Nomes ofensivos registrados** | Alta | Lista de nomes reservados; mecanismo de denúncia (futuro) |
| **Concorrência (outro name service na Genesis)** | Baixa | Ser o primeiro; qualidade; integração com ecossistema |

### 19.3. Limitações conhecidas

1. **Sem resolução nativa nas carteiras:** MetaMask e Keplr não reconhecerão `.genesis` como um nome resolvível. Apenas aplicativos que integrem o `@helyx/resolver` poderão resolver nomes.

2. **Sem CosmWasm confirmado:** Se a Genesis L1 não suportar CosmWasm, qualquer funcionalidade Cosmos-nativa precisará ser feita via EVM.

3. **Sem suporte a subdomínios no MVP:** `sub.lucas.genesis` não está no escopo inicial. Pode ser adicionado futuramente com um Resolver mais complexo.

4. **Dependência de RPCs terceiros:** O serviço depende de RPCs públicos da Genesis L1. Se todos ficarem indisponíveis, o frontend não conseguirá resolver nomes (mas os dados permanecem seguros on-chain).

5. **Sem prova de propriedade cross-chain no MVP:** Associar endereços de outras chains (Cosmos Hub, Ethereum, etc.) requer mecanismos de verificação complexos que estão fora do escopo do MVP.

---

## 20. Próximos Passos Recomendados

### Imediatos (esta semana)

1. ✅ **Revisar este documento** e tomar as decisões pendentes mais críticas (pricing, framework frontend)
2. 🔲 **Obter tokens L1** para testes (faucet ou transferência)
3. 🔲 **Testar deploy de contrato simples** na Genesis L1 (validar `payable`, `block.timestamp`, ERC-721)
4. 🔲 **Configurar MCP do GL1X** como client para investigar as 87 ferramentas

### Próxima semana

5. 🔲 **Iniciar Fase 1** do roadmap (validação técnica)
6. 🔲 **Definir pricing model** para registros e renovações
7. 🔲 **Prototipar contrato HelixRegistry** com testes em Hardhat

### Próximo mês

8. 🔲 **Completar Fases 2-3** (contratos + biblioteca de resolução)
9. 🔲 **Iniciar Fase 4** (frontend MVP)
10. 🔲 **Publicar `@helyx/resolver`** no npm

---

> [!IMPORTANT]
> **Este documento é um planejamento técnico. Nenhum código foi implementado, nenhum arquivo foi criado, nenhum contrato foi deployado.** Todas as conclusões são baseadas em pesquisa documentada. Hipóteses estão claramente marcadas e devem ser validadas antes da implementação.

---

*Documento gerado em 2026-11-18 como planejamento técnico para o Helyx Names.*
*Autor: Assistente AI (Antigravity/Claude) em colaboração com o idealizador do projeto.*
