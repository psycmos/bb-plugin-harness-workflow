# DEFESA · Contrato Declarativo `ProjectDeliveryRoutingSchema` e CLI `bb harness routing` (BBP-163)

- **Data:** 2026-12-17
- **Âmbito:** `bb-plugin-harness-workflow` (`src/delivery-routing/**`, `tests/delivery-routing.test.ts`)
- **Estado:** Activo e validado por testes automatizados

## 1. Problema e Motivação

O roteamento de integração e publicação acoplava todos os modos de entrega (`local-only`, `queued-train`, `draft-pr`, `pushed`, `published`) a um único integrador por projecto, gerando *head-of-line blocking*: lotes locais já aprovados aguardavam atrás de publicações externas demoradas, consumindo slots e prolongando janelas de drenagem.

Além disso, faltava um contrato declarativo, tipado e livre de valores privados hardcoded para:
1. Separar os três perfis de latência e risco: `seal-local`, `merge-main` e `deploy-prod`.
2. Suportar o executor `deploy-prod: package-install` com pré-condições de segurança explícitas (verificação de checksums, presença de DEFESA, zero trabalhos activos, backup verificado e readback).
3. Isolar domínios (`domain`), preferências de nó (`preferredNode`, `capabilities`) e marcos de bloqueio declarativos (`holdUntil.allOf`) sem hardcode no código do plugin.
4. Expor uma interface CLI determinística e fail-closed (`bb harness routing config|set|resolve`) pronta para integração no servidor e na CLI do plugin.

## 2. Decisões Arquitecturais

1. **Esquema estrito Zod v4 sem fugas (`src/delivery-routing/schema.ts`):**
   - `ProjectDeliveryRoutingSchema` usa `z.strictObject` e rejeita campos desconhecidos.
   - Os executores `external-command` e `package-install` reutilizam `CommandSpecSchema` (`src/release-train/schema.ts`), recusando shells (`sh`, `bash`, etc.), flags de avaliação inline (`node -e`, `python -c`), metacaracteres de shell e `git push --force`.
   - `PackageInstallPreconditionsSchema` impõe por omissão todas as guardas (`requireChecksumFile`, `requireDefesa`, `requireZeroActiveJobs`, `requireBackup`, `readbackPaths` relativos limpos).
   - O estado inicial (`createDefaultDeliveryRoutingStore`) arranca com `projects: {}`, garantindo zero IDs, endereços ou caminhos privados no repositório público.

2. **Resolução determinística fail-closed (`src/delivery-routing/resolver.ts`):**
   - `local-only` e `queued-train` só são aceites em ramos locais não-`main` (`isLocalNonMainRef`); qualquer alvo em `refs/heads/main`, `refs/heads/master` ou `refs/heads/HEAD` falha fechado com `invalid_local_main_target`.
   - Quando `smoke === "required"` e `sealLocal.kind === "deterministic-seal"`, o resolvedor nunca salta smoke obrigatório: encaminha para `sealLocalSmokeFallback ?? legacyIntegrator` ou falha fechado com `smoke_required_no_agent_sealer`.
   - `holdUntil.allOf` bloqueia fail-closed (`project_routing_held`) enquanto algum marco declarado não constar em `satisfiedMilestones`.
   - `deployProd.kind === "disabled"` falha fechado com `deploy_prod_disabled`.
   - Projectos sem rota nem `legacyIntegrator` falham fechado com `project_routing_unconfigured`.
   - Toda a resolução aprovada inclui `routeDigest` (SHA-256 canónico) para verificação de integridade nas fases a jusante.
   - `checkDeployPreconditions` (`preCondicoesDeploy`) exige todas as guardas activas e zero trabalhos em curso (`activeJobsCount === 0`), devolvendo `{ ok: false, faltam: [...] }` perante qualquer falha.

3. **Persistência KV com controlo de concorrência optimista (`src/delivery-routing/store.ts`):**
   - Chave KV canónica: `harness:delivery-routing` (`DeliveryRoutingStoreV1`).
   - Escritas verificam `expectedRevision` (CAS) e lançam `DeliveryRoutingRevisionConflictError` (`REVISION_CONFLICT`) em conflito.
   - Estado persistido corrompido lança `DeliveryRoutingStoreInvalidError` (`STORE_INVALID`) sem sobrescrever silenciosamente.

4. **Superfície CLI pronta a cablar (`src/delivery-routing/cli.ts`):**
   - `runRoutingCli` e `routingCliCommands` implementam `routing config`, `routing set` e `routing resolve` com `--json`.
   - Rejeita payloads `--target` acima de `64_000` bytes ou contendo padrões de segredos.
   - Em `routing resolve`, qualquer resultado `ok: false` devolve `exitCode: 1` com o objecto JSON estruturado em `stdout` (quando `--json` está activo), mantendo semântica fail-closed para scripts e pontes externas.

## 3. Alternativas Consideradas e Refutação

- **Fallback silencioso para `deterministic-seal` quando o projecto não está configurado ou `smoke === "required"`:** recusado — violaria a regra fail-closed e permitiria saltar verificações obrigatórias de smoke ou entregas não autorizadas.
- **Permitir `local-only` sobre `refs/heads/main` delegando a validação apenas ao chamador:** recusado — defesa em profundidade exige rejeição logo na resolução do plugin (`invalid_local_main_target`).
- **Configuração embutida por projecto no código do plugin:** recusado — quebraria portabilidade e falharia o portão `check-zero-leaks`.
- **Sobrescrever estado KV corrompido com default vazio:** recusado — poderia apagar silenciosamente restrições de segurança (`deployProd: disabled` ou `holdUntil`).

## 4. Reversão

- Remover ou alterar a entrada de um projecto via `bb harness routing set <projectId> --profile <slot> --target null` ou `deleteProject` (com CAS).
- Manter apenas `legacyIntegrator` preserva retrocompatibilidade total para os três perfis.
- O módulo é puramente aditivo em `src/delivery-routing/**`, sem migrações destrutivas nem alteração de chaves KV existentes.
