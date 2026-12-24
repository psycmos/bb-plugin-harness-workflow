# BB Harness Workflow

BB Harness Workflow keeps long multi-agent sessions in BB under control. It is a bilingual (EN + PT), zero-fork plugin: standalone by default, and it uses other BB plugins when they are installed.

## Why it exists

Long multi-agent sessions fail in four predictable ways. The plugin answers each one with a mechanical check, outside the agent's context window:

- **The agent drifts off the task.** Each unit owns exclusive `ownedPaths`, and every wave is checked against its contract before dispatch.
- **It gets stuck in a loop.** The Rework CHURN breaker stops a fourth review-patch round unless the owner approves it.
- **It burns the wrong account's quota.** Dispatch is capacity-aware and honours `--exclude-provider`, and the Context Watchdog warns before a thread runs out of room.
- **It hides work inside subagents you cannot see.** Each unit runs as a visible BB thread, and the Compliance Auditor records every dispatch.

## In 60 seconds

```sh
bb plugin install harness-workflow@bb-community
bb plugin config harness-workflow
bb harness status
```

You should see the plugin in BB's plugin list, a **Harness Workflow** entry in the sidebar, and a status report with the runtime and the optional integrations. Standalone is a normal result when `crew` or the account pool is not installed.

## It's working if

- `bb harness status` answers without errors and shows the guard mode, which starts in advisory.
- The sidebar shows four tabs: Overview, Team & Templates, Shadow Decider and Capacity & Guard.
- `bb harness dispatch <file> --json` prints assignments and warnings and spawns no threads.
- `bb harness compliance status` lists pending blind reviews, and it is empty on a fresh install.
- The install reports 15 skills, 6 command guard rule packs, 4 tabs and 33 typed RPC methods.

## What you get

- Sidebar with four tabs, and a `bb harness` CLI for planning, triage, templates, guard checks and diagnostics.
- Unified dispatch with blind lab reviews, a Context Watchdog and a Rework CHURN breaker.
- An Attention & Decisions inbox for findings and decisions that need a person.
- 15 curated MIT skills, from intake to retro.

The full feature list, the optional integrations and the architecture are in the guides: [English](docs/HOW-IT-WORKS.md) and [Português](docs/HOW-IT-WORKS.pt.md).

## Attention & Decisions inbox and `side-findings`

The 15th skill, `side-findings`, decides in seconds what to do with anything noticed outside the current focus. Four levels apply:

| Level | Situation | Action |
| --- | --- | --- |
| 1 | In `ownedPaths` or a direct blocker | Fix now with a minimal test |
| 2 | Out-of-scope, `sev 1–3` | One note line, no edit |
| 3 | Out-of-scope real bug or debt, `sev 4–10` | Record a BB Task with evidence, raise attention if `sev 7+`, stay focused |
| 4 | Structural or product decision | Record options, raise a decision item, hold only the dependent unit |

```sh
bb harness attention list
bb harness attention add --kind decision --severity high --task <KEY> --title "<question>" --scope "<area>" --blocks "Only <unit> waits; independent work continues" --option "a*:Recommended" --option "b:Alternative" --dedupe "<stable-key>" --reply-self
bb harness attention resolve <id> --option a
```

Use `--reply-self` from the waiting BB thread, or set a destination with `--reply-thread thread-lead-01` or the inbox's **Reply thread ID** field. Resolving saves the answer and sends it to the designated thread. The inbox and CLI show the delivery result.

Items that need you in an installed `crew` (`needsYou`) appear in the same inbox through a read-only mirror. For visible delegation, enable `Disable provider subagents` on the Claude Code and Codex providers and run Unified Dispatch from a parent BB thread.

## Dispatch and review

