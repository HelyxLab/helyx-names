# GL1Names

Nameservice (ERC-721) para a GenesisL1 (EVM, chain id 29). Foundry + OpenZeppelin v5.

## Preparar
```
forge init --no-commit --force .          # só se a pasta não tiver forge-std ainda
forge install foundry-rs/forge-std --no-commit
forge install OpenZeppelin/openzeppelin-contracts@v5.0.2 --no-commit
forge build
forge test -vv
```

## Preparação segura do deploy

Execute os comandos a partir de `contracts/`, com as dependências fixadas em
`foundry.lock`. Use um keystore já criptografado ou uma carteira de hardware.
Mantenha a senha no prompt interativo e confirme o endereço público do assinante.
A chave privada deve permanecer no keystore ou no dispositivo.

Defina explicitamente a configuração revisada. Os preços iniciais propostos por
ano são 750 L1 para 3 caracteres, 150 L1 para 4 e 15 L1 para 5 ou mais.
Cada L1 corresponde a 10^18 wei da moeda nativa. O sufixo externo é `.gl1`;
o construtor recebe `gl1`, pois o contrato adiciona o ponto nos metadados.

```bash
export TLD=.gl1
export PRICE_3=750000000000000000000
export PRICE_4=150000000000000000000
export PRICE_5=15000000000000000000
export DEPLOYER='<endereço público do assinante aprovado>'
export RPC_URL='<RPC Genesis L1 aprovado, chain ID 29>'
export KEYSTORE_ACCOUNT='<nome do keystore criptografado existente>'
```

Substitua os campos entre `<...>` antes de executar. O script exige todas essas
configurações de contrato, rejeita chain ID diferente de 29, outro sufixo,
preços zero, preços que excedam a multiplicação por 10 e divergência entre
`DEPLOYER` e `--sender`. Variáveis ausentes ou malformadas causam erro do Foundry.
O script aceita valores positivos diferentes dos propostos, portanto confira
os três preços antes de autorizar o deploy.

### Simulação e assinatura

Revise o código e execute `forge build` e `forge test` localmente. Após aprovar
o RPC, simule com o assinante escolhido. Estes comandos apenas simulam.

Keystore criptografado, com senha solicitada interativamente

```bash
forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --sender "$DEPLOYER" --account "$KEYSTORE_ACCOUNT"
```

Ledger, com a conta e o caminho de derivação previamente conferidos

```bash
forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --sender "$DEPLOYER" --ledger
```

Confira o chain ID, sufixo, preços, administrador inicial e transação de criação
na saída da simulação. Confirme a identidade da rede por uma fonte independente
do RPC. A proteção fixa em 29 também rejeita testnets com outro chain ID.
Valide compatibilidade EVM Paris, estimativa de gas e tipo de transação em um
ambiente de ensaio antes da autorização de mainnet.

A transmissão é uma etapa posterior e exige aprovação explícita dos parâmetros
e do assinante. Somente nessa etapa, o operador adiciona `--broadcast` ao comando
de simulação aprovado e confirma a assinatura. Se houver falha ou timeout,
consulte o recibo e o nonce antes de repetir para evitar uma segunda criação.

### Administrador e transferência em duas etapas

O endereço `DEPLOYER` será o administrador inicial, pois o construtor usa o
remetente da criação como `owner()`. Ele pode alterar preços e retirar toda a
receita. Registre o endereço do contrato e o recibo, confira o bytecode com o
build aprovado e consulte `owner()`, `tld()`, os cinco preços e
`shortNamesReleaseAt()` antes de liberar o serviço. O horário de abertura deve
começar em zero.

Se o administrador definitivo for outro endereço, o administrador inicial chama
`transferOwnership(endereçoDefinitivo)`. Confira `pendingOwner()`, então o
administrador definitivo chama `acceptOwnership()`. Confira `owner()` e
`pendingOwner()` após a confirmação. A primeira chamada mantém os privilégios
com o administrador inicial até a aceitação.

Aprove o endereço definitivo e verifique previamente que ele consegue executar
a aceitação e receber L1 nativo enviado por `withdraw()`. A renúncia está
desativada. O contrato valida os preços no construtor e nos métodos de ajuste.

### Abertura futura dos nomes curtos

Nomes de 1 e 2 caracteres são reservados no deploy. Seus preços anuais iniciais
são 100.000 L1 (`100000000000000000000000` wei) e 20.000 L1
(`20000000000000000000000` wei), respectivamente. O administrador pode
ajustá-los por `setShortPrices(p1, p2)`, que emite `ShortPricesChanged` e mantém
os preços existentes de 3, 4 e 5+ caracteres. Os ajustes de preço não abrem o registro.

`scheduleShortNamesRelease(openingTime)` exige o administrador e um timestamp
Unix futuro. Publica `ShortNamesReleaseScheduled` e define um único horário
irreversível. A partir desse horário, o registro exige um compromisso criado
no horário de abertura ou depois dele, com a espera mínima de 60 segundos e
o prazo de validade de 24 horas. O preço vigente no momento da execução vale
tanto para novos registros quanto para renovações.

## Regras
- Sintaxe: a-z, 0-9 e hífen; 1 a 63 caracteres; sem hífen no início ou fim. No lançamento, somente nomes de 3 a 63 caracteres podem ser registrados. `rentPrice` informa o preço mesmo para nomes reservados. Consulte `available` para verificar disponibilidade.
- Preço por ano (L1): 3 letras = 750, 4 letras = 150, 5+ letras = 15 (ajustável pelo dono com setPrices).
- Compra e cotação de 1 a 10 anos; renovação por qualquer pessoa; expiração total máxima de 10 anos à frente.
- Após expirar: 30 dias de carência (só renovação), depois o nome fica livre.
- Resolução: nome -> endereço. Somente o titular atual de um nome ativo pode alterar a resolução. A transferência redefine o endereço para o novo titular. Aprovações ERC-721 autorizam transferências.
- Nomes expirados não podem ser transferidos; o dono do contrato não pode renunciar à posse (use transferOwnership, em duas etapas).

O registro usa `_mint()` e entrega o NFT ao remetente sem chamar
`onERC721Received`. Antes de registrar por uma carteira de contrato, confirme que
ela pode gerenciar e transferir o NFT. Já `safeTransferFrom` exige que um
destinatário de contrato aceite o NFT pelo callback ERC-721. Registros e
renovações pagos a mais revertem se a carteira pagadora rejeitar o reembolso.

## Testes
```
forge test -vv                                         # unitários, fuzz e invariantes
forge test --match-path test/GL1Names.fuzz.t.sol -vv   # só fuzz
forge test --match-path test/GL1Names.invariant.t.sol  # só invariantes
```
