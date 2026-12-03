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
