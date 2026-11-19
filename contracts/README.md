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

## Deploy (rede real)
```
export TLD=gl1 PRICE_3=750000000000000000000 PRICE_4=150000000000000000000 PRICE_5=15000000000000000000
forge script script/Deploy.s.sol --rpc-url https://rpc.genesisl1.org --private-key $PRIVATE_KEY --broadcast
```
Teste antes na testnet (tgenesis_290-1). Se der erro de gas/tipo de transação, tente `--legacy`.

## Regras
- Nomes: a-z, 0-9 e hífen; 3 a 63 caracteres; sem hífen no início ou fim (só ASCII, evita nomes parecidos).
- Preço por ano (L1): 3 letras = 750, 4 letras = 150, 5+ letras = 15 (ajustável pelo dono com setPrices).
- Compra de 1 a 10 anos; renovação por qualquer pessoa; expiração total máxima de 10 anos à frente.
- Após expirar: 30 dias de carência (só renovação), depois o nome fica livre.
- Resolução: nome -> endereço; volta para o novo dono a cada transferência.
- Nomes expirados não podem ser transferidos; o dono do contrato não pode renunciar à posse (use transferOwnership, em duas etapas).

## Testes
```
forge test -vv                                         # unitários (21), fuzz e invariantes
forge test --match-path test/GL1Names.fuzz.t.sol -vv   # só fuzz
forge test --match-path test/GL1Names.invariant.t.sol  # só invariantes
```
