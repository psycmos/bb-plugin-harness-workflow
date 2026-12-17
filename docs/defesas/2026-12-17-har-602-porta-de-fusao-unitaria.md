# DEFESA · HAR-602 · Porta de fusão unitária do comboio (1 PR verde e actualizado funde sozinho)

- **Data:** 2026-12-17
- **Âmbito:** `bb-plugin-harness-workflow` (`src/release-train/**`), programa ECO-1952
- **Nível:** T3 (fusão automática na `main` da loja). Revisão cega obrigatória antes de ligar.
- **Estado:** código e testes no ramo `ld/har602-porta-de-fusao-unitaria`. **Nada ligado**: o modo do comboio, o dono e o ficheiro da loja ficam como estão até ao integrador e ao dono.

## 1. Factos medidos (respostas da investigação, código em `origin/main` `4e063ce`)

1. **Com `verifyCommand` definido, `skipVerifyIfUpToDate: true` e 1 PR actualizado, fundia sem 2.ª verificação?** **Não.** `executors.ts:288` faz `return` imediato quando `verifyCommand !== null`, por isso a excepção `skipVerifyIfUpToDate` (`:296-312`) só existe para `verifyCommand === null`. Depois `executors.ts:1095` (`if (config.verifyCommand)`) corre sempre `runVerifyOnComposite` (`:678-722`), sem olhar ao flag. O flag era inócuo na configuração da loja.
2. **Que acontece a um PR desactualizado?** Entra no comboio. `pr-source.ts:663` só avalia a ancestralidade com `requireUpToDateBranch` (por omissão `false`, `schema.ts:446`). Sem esse flag o PR é composto com a `main` por `composeTrainInObjectStore` (`git-ops.ts:376`, `merge-tree` + merge `--no-ff`) e verificado como composto — exactamente o que o dono não quer (e que na loja nunca arrancou: o worktree de verificação não tinha `node_modules`).
3. **O modo efectivo é o menor entre dono e repositório?** **Sim**, em execução: `resolveEffectiveRepoConfig` (`schema.ts:780-786` modo; `:878-885` `skipVerifyIfUpToDate` só liga se o dono o ligou; `:889-896` `requireUpToDateBranch` só sobe). O scanner e o `evaluate` usam a configuração efectiva (`server.ts:3536`, `queue.ts:867-868`). **Mas o `status` mostrava só o modo do dono** (`queue.ts:1921,1979`): na loja o dono está `auto` e o ficheiro da loja `propose` → efectivo `propose`, e o `status` dizia `auto`. Corrigido (secção 2.5).
4. A loja hoje: dono `auto`, estratégia `streaming-train-pr`, `skipVerifyIfUpToDate: false`, `minLots 2`, `quiescenceSeconds 60`, `idleScanIntervalSec 120`; ficheiro da loja `mode: "propose"` (efectivo `propose`: o comboio só propõe, nunca funde).

## 2. Decisão (o mínimo)

`prSource.enabled` + `prSource.skipVerifyIfUpToDate` passam a significar **porta unitária** (só para lotes de origem `github-pr`):

1. **Entrada (`pr-source.ts`)**: o PR só entra se tiver a etiqueta, o `requiredStatus` (`pr-verde`) verde **na ponta exacta** (já existente), sem migração (`migration-path-excluded`), sem caminho crítico em modo `auto` (`critical-path-requires-propose`) **e** com a ponta a conter a `main` actual (ancestralidade contra a `main` remota acabada de buscar). Desactualizado → `branch-behind-target`, com etiqueta retirada e comentário que diz porquê e o que fazer (juntar a `main`, esperar o `pr-verde` da ponta nova, voltar a etiquetar). Nunca se compõe.
2. **Um de cada vez (`queue.ts`, `selectUnitGateBatch`)**: em modo `auto` o comboio despacha 1 PR por entrega (o 1.º da fila cuja ponta contém a base). Sem agrupar e sem bissectar.
3. **Guarda (`executors.ts`, `checkUnitGate`)** nos mesmos três pontos do guarda existente (`evaluate`, `flush`, `executeTrainDelivery`) e no ciclo CAS: mais de 1 PR → `unit-gate-single-pr-only`; ponta sem a base → `unit-gate-pr-behind-target`. Fail-closed: nunca cai para verificação composta.
4. **Fusão sem 2.ª verificação**: se o guarda passa e a árvore composta é idêntica à árvore da ponta do PR (verificado com `rev-parse`), `executeDeterministicGit` salta `runVerifyOnComposite` (`verifyAttempts: 0`). Se a `main` avançar durante a entrega, o push é rejeitado, o ciclo CAS volta a correr o guarda, que recusa (`unit-gate-pr-behind-target`); não recompõe nem verifica. Aviso pós-fusão (`postMergeNoticeDir`) inalterado.
5. **`status` mostra o modo efectivo** (menor entre dono e repositório).
6. **Reserva composta com dependências**: com a porta desligada, `runVerifyOnComposite` liga `<repo>/node_modules` ao worktree de verificação **só se** `package.json` e os lockfiles do composto forem byte a byte iguais aos do repositório; senão não liga (a verificação falha visível em vez de correr com dependências erradas).

## 3. Configuração exacta a aplicar (não aplicada)

**Pré-condição a confirmar pelo dono/integrador:** a `main` da loja aceita `git push` directo do comboio. Com `streaming-train-pr` o comboio abriria um PR de comboio cujo `pr-verde` seria uma 2.ª verificação (e a fusão ficaria `pending-pr`); por isso a porta usa `local-merge-push`. Leitura de apoio: `gh api repos/<dono>/<loja>/branches/main/protection` (só leitura).

