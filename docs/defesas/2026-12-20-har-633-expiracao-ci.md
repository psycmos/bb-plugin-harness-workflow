# DEFESA · HAR-633 · Expiração fechada de `waiting-ci` e preservação de estado em scans parciais

- **Data:** 2026-12-20
- **Task:** HAR-633 (revisão `REV-LOTE-ae80e39eede8.md`, programa HAR-632 / porta de fusão unitária)
- **Âmbito:** `bb-plugin-harness-workflow` (`src/release-train/{schema,pr-source,queue}.ts`, `server.ts`, testes de schema e auto-update)
- **Nível:** T3 (configuração do dono e ciclo de espera/Atenções da porta de fusão unitária).
- **Estado:** implementado e validado em worktree; comboio da loja permanece em `off`.

## 1. Problema e medições na base (`c65901449ded7577e00b59dc477179b1a359784c`)

Na revisão cega `REV-LOTE-ae80e39eede8.md` e nas sondas RED na base foram confirmados dois defeitos estruturais:

1. **Espera `waiting-ci` ilimitada:** após `updatePrBranch` devolver sucesso, se o check obrigatório (`prSource.requiredStatus`) nunca chegasse a `SUCCESS` nem a uma falha terminal reconhecida (ex.: check ausente, `NEUTRAL`, `SKIPPED` ou `STALE`), o PR permanecia indefinidamente em `waiting-ci` ocupando 1 slot de `maxConcurrentUpdates` e bloqueando os PRs seguintes. Na sonda RED na base (61 min após a actualização, acima do tecto por omissão de 60 min), o PR manteve-se em `waiting-ci` sem `ciExpired` (`undefined`) e sem libertar o slot (`rc 1`).
2. **Perda de estado e dispensa prematura de Atenções em scans parciais:** em `server.ts:3979-4012`, `collectPrLots` não recebia `existingWaitingOutdated` e substituía integralmente `waitingOutdatedPrs` e `prUpdateStates` mesmo quando `fetchOpenPrs` devolvia `hasNextPage: true` (`scanComplete: false`). Um PR temporariamente omitido numa página parcial perdia o registo de espera, o contador de tentativas/cooldown, o seu lugar no orçamento de slots e tinha a sua Atenção de espera dispensada prematuramente (`dismiss`). Adicionalmente, quando o último PR em espera desaparecia num scan completo, `evaluateRepo` não era invocado se não houvesse lotes pendentes.

(O terceiro achado original da revisão — limite de tamanho do ledger de avisos `crew-notice:` — já estava resolvido na base em `e15b760f` com poda para as últimas 2 000 chaves.)

## 2. Decisão e política do dono

### 2.1. Expiração fechada (`prSource.waitCiTimeoutMinutes`)
- **Parâmetro exclusivo do dono:** `prSource.waitCiTimeoutMinutes` opcional em `ReleaseTrainPrSourceSchema`, inteiro `1..2880`. Omissão efectiva: `2 * (waitAlertAfterMinutes ?? 30)` (60 min por omissão), resolvida por `resolveWaitCiTimeoutMinutes`.
- **Recusa fail-closed em configuração de repositório:** se `.bb/release-train.json` tentar definir ou alterar `prSource.waitCiTimeoutMinutes`, `resolveEffectiveRepoConfig` ignora o valor e regista a recusa em `refusedOverrides`.
- **Medição e bloqueio visível:** o prazo mede-se a partir de `lastAttemptAtMs` da actualização que iniciou a espera (`nowMs - prevUpdate.lastAttemptAtMs >= waitCiTimeoutMs`), preservando `attempts` e `lastAttemptAtMs`. Ao atingir ou ultrapassar o tecto (e nos scans seguintes da mesma ponta enquanto a causa persistir):
  - Mantém `status: "waiting-ci"` e `phase: "waiting-ci"` com campo opcional `ciExpired: true` em `WaitingOutdatedPr`, `PrUpdateState` e `trainWaitingOutdatedPrSchema`.
  - Publica motivo claro de check obrigatório sem sucesso na ponta exacta no `detail`, `statusSummary` e Atenção de espera (mantendo a mesma `dedupeKey` `release-train-wait-timeout:<projectId>:pr-<n>:waiting-ci` sem duplicar nem dispensar enquanto a causa persistir).
  - **Não consome slot** de `maxConcurrentUpdates`, **não volta a chamar** `updatePrBranch`, **não remove a etiqueta** nem enfraquece guardas.
