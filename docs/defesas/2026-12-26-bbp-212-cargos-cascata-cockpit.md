# BBP-212 · Cargos, substitutos e rota do revisor

Equipa & Templates usa a revisão e a gravação já existentes de `harness:team`. O modelo escolhido para cada cargo fica em `roleOverrides.director` ou `roleOverrides.planner`. O modelo para Director diz respeito à sucessão. O Director actual é identificado pela Task. Cada cargo começa sem modelo ou posições escolhidas pelo dono. O editor usa o catálogo validado e os controlos de ordem e activação existentes. Gravar ou limpar substitutos preserva as listas de revisor principal, executor e reserva. A API recusa um substituto que conste na lista principal, mesmo desligado. O editor só oferece modelos fora dessa lista.

Na saída de `bb harness templates --json`, `cascades.director` e `cascades.planner` são listas ordenadas de entradas com `modelId`, `enabled` e opções da posição. `cascades.reviewerSubstitutes` contém só os IDs dos substitutos activos, na ordem escolhida. O harness em `bd459254` resolve o Planeador por `planear.papel` (actualmente `revisor`) através de `wave-selector.mjs papel`. Para consumir a nova política, esse percurso precisa de ler `cascades.planner`. A ponte em `templates-bridge.mjs` normaliza as três listas antigas e ainda descarta `cascades.reviewerSubstitutes` antes de chegar a `resolveOwnerPolicy`. A escolha de sucessor do Director precisa de consumir `cascades.director`.

O Cockpit e `bb harness waves` lêem Graph Studio para localizar as ondas. O leitor usa os artefactos de execução sob a raiz local `handoffs`, confere o hash do plano antes de procurar a Task e confere o ID e o hash do input antes de mostrar a rota da geração gravada. Para uma onda nativa, usa a cópia da geração que o Graph Studio vinculou à execução. Os tectos de leitura ficam em `wave-details.config.json`. O limite do estado cobre os artefactos grandes observados em `handoffs`. Sem artefacto acessível ou rota registada, o Cockpit apresenta essa ausência. A ligação ao Director usa a navegação de threads do SDK. Calcular outra rota no plugin duplicaria a selecção do harness e poderia apresentar uma decisão diferente da executada.

Reversão pelo commit do lote. Se houve edições, conservar a configuração de equipa antes de repor a versão anterior. A versão anterior considera inválida uma cascata guardada com qualquer uma das chaves novas. Antes de reverter e recarregar a versão anterior, correr os três comandos na versão W2. As chaves vazias são omitidas na gravação.

```bash
bb harness templates cascade substitutes --set ""
bb harness templates cascade director --set ""
bb harness templates cascade planner --set ""
```

## Verificação

`bb harness templates --json` mostra os dois cargos em `roleGuide` e as três listas novas em `cascades`. As listas vazias indicam que ainda não houve escolhas. `bb harness waves --json` lê as ondas activas e devolve o Director e a rota gravada, quando disponíveis. `bb harness waves --run <id> --json` usa o mesmo leitor para confirmar uma onda concreta.

```bash
fluxo="${HARNESS_ROOT:?Indique a raiz do harness}/locais/fluxo"
mapfile -t ficheiros < <(rg -l 'server"|src/cli|engine(/(cascade|model-catalog|catalog-data|types|wave-selector))?["\x27]|ui/(CockpitTab|shared|CascadeEditor|TeamTemplatesTab)|server\.ts|preview.config.json|sdk-shim|wave-details' tests --sort path)
"$fluxo/pesado" node "$fluxo/testes/correr-com-guarda.mjs" -- npm test -- --maxWorkers=2 "${ficheiros[@]}"
"$fluxo/pesado" npm run typecheck
```
