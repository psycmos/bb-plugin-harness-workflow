# Opções de desenho · separador «Equipa & Templates» (ficha e cascata)

Capturas da pré-visualização (dados gravados, sem BB) para comparar a linha de base com as quatro opções A a D. Todas usam o cenário `reserva-80`, o separador `team`, o viewport `grande` (1920 × 1080) e os dois temas. Os PNG não têm anotações; cada um é só a zona pedida (`ficha` ou `cascata`).

O dono escolhe uma opção; a escolha fica registada na Task, não aqui.

## Como regerar

Num worktree que não seja o do plugin instalado:

```sh
node scripts/preview.mjs --css
npm run preview:gravar
node scripts/preview-capturar.mjs --cenario reserva-80 --separador team --viewport grande [--variante <a|b|c|d>] --zona <ficha|cascata> --tema <dark|light> --out docs/preview-opcoes
```

Sem `--variante` gera a linha de base (`base-<zona>-<tema>.png`); com `--variante <x>` gera `<x>-<zona>-<tema>.png`.

## Linha de base

O separador actual, sem alterações: tabela de papéis com modelo, omissão do template e acções; cascata em três listas (Executores, Reserva, Revisores) com ordem, esforço e activação por modelo.

| Ficheiro | Tamanho | sha256 |
| --- | --- | --- |
| `docs/preview-opcoes/base-ficha-dark.png` | 1886 × 470 | `93db043f64fa79a2dd6133c8905a2d18da5884336b0c8eae82bb081b1a989e96` |
| `docs/preview-opcoes/base-ficha-light.png` | 1886 × 470 | `e87df2dc554433f82acb78530f04da6833127efa90d528f9d8eba9408b855c60` |
| `docs/preview-opcoes/base-cascata-dark.png` | 1854 × 668 | `4f9b9d395745a8566826e980b595c9bfd6d6130ce467f343f16be2314130b003` |
| `docs/preview-opcoes/base-cascata-light.png` | 1854 × 668 | `4d29bf66bc5a4d2ec1d15a68b346987c81ad422f72996cf806fe9aa3afa1083c` |

Regerar: `node scripts/preview-capturar.mjs --cenario reserva-80 --separador team --viewport grande --zona <ficha|cascata> --tema <dark|light> --out docs/preview-opcoes`

## Opção A · lista e ficha, quota em barras

Lista de cargos à esquerda e ficha do cargo à direita, com os sete estados sempre em palavras.
Na cascata, a quota de cada modelo aparece em barras, com a marca da reserva por fornecedor e o ensaio «quem revê?».

| Ficheiro | Tamanho | sha256 |
| --- | --- | --- |
| `docs/preview-opcoes/a-ficha-dark.png` | 1838 × 272 | `20c6539e963169a0f02b67cd1f81f6637f9605db5d583a723d4cefd6a159a4ba` |
| `docs/preview-opcoes/a-ficha-light.png` | 1838 × 272 | `9417dee4641ae7c08cf7f20a396f3e482d80161ab0cccabf10241e309aeb3092` |
| `docs/preview-opcoes/a-cascata-dark.png` | 1838 × 318 | `21bf57d61fbf6d026f473c930739c2b937bf92e347872853a2cc8428ae133f2a` |
| `docs/preview-opcoes/a-cascata-light.png` | 1838 × 318 | `05c84e315e7d09af12c8214c9bb1a2a42524bb9cd64e657bcb98f46b40c6ba56` |

Regerar: `node scripts/preview-capturar.mjs --cenario reserva-80 --separador team --viewport grande --variante a --zona <ficha|cascata> --tema <dark|light> --out docs/preview-opcoes`

## Opção B · cartões por cargo, quota em anel

Cartões por cargo numa grelha, cada um com o modelo e a quota num anel ao lado.
Na cascata, cada modelo tem o seu anel de uso, com cor de aviso a partir da reserva.

