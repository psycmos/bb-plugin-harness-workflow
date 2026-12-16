# DEFESA · Release Train PR Source (`prSource`), Guarda `verifyCommand` e Scanner Periódico

- **Data:** 2026-12-16
- **Âmbito:** `bb-plugin-harness-workflow` (Release Train — ingestão de Pull Requests abertos, configuração por repositório, scanner periódico, entrega segura e superfícies UI/CLI/RPC)
- **Estado:** Activo e validado por testes automatizados

## 1. Problema e Motivação

O motor de Release Train suportava ingestão de lotes internos atestados (via manifesto local), mas faltava-lhe a ligação ponta a ponta para ingerir Pull Requests abertos (`prSource`) de forma segura:

1. **Risco de entrega sem prova composta (`C1-4`):** lotes originados em PRs externos têm `attestation.trusted === false`. Sem uma guarda explícita, quando `verifyCommand === null`, o executor determinístico avançava directamente para fusão/push sem verificação composta nem bissecção.
2. **Configuração por repositório (`.bb/release-train.json`):** o schema já suportava precedência `UI > repo`, mas o runtime não lia `<repo>/.bb/release-train.json` nem fazia `git fetch --no-tags <remote> <targetBranch>` antes de `resolveBaseSha`.
3. **Ciclo de vida de PRs:** novos pushes num PR em fila (`pr-<n>`) tinham de substituir o lote anterior in-place (exact-SHA pinning) em vez de duplicar; PRs que perdem etiqueta/estado têm de ser evacuados (`evictStalePrLots`).
4. **Resiliência operacional:** o scanner periódico precisava de cancelamento limpo (`AbortController`), timeout de `20 s`, backoff de `15 min` em rate-limit, cadência adaptativa (`30 s` activo / `5 min` repouso), short-circuit por OID local, idempotência pós-reload, recomposição CAS quando o ramo alvo avança concorrentemente, preservação de PRs inocentes em `park-external` vs feedback deduplicado por `(prNumber, headSha, reason)` em bissecção interna, e aviso pós-fusão opcional e atómico (`postMergeNoticeDir`).

## 2. Decisões Arquitecturais

1. **Guarda fail-closed `untrusted-lot-without-verify-command` (`BBP-148` + `BBP-149`):**
   - Aplicada em três fronteiras independentes (`evaluateRepo`, `flushNow` e `executeTrainDelivery`) e na validação de escrita (`release_train_config_upsert` e `ReleaseTrainSettings`).
   - **(BBP-149 · Endurecimento fail-closed deliberado):** `isUntrustedTrainLot` mantém-se fail-closed para qualquer lote com `trusted === false`, `attestation.trusted === false` ou origem `github-pr` (sem `attestation.trusted === true`) quando `verifyCommand === null`, independentemente de `prSource.enabled`. Lotes internos **atestados** (`verifyLotAttestationChain` → `attestation.trusted === true`) continuam a ser entregues normalmente com `prSource.enabled: false` e `verifyCommand: null`, enquanto lotes internos **não atestados** (`attestation.trusted === false`) são recusados quando `verifyCommand === null` para impedir entregas sem prova criptográfica nem verificação composta.
   - **(BBP-148 · Restrição de `skipVerifyIfUpToDate`):** única excepção explícita exige em conjunto `prSource.enabled === true`, `prSource.skipVerifyIfUpToDate === true` e um comboio de exactamente 1 lote cujo `headSha` já contém a ponta actual de `targetBranch` (`git merge-base --is-ancestor <baseSha> <headSha>`). Com `prSource.enabled === false`, um flag residual `skipVerifyIfUpToDate: true` nunca autoriza entrega sem `verifyCommand`.
   - Em `streaming-train-pr`, o contrato exige `mergeMethod: "merge"` (merge-commit, nunca `--squash`) para preservar o histórico de commits dos PRs constituintes.

2. **Leitura de `<repo>/.bb/release-train.json` e precedência estrita `UI > repo`:**
   - `loadRepoReleaseTrainFile(repo)` devolve `null` quando ausente (opcional), rejeita symlinks fora da raiz do repositório e falha fechado em JSON malformado, chaves desconhecidas, regex inseguras ou comandos proibidos.
   - `resolveEffectiveRepoConfig` garante que o ficheiro do repositório nunca pode elevar `mode`, activar `prSource.enabled` acima da configuração do dono, ou levantar pausas/tectos do dono.

