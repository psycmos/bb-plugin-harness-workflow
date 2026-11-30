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

## Guarda de Comandos

O teste a seco avalia o texto do comando sem o executar. Em `advisory`, as ocorrências geram avisos. Após activação explícita, `enforce` bloqueia ocorrências graves ou críticas nas vias abrangidas e avisa nas médias. Os cinco conjuntos de regras estão activos por omissão.

| Conjunto | Exemplos de efeitos sinalizados |
| --- | --- |
| `destructive-fs` | Eliminação recursiva a partir da raiz e formatação de dispositivos |
| `git-safety` | Push forçado para ramos protegidos, staging indiscriminado e reposições destrutivas |
| `secrets-exfiltration` | Leitura de credenciais ou envio de segredos para um destino remoto |
| `database-irreversible` | Alterações destrutivas ou sem limite a dados |
| `plugin-runtime-safety` | Encaminhar conteúdo remoto para a shell ou dar permissões de escrita globais recursivamente |

O registo de avisos e bloqueios conserva uma pré-visualização limitada. A sanitização mascara credenciais reconhecidas em cabeçalhos, atribuições, argumentos, URLs e formatos conhecidos de tokens, antes de truncar o texto.

## Detecção de integrações opcionais

O adaptador lista os plugins BB instalados e mostra o estado de `crew`, `firstmate-crew` e `account-pool-balanced`. Um plugin de pool em execução pode fornecer um resumo de capacidade em leitura. Se a consulta falhar, aplica-se a capacidade autónoma. A descoberta de modelos é independente e usa o runtime quando disponível. O motor incorporado fornece planos, guarda e skills sem exigir forks.