**Dono** (`release_train_config_upsert`, RPC; a CLI e a UI não expõem `skipVerifyIfUpToDate` nem `idleScanIntervalSec`). Defina `TRAIN_PROJECT_ID` com o ID do projecto da loja indicado por `bb project list`. Partir da configuração actual (`bb harness release-train config --json`, entrada com o ID em `TRAIN_PROJECT_ID`) e mudar só estes campos:

```json
{
  "mode": "auto",
  "integrationStrategy": "local-merge-push",
  "window": { "minLots": 1, "quiescenceSeconds": 0, "dispatchOnRepoIdle": true },
  "prSource": {
    "enabled": true,
    "label": "pronto",
    "requiredStatus": "pr-verde",
    "skipVerifyIfUpToDate": true,
    "idleScanIntervalSec": 30,
    "postMergeNoticeDir": "/projects/.bb-coord/correio/para-orq"
  }
}
```

(`verifyCommand` fica como está: é a reserva e `prSource` exige-o; a porta não o corre.) `idleScanIntervalSec: 30` é o que dá fusão ≤ 60 s após o `pr-verde`; custa 1 consulta GraphQL a cada 30 s.

**Repositório da loja** (`.bb/release-train.json`, vai por PR da loja; o ficheiro nunca eleva acima do dono):

```json
{ "mode": "auto", "prSource": { "skipVerifyIfUpToDate": true } }
```
Manter o resto do ficheiro (`pathClassifiers`, `verifyCommand`, `postMergeNoticeDir`). Hoje tem `"mode": "propose"` e `"skipVerifyIfUpToDate": false`.

### Ligar
1. `runs-activos` limpo e recarga do plugin pelo integrador do harness (fora deste ramo).
2. Aplicar a configuração do dono (RPC) e fundir o PR do ficheiro da loja.
3. Ensaio em seco: `bb harness release-train status --project "${TRAIN_PROJECT_ID:?Defina TRAIN_PROJECT_ID}" --json` (tem de mostrar `mode: "auto"` efectivo) e `bb harness release-train evaluate --project "${TRAIN_PROJECT_ID:?Defina TRAIN_PROJECT_ID}" --json` com 1 PR de baixo risco etiquetado.

### Desligar (reversão imediata, por ordem de rapidez)
- `bb harness release-train pause "${TRAIN_PROJECT_ID:?Defina TRAIN_PROJECT_ID}"` (pára despachos já).
- `bb harness release-train set "${TRAIN_PROJECT_ID:?Defina TRAIN_PROJECT_ID}" --mode propose` (volta a só propor) ou `--mode off`.
- `bb harness release-train set "${TRAIN_PROJECT_ID:?Defina TRAIN_PROJECT_ID}" --pr-source-enabled false` (pára a ingestão de PRs).
- Repor `skipVerifyIfUpToDate: false` via RPC; `bb harness release-train reset "${TRAIN_PROJECT_ID:?Defina TRAIN_PROJECT_ID}"` repõe os valores por omissão.
- Uma fusão feita é um commit normal na `main`: reverte-se com `git revert`, sem migração de dados.

## 4. Alternativas refutadas

- **Auto-merge / fila de fusão do GitHub:** não existe nesta conta (Task HAR-602).
- **Manter `streaming-train-pr`:** cria PR de comboio com 2.º `pr-verde` e fusão assíncrona; contradiz «funde em ≤ 60 s sem 2.ª verificação».
- **Usar `requireUpToDateBranch` em vez de ligar a eviction ao `skipVerifyIfUpToDate`:** deixaria possível um dono ligar `skipVerify` sem exigir actualização; juntar as duas condições num só flag impede o estado perigoso (saltar verificação com PR desactualizado).
- **Dispensar a árvore idêntica:** se a ponta contém a base a árvore composta tem de coincidir; a verificação explícita fecha o caso de um `merge-tree` inesperado e devolve à reserva.
- **Agrupar com verificação composta quando há vários PRs:** é o modo que nunca arrancou; o dono pediu 1 de cada vez.
- **Ligar `node_modules` sem comparar lockfiles:** correria testes com dependências do repositório e não do composto — falso verde.

## 5. Riscos residuais (para a revisão cega)

- **Confiança no `pr-verde`**: a porta só vale tanto como o `pr-verde` da ponta (ECO-1957 e ECO-1959 tratam das falhas pré-existentes e da paridade com `pode-fundir.sh`). Não liga antes de a `main` estar verde.
- **Dois canais para a `main`** (letras e comboio): ver `pode-fundir.sh`; o comboio não consulta a vez das letras. O integrador decide se o comboio só liga fora das janelas de letras.
- **PR devolvido perde a etiqueta** (`removeLabelOnEviction`); o autor tem de voltar a etiquetar depois de juntar a `main`.
- **Rajada**: com muitos PRs verdes, só 1 funde por ciclo e os seguintes são devolvidos por desactualizados; é o custo do «um de cada vez» sem composição.
- **Sem `skipVerifyIfUpToDate` na CLI/UI**: a ligação é por RPC; um comando na CLI é follow-up fora de `src/release-train/**`.

## 6. Provas

`tests/release-train-porta-unitaria.test.ts` (repositório git real com remoto bare): funde sem correr o `verifyCommand`; desactualizado não funde e diz porquê; 2 PRs no mesmo comboio recusados; `main` avança durante a entrega sem recomposição; reserva composta intacta com o flag desligado; 2 PRs verdes fundem um de cada vez e o 2.º só depois de actualizado; migração excluída; estado verde de ponta antiga não vale; modo efectivo e `status`; `node_modules` ligado com lockfiles iguais e não ligado quando diferem. Regressão: 7 ficheiros do comboio existentes (129 casos) sem falhas.
