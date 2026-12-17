# DEFESA · Executor `deploy-prod: package-install` e Isolamento por Domínio na Fila do Comboio (HR-5)

- **Data:** 2026-12-17
- **Âmbito:** `bb-plugin-harness-workflow` (`src/release-train/**`, `tests/release-train-routing.test.ts`)
- **Estado:** Activo e validado por testes automatizados

## 1. Problema e Motivação

O Comboio de Libertação (*Release Train*) suportava executores genéricos (`deterministic-git`, `ephemeral-integrator-thread`, `crew-member`, `graph-studio-flow`, `external-command`), mas faltavam duas garantias essenciais para o estágio `deploy-prod` e para o roteamento multi-domínio introduzido pelo `ProjectDeliveryRoutingSchema`:

1. **Executor `package-install` com guardas fail-closed:** instalar pacotes de serviço em produção/alfa sem verificar checksums, presença de DEFESA, zero trabalhos activos (`activeJobsCount === 0`), ausência de runs activos (`runsActivosEmpty === true`), backup prévio e *readback* pós-instalação (com *rollback* automático se configurado) arrisca interromper trabalhos em curso ou deixar o serviço degradado.
2. **Isolamento por domínio na fila do Comboio:** sem `domain` na configuração, na ingestão e na avaliação de janela (`window.ts` / `queue.ts`), lotes de domínios distintos podiam ser misturados no mesmo comboio ou provocar *head-of-line blocking* entre domínios.

## 2. Decisões Arquitecturais

1. **Esquema estrito `deployProd: package-install` e `domain` (`src/release-train/schema.ts`):**
   - `PackageInstallDeployStageSchema` define o estágio `kind: "package-install"` com `program`, `args`, `timeoutMs` (omissão `900_000` ms) e `preconditions` (`PackageInstallPreconditionsSchema`, com todas as guardas ligadas por omissão e `readbackPaths` relativos limpos), mantendo `DeliveryExecutorSchema` 100 % retrocompatível com a UI existente.
   - `superRefine` valida tanto `program`/`args` como `preconditions.rollbackProgram` contra programas proibidos, flags de avaliação inline e metacaracteres de shell.
   - `ReleaseTrainRepoConfigSchema` e `ReleaseTrainRepoFileConfigSchema` suportam `domain` opcional (`SafeIdentifierSchema`) e `deployProd` (`PackageInstallDeployStageSchema | null`); `resolveEffectiveRepoConfig` impõe precedência estrita do dono (o ficheiro do repositório nunca pode sobrescrever um `domain` fixado pelo dono, registando `refusedOverrides`).

2. **Execução `package-install` estritamente fail-closed (`src/release-train/executors.ts`):**
   - `evaluatePackageInstallPreconditions` exige explicitamente `checksumVerified === true`, `defesaPresent === true`, `activeJobsCount === 0` (inteiro), `backupVerified === true` e `runsActivosEmpty === true`, distinguindo falhas puramente transitórias (`active_jobs_running`, `active_runs_present`) de falhas duras (`checksum_unverified`, `defesa_missing`, `backup_missing`).
   - `executePackageInstallDeploy` e `executeTrainDelivery` recusam avançar se as sondas `checkPackageInstallPreconditions` ou `verifyPackageInstallReadback` não estiverem configuradas (nunca saltam guardas silenciosamente).
   - Falhas transitórias devolvem `status: "parked-external"` (colocando a fila em `guard-blocked` e preservando os lotes pendentes para retoma quando drenar); falhas duras devolvem `status: "failed"` com `preconditionFailures`.
   - Em falha do comando de instalação ou do *readback* pós-instalação, se `rollbackProgram` estiver configurado e for seguro, executa *rollback* imediato e regista `rollbackAttempted` e `rollbackSucceeded`.
   - `packageInstallStageFromDeployProdTarget` converte um `DeployProdTarget` (`package-install`) resolvido do módulo `delivery-routing` num `PackageInstallDeployStage` validado, falhando fechado perante qualquer outro tipo (incluindo `disabled`).

3. **Isolamento por domínio na janela e na fila (`src/release-train/window.ts`, `src/release-train/queue.ts`):**
   - `evaluateWindowDecision` agrupa lotes por domínio normalizado (ordem FIFO pelo lote mais antigo de cada domínio): nunca mistura dois domínios num mesmo lote de comboio e permite que um domínio pronto avance sem ficar bloqueado por outro domínio ainda em recolha (*anti-head-of-line blocking*).
   - `createReleaseTrainEngine` aceita `getDeliveryRouting` opcional para herdar o `domain` declarado em `ProjectDeliveryRouting`; conflitos entre `config.domain` e `routing.domain`, ou tentativas de ingestão de um lote com `domain` diferente do domínio fixado do projecto, lançam `ReleaseTrainDomainMismatchError` (`DOMAIN_MISMATCH`).
   - `flushNow` aceita filtro opcional `domain` e, mesmo sem filtro, escoa apenas o domínio do lote mais antigo, preservando os restantes domínios na fila.
   - `getStatus(projectId?, { domain? })` expõe `domain` por comboio e por lote e permite filtragem por domínio.

## 3. Alternativas Consideradas e Refutação

- **Executar `package-install` como `external-command` delegando pré-condições ao script:** recusado — não fornece verificação uniforme antes do lançamento, nem distinção estruturada entre bloqueio transitório (`parked-external`) e falha dura, nem *readback* + *rollback* governados pelo motor.
- **Usar omissão `runsActivosEmpty = true` no avaliador de pré-condições:** recusado — omitir a verificação de runs activos seria *fail-open*; exigir `runsActivosEmpty === true` elimina essa lacuna.
- **Misturar lotes de domínios diferentes quando `domain` não está fixado na configuração do repositório:** recusado — mesmo numa fila partilhada sem domínio fixo, o agrupamento por domínio garante isolamento por lote de comboio.

## 4. Reversão

- O estágio `deployProd` (`package-install`) e o campo `domain` são estritamente aditivos; repositórios existentes continuam com `deployProd: null` e `domain: null` sem migração de estado.
- Para desactivar `package-install` num projecto, basta definir `deployProd: null` na configuração do comboio ou `disabled` no roteamento.