3. **Recomposição CAS em avanço concorrente do ramo alvo (`BBP-148`):**
   - Quando `git push` sem `--force` falha por `non-fast-forward`, o executor faz `git fetch --no-tags <remote> <targetBranch>`, actualiza `currentBaseSha` e **revalida obrigatoriamente `checkUntrustedLotsWithoutVerify` contra o novo `currentBaseSha`** antes de recompor ou promover (e por defesa em profundidade novamente após `composeTrainInObjectStore` quando `verifyCommand === null`).
   - Se a excepção `skipVerifyIfUpToDate` deixar de ser válida porque `targetBranch` avançou (`currentBaseSha` já não é ancestral de `headSha`), o executor aborta imediatamente fail-closed com `status: "failed"`, `includedLotIds: []`, `compositeSha: null`, `compositeTree: null`, `error: "untrusted-lot-without-verify-command"`, sem actualizar `trainRef` nem voltar a chamar `promoteComposite`.
   - Quando `verifyCommand !== null`, o comportamento mantém-se: recompõe os lotes activos sobre a nova ponta e re-executa `runVerifyOnComposite` até `bisection.maxBaseRebaseRetries`, sem perder os PRs na fila.

4. **Scanner periódico, backoff, short-circuit e feedback deduplicado:**
   - Consulta GraphQL em lote (`buildOpenPrsGraphQlQuery`) com paginação (`scanComplete`), `shell: false`, timeout de `20 s` e `AbortController` ligado ao `onDispose` do plugin.
   - Backoff de `15 min` em rate-limit HTTP 403/429; cadência adaptativa `30 s` com fila activa / `5 min` em repouso; short-circuit quando a fila está vazia e o OID local não mudou na janela de repouso.
   - Ledger persistente atómico (`pr-feedback-ledger.json`) deduplicado por `(projectId, prNumber, headSha, reason)` garante no máximo 1 comentário/remoção de etiqueta por incidente, sobrevivendo a reloads do plugin.
   - Em falha externa (`parked-external`), nenhum PR é expulso, nenhuma etiqueta é removida e nenhum comentário é publicado.

5. **Aviso pós-fusão opt-in (`postMergeNoticeDir`):**
   - Só grava após `delivery.status === "delivered"` (ou confirmação de entrega pendente) e apenas quando `prSource.postMergeNoticeDir` estiver explicitamente configurado.
   - Rejeita traversal (`..`), caracteres de controlo e symlinks no alvo; gravação atómica via ficheiro temporário + `rename`.

6. **Retrocompatibilidade UI/CLI/i18n:**
   - Todos os novos campos em `TrainProjectConfig`, `trainProjectConfigSchema`, `TrainLot` e `ReleaseTrainSettingsLabels` são opcionais com defaults seguros.
   - A CLI expõe `--pr-source-enabled true|false` em `bb harness release-train set`.
   - `src/i18n/en.ts` e `src/i18n/pt.ts` mantêm 100 % de simetria de chaves.

## 3. Alternativas Consideradas e Refutação

- **Permitir `prSource.enabled: true` sem `verifyCommand` confiando apenas no CI do PR:** recusado — dois PRs verdes isoladamente podem colidir semanticamente ao serem compostos; sem prova composta, o comboio fundiria código quebrado.
- **Dispensar a revalidação de `checkUntrustedLotsWithoutVerify` no loop CAS retry (`BBP-148`):** recusado — um lote 1-PR inicialmente up-to-date com `skipVerifyIfUpToDate: true` e `verifyCommand: null` perderia a relação de ancestralidade após avanço concorrente de `targetBranch` e acabaria recomposto e enviado sem qualquer verificação.
- **Relaxar `isUntrustedTrainLot` para aceitar lotes internos não atestados quando `prSource.enabled: false` e `verifyCommand: null` (`BBP-149`):** recusado — comprometeria a garantia fail-closed ao permitir entregas sem prova criptográfica (`attestation.trusted === true`) nem verificação composta; lotes internos devidamente atestados continuam a passar sem regressão.
- **Usar `--squash` em `streaming-train-pr`:** recusado — apaga os `headSha` individuais dos PRs, quebrando rastreabilidade e detecção de ancestrais no Git.
- **Guardar deduplicação de comentários apenas em memória:** recusado — um reload do plugin republicaria comentários duplicados nos mesmos PRs.
- **Escrever avisos pós-fusão num caminho fixo por omissão:** recusado — quebra portabilidade e cria efeitos secundários inesperados fora de `postMergeNoticeDir` opt-in.

## 4. Reversão

- Desactivar por projecto via `bb harness release-train set <projectId> --pr-source-enabled false` ou via UI (`ReleaseTrainSettings`).
- Remover `postMergeNoticeDir` desactiva imediatamente a escrita de avisos pós-fusão.
- Sem migrações de dados destrutivas: o estado persistente (`state.json`) e o contrato RPC mantêm total retrocompatibilidade com versões anteriores.
