# Como funciona o Harness Workflow

[English](HOW-IT-WORKS.md)

No fluxo Elefante–Peixe, os papéis Elefante coordenam, revêem e integram. Cada Peixe implementa uma tarefa delimitada na sua própria worktree. Este guia descreve a versão integrada.

```mermaid
flowchart TD
  A[Alinhamento inicial] --> B[Triagem sombra]
  B --> C[Antes de construir]
  C --> D[Plano e contrato de onda]
  D --> E[Despacho por onda]
  E --> F[TDD]
  F --> G[Revisão independente entre laboratórios]
  G --> H[Verificação]
  H --> I[Retrospectiva]
```

## Contrato e despacho de ondas

O FirstMate converte os critérios de aceitação acordados num `planContract` de versão 1, em YAML ou num bloco YAML dentro de Markdown. Numera as ondas a partir de 1 e usa identificadores de tarefa únicos. As dependências apontam para ondas anteriores. Cada tarefa é dona de ficheiros ou directórios relativos ao repositório, sem sobreposição na mesma onda. Respeita `maxParallelSlots` e usa um `verifyCmd` que teste a alteração.

```yaml
planContract:
  version: 1
  taskKey: EX-1
  profile: balanced
  maxParallelSlots: 1
  waves:
    - number: 1
      tasks:
        - id: update-parser
          title: Update parser
          tier: T1
          domain: parser
          dependsOn: []
          ownedPaths: [src/parser.ts, tests/parser.test.ts]
          verifyCmd: npm test -- tests/parser.test.ts
```

Executa `bb harness plan validate` antes de `bb harness plan assign`. Confirma a capacidade disponível e despacha cada tarefa numa worktree isolada. Confere o diff entregue com `ownedPaths` e repete as verificações sobre o resultado integrado.

## Selecção de modelos e revisão independente

O motor parte do catálogo incorporado e acrescenta os modelos descobertos pelo BB. Ordena os candidatos pela qualidade ponderada, descontando o custo de quota ponderado e uma penalização por utilização. Os perfis `economy`, `balanced` e `quality` definem os pesos. A utilização é o maior valor comunicado para o modelo, fornecedor ou laboratório. A partir de 60% aplica uma penalização, a partir de 80% reserva o candidato para T3 e a partir de 95% exclui-o. Uma escolha no modelo de equipa continua sujeita à elegibilidade do nível.

| Nível | Âmbito | Revisores exigidos |
| --- | --- | --- |
| T1 | Alteração delimitada e de baixo risco | Um revisor elegível de outro laboratório |
| T2 | Alteração estruturada entre componentes | Um revisor elegível de outro laboratório |
| T3 | Alteração sensível ou potencialmente irreversível | Dois revisores elegíveis de laboratórios distintos entre si |

A revisão do lote segue o nível mais alto da onda e exclui todos os laboratórios dos autores. Um laboratório desconhecido impede comprovar a independência. Se faltarem revisores, resolve o aviso antes de aceitar o lote.

## Decisor Sombra

O decisor analisa sinais em EN/PT e propõe `direct`, `short_sequence`, `wave_lot`, `read_only` ou `suspended`. Apresenta o nível de risco, confiança e perguntas materiais. A execução cabe a quem recebe a recomendação.

| Veto | Exemplo de gatilho | Decisão a esclarecer |
| --- | --- | --- |
| `configuration` | Alteração de parâmetros de plugins, equipas ou guarda | Âmbito autorizado e reversão |
| `reservedEffect` | Publicação em produção, pagamentos, migrações ou alterações destrutivas de dados | Autorização, destino e recuperação |
| `securitySensitive` | Manuseamento de credenciais ou alteração da autenticação | Alteração aprovada e responsável pela validação |
| Palavra-chave personalizada | Correspondência a um termo configurado | Autorização aplicável |

Pedidos de leitura dispensam vetos incorporados quando não expõem credenciais. Termos personalizados podem suspender um pedido de leitura.

## Monitor de contexto

Os limiares predefinidos são 150 000 tokens ou 50% para um aviso e 300 000 tokens ou 75% para um alerta crítico. Basta atingir um dos limiares de cada nível. A política progressiva bloqueia novas ondas no nível crítico. A estrita bloqueia novas ondas em ambos os níveis. A consultiva avisa nos dois níveis. A revisão, o retrabalho e a limpeza podem prosseguir com aviso.

