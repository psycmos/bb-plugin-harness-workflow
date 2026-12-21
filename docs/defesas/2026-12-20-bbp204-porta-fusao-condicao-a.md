# DEFESA BBP-204 · Porta de fusão, condição (a): falso aviso `verifyCommand` e ensaio real das guardas em `propose`

Base `47be43c54d834fd2fc31e1aac6cf87c65c56d322`. Âmbito: `src/release-train/{schema,executors,queue}.ts`. Não liga `mode: auto`.

## Problema medido
1. `resolveEffectiveRepoConfig` emitia `<cmd>: owner setting takes precedence over repo config` para `preMergeCommand`, `verifyCommand` e `publishCommand` sempre que dono e `.bb/release-train.json` definiam o campo, mesmo com o `CommandSpec` idêntico. O `status` mostrava um `guardWarning` falso.
2. Em `mode: propose`, `evaluate` publicava a proposta e saía sem correr as guardas de pré-fusão. `lastGuardResults` ficava vazio e o `status` mostrava `pending / por correr`, o que impede provar a condição (a) da `HAR-600`.

## Alteração
- `commandSpecsEqual` (program, args elemento a elemento, `timeoutMs`). O aviso só sai se dono e repo **diferirem**. A precedência `owner ?? repo ?? null` não muda e continua fail-closed.
- `runProposeGuardsDryRun` (executors.ts) reutiliza `runLocalMergePushGuards`: interruptor `auto-integration-switch`, `migration-exclusion`, `pr-revalidation`/`up-to-date-branch` e `pre-merge-command`. O comando corre numa worktree destacada temporária. Não há merge, push, `gh pr merge`, PR de comboio nem escrita remota.
- `queue.ts`, ramo `propose`: com guardas configuradas e lote unitário, corre o ensaio e grava `state.lastGuardResults` (`ok/failed`, `ranAtMs`). Se passar, publica a proposta como antes. Se falhar, regista a falha real, passa a `guard-blocked`, devolve `noop` e **não expulsa lotes** nem funde. Para o mesmo `dedupeKey` com todas as guardas já `ok`, não repete o ensaio. Sem guardas configuradas, o comportamento é o anterior.

## Gravação de `prSource.requiredStatusSources`
Feita pelo integrador do harness na instalação, pelo CLI oficial (já suportado, `src/cli/index.ts`):
`bb harness release-train set <projectId> --required-status-sources app:github-actions,login:psycmos`. Isto não exige código novo. Só o dono grava este campo, o repo não o pode alterar.

## Alternativas refutadas
- Remover o aviso por completo: esconde recusas reais (comando diferente do dono).
- Comparar só `program`: um `args`/`timeoutMs` diferente seria silenciado.
- Ensaiar em `auto`: funde. A condição (a) exige provar as guardas sem fundir.
- Estado paralelo para o ensaio: `lastGuardResults` já alimenta o `status`, uma só fonte.

## Reversão
Reverter o commit. Sem migração nem estado persistente novo. `lastGuardResults` já existia. Para repor `requiredStatusSources`, voltar a correr o `set` com o valor anterior.

## Testes
`tests/release-train-schema.test.ts` (comandos iguais não avisam, diferentes avisam, precedência do dono) e `tests/release-train-bbp193-guards-retry-notice-status.test.ts` (propose com 3 guardas `ok` e remoto intocado; guarda falhada regista `failed` sem fundir).