- **Compatibilidade legada:** `ciExpired` é opcional; estados persistidos antes desta alteração lêem-se sem erro e tratam ausência como não expirado.
- **Recuperação e ponta nova:**
  - Um check autorizado `SUCCESS` na ponta exacta volta a seguir o percurso normal das guardas e dispensa a Atenção.
  - Uma ponta nova (`headRefOid !== newHeadSha`) passa novamente pelas verificações de identidade, origem e ponta exacta — rejeita sinais da ponta antiga (`statusRollupHeadOid !== headRefOid`) e preserva `attempts` sem herdar `ciExpired: true`.
  - Falhas terminais reconhecidas (`FAILURE`, `ERROR`, `TIMED_OUT`, `CANCELLED`, `ACTION_REQUIRED`, `STARTUP_FAILURE`) mantêm a expulsão existente (`status-not-success`).

### 2.2. Paginação parcial e reconciliação de Atenções
- `collectPrLots` passa a receber `existingWaitingOutdated` além de `existingUpdateStates` (`server.ts` passa ambos a partir de `statusBefore`).
- Quando `scanComplete === false` (`hasNextPage: true`):
  - Para PRs **não vistos** neste scan, preservam-se integralmente os registos em `prUpdateStates` e `waitingOutdated` (incluindo cooldown e slots ocupados) **antes** do cálculo de `activeUpdates` para novos `updatePrBranch`.
  - Para PRs **efectivamente lidos**, aplicam-se os resultados observados (incluindo resolução imediata quando um PR passa a `SUCCESS` e entra em `lots`).
- Quando `scanComplete === true`, reconcilia-se também por ausência.
- `server.ts` grava o conjunto reconciliado via `setWaitingOutdatedPrs` antes de `evaluateRepo`, e garante a chamada a `evaluateRepo` também quando `existingWaitingCount > 0` para que `checkWaitDurationAlerts` dispense chaves resolvidas.

## 3. Alternativas refutadas

1. **Manter espera ilimitada:** um único PR com check `SKIPPED`/`NEUTRAL`/`STALE` ou workflow não disparado congela permanentemente a porta unitária (`maxConcurrentUpdates: 1`). Refutada.
2. **Re-disparar CI / voltar a chamar `updatePrBranch` no timeout:** gera ciclos infinitos de commits de merge e gasto de CI sem resolver a causa-raiz (ex.: workflow desactivado ou condição `if:` que devolve `SKIPPED`). Refutada.
3. **Expulsar e retirar a etiqueta no timeout:** ocultaria um bloqueio de infra/CI removendo o PR da fila sem intervenção visível e sem permitir recuperação automática se o check atrasado acabar por completar em `SUCCESS`. Refutada; o bloqueio visível com `ciExpired: true` mantém a etiqueta, liberta o slot e recupera automaticamente com `SUCCESS` exacto.
4. **Saltar a actualização de `waitingOutdatedPrs` inteira em scan parcial:** impediria reconciliar PRs que foram efectivamente lidos e resolvidos na página parcial. Refutada em favor de reconciliação por PR visto + preservação dos não vistos.

## 4. Testes e validação

- `tests/release-train-schema.test.ts`: validação de limites `1..2880`, omissão `2 * waitAlertAfterMinutes` e recusa de override vindo de `.bb/release-train.json`.
- `tests/release-train-har632-auto-update.test.ts`:
  - RED/GREEN para check ausente, `NEUTRAL`, `SKIPPED` e `STALE` acima do tecto, libertação de slot e preservação de `attempts`.
  - Fronteira temporal exacta (`timeoutMs - 1` vs `timeoutMs`), deduplicação de Atenção na mesma chave, exposição em estado/`statusSummary`, leitura de estado legado sem `ciExpired`, recuperação com `SUCCESS` exacto e dispensa de Atenção.
  - Ponta nova após expiração (rejeição de sinal da ponta antiga e origem não autorizada, preservação de `attempts` sem herdar `ciExpired`) e manutenção do percurso de falha terminal.
  - Handler real de scan (`scanPrSourcesOnce`) + motor de fila com `hasNextPage: true` (negativo sem `dismiss`, preservação de estado/cooldown/orçamento de slots, repetição idempotente, PR visto e resolvido em leitura parcial) e `hasNextPage: false` (positivo com reconciliação por ausência e `dismiss`).
- Suite completa verificada com `npm test` sob `pesado`.

## 5. Reversão

- Em janela de recarga `0/6`, repor o artefacto anterior do plugin `harness-workflow`, remover eventual `prSource.waitCiTimeoutMinutes` da configuração do dono (se tiver sido definido explicitamente) e recarregar o plugin.
- Como `ciExpired` é campo opcional em `WaitingOutdatedPr` e `PrUpdateState`, a versão anterior lê o estado persistido sem migração nem quebra de schema.
- Confirmar saúde do plugin e manter o comboio do projecto em `off` (`bb harness release-train status --project "${TRAIN_PROJECT_ID}"`).