Use `bb harness watchdog status`, `bb harness watchdog config` e `bb harness watchdog check`. A verificação usa o último registo da thread que chamou o comando, quando disponível. Use `--thread` para escolher outra thread ou `--used-tokens` e `--window` para indicar as métricas. Um bloqueio devolve o código de saída 2. O monitor recebe observações nos hosts com subscrições de eventos do SDK. As integrações também podem enviar observações por `watchdog_report_context`.

## Despacho unificado e auditor de conformidade

`bb harness dispatch dispatch.json` prepara um manifesto JSON. Verifica o contexto, a aprovação de pedidos suspensos pela triagem e os caminhos exclusivos das unidades de código. Considera os modelos descobertos no runtime, a utilização da pool e as substituições de papéis elegíveis. Use `--exclude-provider a,b`, que pode repetir, para acrescentar exclusões no manifesto e em `bb harness plan assign`. Confirme as atribuições e os avisos da revisão antes de executar. Um bloqueio devolve o código de saída 2.

Com `--execute`, as unidades de código usam por omissão worktrees separadas. As unidades de leitura ou de artefactos usam espaços pessoais. Cada unidade pode indicar um espaço existente. O plugin escreve o prompt num ficheiro temporário e regista cada ID confirmado pelo BB. Uma falha parcial devolve os IDs confirmados e os erros por unidade. Repetir o mesmo despacho enquanto o recibo estiver disponível retoma as unidades sem ID confirmado. Um timeout ou uma resposta inválida pode deixar uma thread sem ID confirmado. Consulte a lista de threads do BB antes de repetir a unidade.

`bb harness compliance status` mostra recibos, excepções de contexto, threads filhas sinalizadas ao auditor e revisões cegas pendentes. Registe um veredicto com `bb harness compliance review`. Só um `PASS` de outro laboratório conclui a revisão. `REWORK` e `CHURN` mantêm-na pendente, mas arquivam a thread do revisor (`--reviewer-thread`) e a thread de build substituída, salvo `--keep-superseded` ou `--no-archive`. Cada excepção de contexto aplicada pelo despacho gera um achado e um item na caixa de atenção. O armazenamento local conserva até 100 recibos e 200 achados dentro do limite por valor do KV.

## Guarda de Comandos

O teste a seco avalia o texto do comando sem o executar. Em `advisory`, as ocorrências geram avisos. Após activação explícita, `enforce` bloqueia ocorrências graves ou críticas nas vias abrangidas e avisa nas médias. Os seis conjuntos de regras estão activos por omissão.

| Conjunto | Exemplos de efeitos sinalizados |
| --- | --- |
| `destructive-fs` | Eliminação recursiva a partir da raiz e formatação de dispositivos |
| `git-safety` | Push forçado para ramos protegidos, staging indiscriminado e reposições destrutivas |
| `secrets-exfiltration` | Leitura de credenciais ou envio de segredos para um destino remoto |
| `database-irreversible` | Alterações destrutivas ou sem limite a dados |
| `plugin-runtime-safety` | Encaminhar conteúdo remoto para a shell ou dar permissões de escrita globais recursivamente |
| `harness-discipline` | Criação directa de threads fora do fluxo de trabalho |

O registo de avisos e bloqueios conserva uma pré-visualização limitada. A sanitização mascara credenciais reconhecidas em cabeçalhos, atribuições, argumentos, URLs e formatos conhecidos de tokens, antes de truncar o texto.

## Detecção de integrações opcionais

O adaptador lista os plugins BB instalados e mostra o estado de `crew`, `firstmate-crew` e `account-pool-balanced`. Um plugin de pool em execução pode fornecer um resumo de capacidade em leitura. Se a consulta falhar, aplica-se a capacidade autónoma. A descoberta de modelos é independente e usa o runtime quando disponível. O motor incorporado fornece planos, guarda e skills sem exigir forks.

## Caixa de Atenção & Decisões

`bb harness attention list|add|resolve|clear` mantém achados e decisões visíveis em **Harness Workflow → Overview**. Um *achado* regista um erro, risco ou dívida com gravidade, evidência (`file:line`) e impacto. Uma *decisão* regista uma pergunta com duas ou três opções, a recomendada em primeiro lugar, e a unidade que espera por ela. A chave `--dedupe` evita duplicados. Os itens que precisam de ti numa `crew` instalada (`needsYou`) aparecem através de um espelho só de leitura. O Harness Workflow nunca escreve na `crew`.