Manifests, receipts, the review and archive commands, and the rework rules are described in the guides: [How it works (EN)](docs/HOW-IT-WORKS.md#dispatch-and-review) and [Como funciona (PT)](docs/HOW-IT-WORKS.pt.md#despacho-e-revisão).

## Release Train

Batch verified lots into one delivery with `bb harness release-train ...` (modes `off`/`propose`/`auto`, 4 presets, 5 pluggable delivery executors). Details: [How it works](docs/HOW-IT-WORKS.md#release-train-output-batcher--merge-queue) and [Como funciona](docs/HOW-IT-WORKS.pt.md).

| Command | Result |
| --- | --- |
| `bb harness release-train status` | Mode, queue and open window |
| `bb harness release-train set <projectId> --preset <preset>` | Apply a preset (`off`, `direct`, `streaming-train`, `propose-manual`) |
| `bb harness release-train metrics --json` | Deterministic savings |

The Overview tab shows the `ReleaseTrainCard`; the Parameters tab holds `ReleaseTrainSettings`.

## Installation

Once the release appears in BB Community, install it and inspect its settings.

```sh
bb plugin install harness-workflow@bb-community
bb plugin config harness-workflow
```

For local development, run these commands from a checkout with the integrated sidebar, backend and icon.

```sh
npm ci
bb plugin build .
bb plugin install .
bb plugin config harness-workflow
```

## Development

The CLI reference and the development commands are in the guides: [How it works (EN)](docs/HOW-IT-WORKS.md#cli-quick-reference) and [Como funciona (PT)](docs/HOW-IT-WORKS.pt.md#referência-rápida-da-cli).

## Publishing

Before tagging a release or submitting to `bb-community`, run `bb plugin build .` followed by `node scripts/check-zero-leaks.mjs --include-dist` to scan both source and packaged build output.

```sh
bb plugin install git:https://github.com/psycmos/bb-plugin-harness-workflow.git@semver:^0.3.0
```

## Glossary and guides

- [GLOSSARY.md](GLOSSARY.md): plain-language terms and their internal names.
- [Architecture guide (EN)](docs/HOW-IT-WORKS.md) and [Guia de arquitectura (PT)](docs/HOW-IT-WORKS.pt.md).
- [Plugin overview](PLUGIN_OVERVIEW.md) and [security and portability](docs/DEFESA.md).
- [MIT license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).

## Pré-visualização

Ver a barra lateral fora do BB, com dados gravados, num worktree que não seja o do plugin instalado (o `--css` recusa a pasta instalada).

```sh
node scripts/preview.mjs --css   # gera dist/app.css a partir do código do worktree
npm run preview:gravar           # grava os cenários em preview/dados/ (um JSON por cenário)
npm run preview                  # serve a página em http://localhost:<porta>
```

Para capturas sem browser aberto: `npm run preview:capturar -- --cenario reserva-80 --separador team --viewport grande [--variante <a|b|c|d>] --zona <ficha|cascata|pagina> --tema <dark|light> --out docs/preview-opcoes`. As opções de desenho capturadas e os seus `sha256` estão em [docs/preview-opcoes.md](docs/preview-opcoes.md).

Parâmetros em `preview/preview.config.json`:

| Chave | Para que serve |
| --- | --- |
| `porta` | Porta local do `npm run preview` |
| `viewports` | Larguras e alturas com nome (`desktop`, `movel`, `grande`) |
| `playwrightDir`, `chromiumPath` | Onde estão o Playwright e o Chromium; sobrepõem-se com `PREVIEW_PLAYWRIGHT_DIR` e `PREVIEW_CHROMIUM` (`variaveisAmbiente`) |
| `capturas` | Pasta por omissão, `limiteDiferencaPixeis` do `--comparar`, `destinosPermitidos` do `--out` e selectores de cada `zonas` |
| `dados.dir` | Pasta dos cenários gravados |
| `cenarios` | Cenários disponíveis (por exemplo `normal` e `reserva-80`) |
| `gravacao` | Relógio, host, idioma e amostra de capacidade fixos usados pelo `preview:gravar` |
| `metodosLeitura`, `metodosEscrita` | Métodos RPC gravados e métodos de escrita recusados |
| `folhaBaseHost` | Folha de estilos base do host e fontes usadas para a página parecer a do BB |

O que o shim não faz:

- **Escritas:** todos os métodos em `metodosEscrita` falham com «Pré-visualização: gravações desligadas»; nada é gravado e nenhum dado é inventado (um pedido sem gravação falha com mensagem).
- **Tempo real:** `useRealtime` não recebe eventos; a página mostra só o instante gravado, sem actualizações.
