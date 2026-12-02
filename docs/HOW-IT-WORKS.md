# How Harness Workflow works

[Português](HOW-IT-WORKS.pt.md)

The Elefante–Peixe workflow gives coordination, review and integration to the Elefante roles. Each Peixe implements one bounded task in its own worktree. These guides describe the integrated release.

```mermaid
flowchart TD
  A[Intake] --> B[Shadow triage]
  B --> C[Before building]
  C --> D[Plan and wave contract]
  D --> E[Dispatch by wave]
  E --> F[TDD]
  F --> G[Independent cross-lab review]
  G --> H[Verification]
  H --> I[Retro]
```

## Plan contract and dispatch

The FirstMate turns agreed acceptance criteria into a version 1 `planContract`, read from YAML or a fenced YAML block in Markdown. Number waves from 1 and use unique task IDs. Dependencies point to earlier waves. Each task owns repository-relative files or directories, with no overlap between tasks in a wave. The wave must fit `maxParallelSlots`. Point `verifyCmd` at a check that exercises the change.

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

Use `bb harness plan validate` before `bb harness plan assign`. Use `--exclude-provider` to omit providers for the wave. Check runtime capacity, then prepare a dispatch. Verify the delivered diff against `ownedPaths` and rerun the checks on the integrated result.

## Model selection and independent review

The engine starts with the portable catalogue and merges model metadata discovered by BB. It ranks candidates by weighted quality minus weighted quota burn and a usage penalty. Profiles `economy`, `balanced` and `quality` set the weights. Usage is the highest reported value for the model, provider or lab. It penalizes candidates at 60% usage, reserves candidates at 80% for T3 and excludes candidates at 95%. Tier eligibility still applies to a template override.

| Tier | Work | Required reviewers |
| --- | --- | --- |
| T1 | Bounded, low-risk change | One eligible reviewer from a different lab |
| T2 | Structured change across components | One eligible reviewer from a different lab |
| T3 | Sensitive or potentially irreversible change | Two eligible reviewers from mutually distinct labs |

At lot level, exclude every author lab and use the highest tier in the wave. Unknown labs cannot prove independence. A shortage produces a warning. Resolve it before accepting the lot.

## Shadow Decider

The decider uses EN/PT request cues to recommend `direct`, `short_sequence`, `wave_lot`, `read_only` or `suspended`. It reports risk tier, confidence, and material questions. It does not run the recommended route.

| Veto | Typical trigger | Decision to resolve |
| --- | --- | --- |
| `configuration` | Changes to plugin, crew or guard settings | Approved scope and rollback |
| `reservedEffect` | Production publication, payments, or database migrations and destructive data changes | Authority, target and recovery point |
| `securitySensitive` | Credential handling or authentication change | Approved change and validation owner |
| Custom keyword | Local configured keyword matches | Applicable authorization |

Read-only requests suppress built-in vetoes when they do not disclose credentials. Custom keywords can suspend a read-only request.

## Context Watchdog

The default thresholds are 150,000 tokens or 50% for a soft alert and 300,000 tokens or 75% for a hard alert. Either threshold at a level is enough to trigger it. Progressive policy blocks new waves at the hard limit. Strict blocks new waves at either limit. Advisory warns at both levels. Review, rework and cleanup can continue with a warning.

Use `bb harness watchdog status`, `bb harness watchdog config` and `bb harness watchdog check`. The check uses the calling thread's latest snapshot when available. Supply `--thread` to choose another snapshot or set `--used-tokens` and `--window` to use explicit metrics. A block exits with status 2. The monitor receives context updates on hosts with SDK event subscriptions. Integrations can also report observations via `watchdog_report_context`.

## Unified Dispatch and Compliance Auditor

`bb harness dispatch dispatch.json` prepares a JSON manifest. It checks the Watchdog, owner approval for shadow triage vetoes and the owned paths of code units. It applies live model discovery, pool usage and eligible role overrides. Use repeatable `--exclude-provider a,b` to add to the exclusions in the manifest. Inspect prepared assignments and lot-review warnings before execution. A blocked dispatch exits with status 2.