```sh
bb harness attention add --kind finding --severity high --task <KEY> --title "<problema>" --scope "<área>" --evidence "<file:line>" --detail "<impacto e correcção mínima>" --dedupe "<chave-estável>"
bb harness attention add --kind decision --severity high --task <KEY> --title "<pergunta>" --scope "<área>" --blocks "Só <unidade> espera; o trabalho independente continua" --option "a*:Recomendada" --option "b:Alternativa" --detail "<prós e contras>" --dedupe "<chave-estável>"
bb harness attention resolve <id> --option a
```

## A skill `side-findings`

A 15.ª skill aplica uma matriz de quatro níveis, a partir da distância, necessidade, foco e risco.

| Nível | Situação | Acção |
| --- | --- | --- |
| 1 | Dentro de `ownedPaths` ou bloqueio directo | Corrigir já, com teste mínimo, e reportar |
| 2 | Fora do âmbito, `sev 1–3` | Só nota: uma linha, sem editar |
| 3 | Fora do âmbito, erro real, segurança ou dívida, `sev 4–10` | Verificar duplicados, criar BB Task com evidência, levantar atenção se `sev 7+`, voltar à tarefa |
| 4 | Decisão estrutural ou de produto para o dono | Registar opções numa BB Task, levantar uma decisão, reter só a unidade dependente |

Uma decisão nunca pára unidades ou ondas independentes. Só espera o ramo que depende dela.

## Delegação sempre visível

Inicia o trabalho paralelo ou em segundo plano com `bb thread spawn --parent-self` (ou `bb crew`). Cada tarefa passa a ser uma thread filha visível, acompanhável e auditável na barra lateral do BB. Activa `Disable provider subagents` nos providers Claude Code e Codex para que toda a delegação passe por threads BB visíveis.

## Resumo de desenho

O Harness Workflow é um plugin autónomo, sem forks, bilingue (EN + PT) e de engenharia multi-agente para o BB.

O fluxo Elefante–Peixe de nove fases executa tarefas independentes em paralelo, com posse exclusiva de caminhos e revisão por um laboratório independente dos autores. A triagem sombra propõe uma rota antes do despacho, e a guarda de comandos começa em modo consultivo. Cada onda traz comandos de verificação para que o integrador confira o código resultante contra os mesmos critérios de aceitação.

## Funcionalidades e integrações

### Autónomo por omissão, reforçado automaticamente

| Integração opcional | Quando está disponível | Comportamento autónomo |
| --- | --- | --- |
| `crew` | Mostra a integração crew instalada e o seu estado. | Planear e coordenar o trabalho com o guia de papéis e os modelos incluídos. |
| `firstmate-crew` | Mostra se a integração FirstMate está disponível. | Escolher o FirstMate manualmente e usar a skill de entrada. |
| `account-pool-balanced` | Fornece um instantâneo só de leitura do uso da pool para atribuição consciente da capacidade. | Usar a capacidade de runtime configurada e a pontuação do catálogo. |
| `graph-studio` | Mostra quantos grafos personalizados estão disponíveis. | Reportado como opcional; nada mais muda. |
| Providers ACP dinâmicos | Acrescentam ao catálogo os modelos descobertos pelo runtime do BB. | Usar o catálogo incluído e verificar a disponibilidade antes do despacho. |

As APIs de plugin do BB fornecem os pontos de integração opcionais. O motor, as regras e as skills vêm com o plugin. Não são necessários forks.

### Lista de funcionalidades

- Barra lateral com quatro separadores — Overview (com a caixa de Atenção & Decisões), Equipa & Modelos, Decisor Sombra e Capacidade & Guarda.
- CLI `bb harness` para planeamento, triagem, modelos, verificações da guarda e diagnóstico.
- Motor portátil para validar contratos de ondas e atribuir autores e revisores independentes.
- Os modelos de equipa resolvem-se para modelos de código ao vivo por laboratório, classe, família, provider nativo e recência de lançamento. Quando não se conhecem modelos de código ao vivo, os modelos incluídos mantêm-se. Pontuações de atribuição iguais favorecem providers nativos e depois lançamentos mais recentes.
- Seis packs de regras da guarda de comandos, em modo consultivo por omissão e com activação explícita do modo de aplicação.
- **Monitor de contexto** com uso ao vivo das threads, limiares configuráveis, resumos de passagem e uma vista ao vivo em Capacidade & Guarda.
- **Despacho unificado** previsualiza as atribuições de workers e cria threads BB visíveis com `--execute`.
- **Auditor de conformidade** regista despachos e excepções e acompanha as revisões independentes pendentes.
- **Caixa de Atenção & Decisões** (`bb harness attention`) para achados e decisões que precisam de uma pessoa, com um espelho só de leitura dos itens `crew` que precisam de ti.
- [15 skills MIT curadas](../skills/) que cobrem o fluxo de engenharia, da entrada à retrospectiva, incluindo `side-findings`.

