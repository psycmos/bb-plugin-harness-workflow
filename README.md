# BB Harness Workflow

BB Harness Workflow is an autonomous, zero-fork, bilingual (EN + PT) multi-agent engineering workflow plugin for BB.

## Why Harness Workflow?

The nine-phase Elefante–Peixe workflow runs independent tasks in parallel, with exclusive path ownership and review by a laboratory independent of the authors. Shadow triage proposes a route before dispatch, and the command guard starts in advisory mode. Each wave carries verification commands so the integrator can check the resulting code against the same acceptance criteria.

## Standalone by Default, Enhanced Automatically

| Optional integration | When available | Standalone behaviour |
| --- | --- | --- |
| `crew` | Shows the installed crew integration and its health. | Plan and coordinate work with the built-in role guide and templates. |
| `firstmate-crew` | Shows whether the FirstMate integration is available. | Choose the FirstMate manually and use the intake skill. |
| `account-pool-balanced` | Supplies a read-only pool usage snapshot for capacity-aware assignment. | Use configured runtime capacity and catalogue scoring. |
| Dynamic ACP providers | Add models discovered by the BB runtime to the catalogue. | Use the built-in catalogue and verify availability before dispatch. |

BB's plugin APIs provide the optional integration points. The engine, rules and skills ship with the plugin. Zero forks are required.

## Features

- Sidebar with four tabs — Overview (with the Attention & Decisions inbox), Team & Templates, Shadow Decider, and Capacity & Guard.
- `bb harness` CLI for planning, triage, templates, guard checks and diagnostics.
- Portable engine for validating wave contracts and assigning authors and independent reviewers.
- Command guard with advisory defaults and explicit opt-in to enforce mode.
- **Attention & Decisions inbox** (`bb harness attention`) for findings and decisions that need a person, with a read-only mirror of `crew` items that need you.
- [15 curated MIT skills](skills/) covering the engineering workflow from intake to retro, including `side-findings`.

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
bb harness attention add --kind decision --severity high --task <KEY> --title "<question>" --scope "<area>" --blocks "Only <unit> waits; independent work continues" --option "a*:Recommended" --option "b:Alternative" --dedupe "<stable-key>"
bb harness attention resolve <id> --option a
```

Items that need you in an installed `crew` (`needsYou`) appear in the same inbox through a read-only mirror. For fully visible delegation, enable `Disable provider subagents` on the Claude Code and Codex providers and start background work with `bb thread spawn --parent-self`. Every task then appears as a child thread in the BB sidebar.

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

## CLI Quick Reference

| Command | Result |
| --- | --- |
| `bb harness status` | Runtime and integration status |
| `bb harness triage` | Shadow routing recommendation and vetoes |
| `bb harness plan validate` | Plan contract errors and warnings |
| `bb harness plan assign` | Authors and reviewers for a wave |
| `bb harness templates` | Team templates and role recommendations |
| `bb harness attention list\|add\|resolve\|clear` | Findings and decisions inbox |
| `bb harness guard check` | Command dry run and matched rules |
| `bb harness doctor` | Installation diagnostics and integration health |

Run `bb harness --help` for the installed version's command arguments.

## Development & Verification

```sh
npm test
npm run typecheck
npm run check:leaks
bb plugin build .
```

The zero-leak check exits with status 1 on any match or scan failure. Resolve all findings before distribution.

- Architecture guides in [English](docs/HOW-IT-WORKS.md) and [Português](docs/HOW-IT-WORKS.pt.md)
- [Plugin overview](PLUGIN_OVERVIEW.md) and [security and portability](docs/DEFESA.md)
- [MIT license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md)

## Publishing

Before tagging a release or submitting to `bb-community`, run `bb plugin build .` followed by `node scripts/check-zero-leaks.mjs --include-dist` to scan both source and packaged build output.

```sh
bb plugin install git:https://github.com/psycmos/bb-plugin-harness-workflow.git@semver:^0.2.0
```