With `--execute`, code units default to separate worktrees and read-only and artifact units default to personal workspaces. A unit can select an existing workspace. The plugin writes each generated prompt to a temporary file and records each confirmed child ID as it comes back from BB. Partial failures return the confirmed IDs and per-unit errors. Retrying the same prepared dispatch while its receipt is retained resumes units without a confirmed ID. A CLI timeout or invalid response can leave a child whose ID was never confirmed. Check the BB thread list before retrying that unit.

`bb harness compliance status` shows dispatch receipts, context exceptions, untracked children reported to the auditor, and pending blind reviews. Use `bb harness compliance review` to register a verdict. Only `PASS` from a different lab closes a pending review. `REWORK` and `CHURN` keep it open, but archive the reviewer thread (`--reviewer-thread`) and the superseded build thread unless `--keep-superseded` or `--no-archive` is passed. Configured context overrides applied by dispatch always generate an audit finding and an Attention item. Local storage retains up to 100 dispatch receipts and 200 findings within the BB KV value limit.

## Command Guard

The dry-run checker evaluates command text without executing it. In `advisory`, matches warn. After explicit opt-in, `enforce` blocks high and critical matches on guarded paths and warns on medium matches. Six packs are enabled by default.

| Pack | Examples of guarded effects |
| --- | --- |
| `destructive-fs` | Root-level recursive deletion and device formatting |
| `git-safety` | Force pushes to protected branches, indiscriminate staging and hard resets |
| `secrets-exfiltration` | Reading credentials or piping secrets to a remote destination |
| `database-irreversible` | Destructive or unbounded data changes |
| `plugin-runtime-safety` | Piping remote content into a shell or setting recursive world-writable permissions |
| `harness-discipline` | Direct thread dispatch that bypasses the workflow |

Warn and block events keep a bounded preview. The sanitizer masks recognized credentials in headers, assignments, arguments, URLs and known token formats, then truncates the preview.

## Optional integration detection

The adapter lists installed BB plugins and reports `crew`, `firstmate-crew` and `account-pool-balanced` as connected, disabled, unavailable or absent. It reads capacity from a running pool plugin and falls back to standalone capacity when the read fails. Provider model discovery runs independently when the runtime supports it. Plans, guard checks and skills use the bundled engine and require no forks.

## Attention & Decisions inbox

`bb harness attention list|add|resolve|clear` keeps findings and decisions visible in **Harness Workflow → Overview**. A *finding* records a bug, risk or debt with severity, evidence (`file:line`) and impact. A *decision* records a question with two or three options, the recommended one first, and the unit that waits for it. A `--dedupe` key prevents duplicates. Items that need you in an installed `crew` (`needsYou`) appear through a read-only mirror. Harness Workflow never writes to `crew`.

```sh
bb harness attention add --kind finding --severity high --task <KEY> --title "<issue>" --scope "<area>" --evidence "<file:line>" --detail "<impact and minimal fix>" --dedupe "<stable-key>"
bb harness attention add --kind decision --severity high --task <KEY> --title "<question>" --scope "<area>" --blocks "Only <unit> waits; independent work continues" --option "a*:Recommended" --option "b:Alternative" --detail "<trade-offs>" --dedupe "<stable-key>"
bb harness attention resolve <id> --option a
```

## The `side-findings` skill

The 15th skill applies a four-level matrix from distance, need, focus and risk.

| Level | Situation | Action |
| --- | --- | --- |
| 1 | In `ownedPaths` or a direct blocker | Fix now with a minimal test and report it |
| 2 | Out-of-scope, `sev 1–3` | Note only: one line, no edit |
| 3 | Out-of-scope real bug, security or debt, `sev 4–10` | Check duplicates, create a BB Task with evidence, raise attention if `sev 7+`, return to the task |
| 4 | Structural or product decision for the owner | Record options in a BB Task, raise a decision item, hold only the dependent unit |

A decision never stops independent units or waves. Only the branch that depends on it waits.

## Visible delegation

Start parallel or background work with `bb thread spawn --parent-self` (or `bb crew`). Each task becomes a child thread that is visible, trackable and auditable in the BB sidebar. Enable `Disable provider subagents` on the Claude Code and Codex providers so that all delegation goes through visible BB threads.