## Despacho e revisão

Guarda um manifesto como `dispatch.json`. As unidades de código precisam de `ownedPaths` exclusivos e de um comando de verificação.

```json
{
  "taskKey": "EX-42",
  "request": "Implement report formatting",
  "units": [
    {
      "id": "format",
      "title": "Format the report",
      "ownedPaths": ["src/format.ts"],
      "verifyCmd": "npm test -- tests/format.test.ts",
      "prompt": "Implement report formatting and run the focused tests."
    }
  ]
}
```

```sh
bb harness dispatch dispatch.json --json
bb harness dispatch dispatch.json --execute --coordinator
bb harness watchdog status
bb harness compliance status
bb harness compliance review "$receipt_id" --unit format --verdict PASS --lab "$reviewer_lab"
bb harness compliance archive "$receipt_id"
```

O primeiro comando prepara e guarda um recibo. Revê as atribuições, os prompts e os avisos antes de executar. O Watchdog lê o uso ao vivo da thread actual ou indicada em `--thread` quando uma das métricas de contexto é omitida. As métricas explícitas têm prioridade, e os instantâneos observados ficam guardados para `watchdog status`.

Com `--coordinator`, a execução cria uma árvore Orquestrador → Coordenador → Unidades. O recibo regista o Coordenador antes de lançar qualquer unidade, para que uma repetição parcial o reutilize. Usa `--coordinator-thread <id>` para ligar unidades adicionais a um Coordenador existente. As previsualizações nunca criam threads.

Passa `--reviewer-thread <id>` para registar a thread do revisor cego. Uma revisão `PASS` arquiva a sua unidade e a thread desse revisor. Quando a última revisão obrigatória passa, o plugin também arquiva o Coordenador e as restantes unidades não revisoras do recibo. Um veredicto `REWORK` ou `CHURN` arquiva a thread do revisor e a thread de construção dessa ronda, porque a ronda seguinte de retrabalho corre numa thread nova. Acrescenta `--keep-superseded` para manter a thread de construção, ou `--no-archive` para registar o veredicto sem arquivar. Para recibos sem revisões cegas pendentes, `compliance close <receiptId>` arquiva as threads numa única etapa serializada e recusa enquanto houver revisões pendentes, mesmo que um `REWORK` esteja em fila em paralelo. As threads de revisores cujo arquivo falhou numa ronda anterior ficam na unidade e são repetidas pelas revisões, `archive` e `close` seguintes. Usa `compliance archive <receiptId>` para arquivar explicitamente todas as threads do recibo, mesmo sem PASS. As falhas de arquivo são reportadas sem desfazer o veredicto.

As atribuições de ondas paralelas distribuem workers com pontuação comparável por providers e laboratórios elegíveis, reservando revisores de lote independentes. Uma substituição de worker elegível fixa o worker. Três recibos seguidos não executados para a mesma tarefa, depois da sua última execução, levantam uma suspeita de bypass em seco na Conformidade e na Atenção. Acrescenta `--exclude-provider a,b` ao despacho ou à atribuição de planeamento para omitir uma lista de providers separada por vírgulas. A flag pode repetir-se. Um despacho suspenso exige `--approved-by-owner` depois da aprovação do dono. Um `--override-context-limit` justificado fica registado na auditoria quando sobrepõe um bloqueio de contexto.

Para `operationKind: "rework"`, o despacho verifica os recibos retidos da mesma tarefa e faz correspondência pelo ID da unidade ou por `ownedPaths` sobrepostos. A quarta ronda fica bloqueada por omissão com código de saída 2 e uma decisão na caixa de Atenção. Define o limite em Capacidade & Guarda ou com `bb harness watchdog config --max-rework-rounds N` (1–10). Para uma excepção, pede ao dono que resolva a decisão de retrabalho com a opção `c` e depois repete com `--override-rework-limit "<reason>" --approval-id <id> --execute`. Sem ID, o despacho procura a decisão correspondente. A execução consome a aprovação e regista o seu ID no recibo. A porta verifica a decisão de Atenção guardada. O acesso para resolver itens de Atenção é governado pelo BB.

## Comboio de Saída (Agrupador de Saída / Merge Queue)

O Comboio de Saída agrupa lotes verificados numa só entrega, em vez de integrar cada lote isoladamente. É opcional e autónomo: sem configuração fica em `off`.