| Ficheiro | Tamanho | sha256 |
| --- | --- | --- |
| `docs/preview-opcoes/b-ficha-dark.png` | 1888 × 778 | `cdc4d7e22154dbc941f095f9c31b2dba2170a6084abd7711dc989129d8faac40` |
| `docs/preview-opcoes/b-ficha-light.png` | 1888 × 778 | `31d01b84eb9915650be9704dea380ae455ce61e7c17b73c7b8f81cdf51f15a5e` |
| `docs/preview-opcoes/b-cascata-dark.png` | 1888 × 478 | `11db2dd46a99f18e9a44f6e60a08c422f0a9b5f5b966b7fc81658ba5488db1aa` |
| `docs/preview-opcoes/b-cascata-light.png` | 1888 × 478 | `b8b19242e7833974f41fb50909781d62c97b05db89913c70e9bf64d59c431695` |

Regerar: `node scripts/preview-capturar.mjs --cenario reserva-80 --separador team --viewport grande --variante b --zona <ficha|cascata> --tema <dark|light> --out docs/preview-opcoes`

## Opção C · tabela densa, quota em texto

Tabela densa por cargo com linha expansível para o detalhe.
Na cascata, a quota aparece em texto, com a marca «reserva activa / abaixo da reserva / sem leitura» e a data de reposição.

| Ficheiro | Tamanho | sha256 |
| --- | --- | --- |
| `docs/preview-opcoes/c-ficha-dark.png` | 1854 × 510 | `0876dc154a853cd71682ab76ca1a43edf0ced11c176382f424a2135fb1221c65` |
| `docs/preview-opcoes/c-ficha-light.png` | 1854 × 510 | `7afbf5c5dab45efe06e74e423d1a72454944f35d9d09d4d351a164cbdb48a9ce` |
| `docs/preview-opcoes/c-cascata-dark.png` | 1854 × 362 | `2ba536881422211a97cf0cd19a316b3c49292e0f0ecd4ed8b5552f622d133bb1` |
| `docs/preview-opcoes/c-cascata-light.png` | 1854 × 362 | `fd907e54c6d4bb60ec2b7df2553f3f94230d3e2ff15c01541507aa253a376d74` |

Regerar: `node scripts/preview-capturar.mjs --cenario reserva-80 --separador team --viewport grande --variante c --zona <ficha|cascata> --tema <dark|light> --out docs/preview-opcoes`

## Opção D · gaveta lateral, cascata em colunas

Ficha numa gaveta lateral sobre a lista de cargos.
Na cascata, uma coluna por lista, com o degrau em uso no topo e aviso quando há menos de três laboratórios.

| Ficheiro | Tamanho | sha256 |
| --- | --- | --- |
| `docs/preview-opcoes/d-ficha-dark.png` | 1888 × 353 | `c9f2f179091c9c174265a091fb4b81f70866c67f3a679579d383662c515c59e7` |
| `docs/preview-opcoes/d-ficha-light.png` | 1888 × 353 | `01e1c8599bcb4374bc48768a71d6cbc140eb8d5fbe986d9c69c6faf15ad0fd7f` |
| `docs/preview-opcoes/d-cascata-dark.png` | 1888 × 487 | `0690863660930de9ef659bce5f7b6605e988c1e48a69fd33b79acb539c8eb5e7` |
| `docs/preview-opcoes/d-cascata-light.png` | 1888 × 487 | `8e4db00f8061995b35527e7abd017a2bf2b0c245b4570df690b52706ce8c59ce` |

Regerar: `node scripts/preview-capturar.mjs --cenario reserva-80 --separador team --viewport grande --variante d --zona <ficha|cascata> --tema <dark|light> --out docs/preview-opcoes`

## Cabeçalho e separadores iguais à linha de base

Para cada opção e tema, a página inteira foi capturada com `--zona pagina --comparar <página da linha de base>` (a página da linha de base foi capturada antes com `--zona pagina --tema <t> --out preview/capturas/d1-cmp/base`, pasta ignorada pelo Git). O limite é `capturas.limiteDiferencaPixeis` = `0.02`.

| Opção | `diferenca` escuro | `diferenca` claro |
| --- | --- | --- |
| A | 0 | 0 |
| B | 0 | 0 |
| C | 0 | 0 |
| D | 0 | 0 |

Comando de cada medição: `node scripts/preview-capturar.mjs --cenario reserva-80 --separador team --viewport grande --variante <x> --zona pagina --tema <t> --out preview/capturas/d1-cmp/<x> --comparar preview/capturas/d1-cmp/base/base-pagina-<t>.png`

Os valores foram medidos de novo sobre os PNG actuais, porque as capturas das opções A a D foram regeneradas com a folha de base do host depois das unidades originais.