**Directo ou Comboio?** Escolhe **Directo** para um lote isolado, uma correcção urgente ou um repositório sem custo de verificação que valha a pena partilhar. Escolhe o **Comboio** quando vários lotes verificados chegam próximos e uma só verificação de integração os cobre a todos.

**Presets (4):** `off`, `direct`, `streaming-train` e `propose-manual`. Um preset só altera o modo, a pausa e a estratégia de integração; todos os campos continuam editáveis.

**Modos (3):** `off` (nunca enfileira), `propose` (enfileira e propõe, um humano confirma) e `auto` (enfileira e entrega). A precedência é fail-closed: a definição da UI ganha, e um ficheiro `.bb/release-train.json` do repositório só pode manter o mesmo modo ou baixá-lo (`off` < `propose` < `auto`), nunca subi-lo.

**Executores de entrega (5, plugáveis):** `deterministic-git` (omissão, funciona sozinho), `ephemeral-integrator-thread`, `crew-member`, `graph-studio-flow` e `external-command`. As integrações `crew` e `graph-studio` são auto-descobertas quando instaladas; caso contrário aplica-se a omissão. Comandos externos correm sem shell e rejeitam metacaracteres de shell, flags de avaliação inline e pushes forçados.

**Streaming `train/<id>`:** os lotes entram num ramo contínuo `train/<id>` à medida que são verificados, e a janela fecha por tamanho ou idade sem esperar pelo lote mais lento.

**Isolamento de risco:** lotes que coincidam com globs de risco editáveis (por exemplo migrações, credenciais ou ferramentas de release) seguem sozinhos, ou só com aprovação, conforme a definição `t3Policy`.

**Bissecção:** quando a verificação combinada falha, o comboio bisseca os lotes em $O(\log n)$ passos (estilo Bors) para isolar o culpado e entregar o resto. Falhas externas (rede, quota, infraestrutura) nunca são bissectadas; o comboio repete ou estaciona.

**Sincronização pós-release:** `sync-local --ff-only` avança o checkout local após uma release. Nunca usa `--force`.

**Métricas:** `bb harness release-train metrics --json` devolve poupanças deterministas (verificações e integrações evitadas) calculadas só a partir de recibos registados.

**Higiene de disco:** `diskPreemptiveCleanGb` dispara limpeza antes de o espaço livre acabar e `cleanExternalWorktreesOnIdle` remove worktrees externas inactivas. Nenhum usa `--force`.

| Comando | Resultado |
| --- | --- |
| `bb harness release-train status` | Modo, fila e janela aberta |
| `bb harness release-train set <projectId> --preset <preset>` | Aplica um dos 4 presets |
| `bb harness release-train metrics --json` | Poupanças deterministas |

Corre `bb harness release-train --help` para os subcomandos da versão instalada.

## Referência rápida da CLI

| Comando | Resultado |
| --- | --- |
| `bb harness status` | Estado do runtime e das integrações |
| `bb harness triage` | Recomendação de rota sombra e vetos |
| `bb harness plan validate` | Erros e avisos do contrato do plano |
| `bb harness plan assign` | Autores e revisores de uma onda com `--exclude-provider` opcional |
| `bb harness watchdog status\|config\|check` | Uso de contexto, limiares e verificações de operação |
| `bb harness dispatch` | Prepara um manifesto ou lança as suas unidades com `--execute` |
| `bb harness compliance status\|review\|close\|archive` | Achados, recibos, veredictos de revisão cega e arquivo de threads |
| `bb harness templates` | Modelos de equipa e recomendações de papéis |
| `bb harness attention list\|add\|resolve\|clear` | Caixa de achados e decisões |
| `bb harness guard check` | Simulação de comando e regras correspondentes |
| `bb harness release-train status\|set\|metrics` | Modo, presets e poupanças do Comboio de Saída |
| `bb harness doctor` | Diagnóstico da instalação e estado das integrações |

Executa `bb harness --help` para os argumentos de comando da versão instalada.

## Desenvolvimento e verificação

```sh
npm test
npm run typecheck
npm run check:leaks
bb plugin build .
```

A verificação de fugas sai com estado 1 em qualquer correspondência ou falha de análise. Resolve todos os achados antes da distribuição.

- Guias de arquitectura em [English](HOW-IT-WORKS.md) e [Português](HOW-IT-WORKS.pt.md)
- [Visão geral do plugin](../PLUGIN_OVERVIEW.md) e [segurança e portabilidade](DEFESA.md)
- [Licença MIT](../LICENSE) e [avisos de terceiros](../THIRD_PARTY_NOTICES.md)
