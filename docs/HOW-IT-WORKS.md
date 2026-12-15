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

## Design summary

BB Harness Workflow is an autonomous, zero-fork, bilingual (EN + PT) multi-agent engineering workflow plugin for BB.

The nine-phase Elefante–Peixe workflow runs independent tasks in parallel, with exclusive path ownership and review by a laboratory independent of the authors. Shadow triage proposes a route before dispatch, and the command guard starts in advisory mode. Each wave carries verification commands so the integrator can check the resulting code against the same acceptance criteria.

## Features and integrations

### Standalone by Default, Enhanced Automatically

| Optional integration | When available | Standalone behaviour |
| --- | --- | --- |
| `crew` | Shows the installed crew integration and its health. | Plan and coordinate work with the built-in role guide and templates. |
| `firstmate-crew` | Shows whether the FirstMate integration is available. | Choose the FirstMate manually and use the intake skill. |
| `account-pool-balanced` | Supplies a read-only pool usage snapshot for capacity-aware assignment. | Use configured runtime capacity and catalogue scoring. |
| `graph-studio` | Shows how many custom graphs are available. | Reported as optional; nothing else changes. |
| Dynamic ACP providers | Add models discovered by the BB runtime to the catalogue. | Use the built-in catalogue and verify availability before dispatch. |

BB's plugin APIs provide the optional integration points. The engine, rules and skills ship with the plugin. Zero forks are required.

### Feature list

- Sidebar with four tabs — Overview (with the Attention & Decisions inbox), Team & Templates, Shadow Decider, and Capacity & Guard.
- `bb harness` CLI for planning, triage, templates, guard checks and diagnostics.
- Portable engine for validating wave contracts and assigning authors and independent reviewers.
- Team templates resolve to live coding models by lab, class, family, native provider and release recency. When no live coding models are known, the bundled templates remain unchanged. Equal assignment scores favour native providers and then newer releases.
- Six command guard rule packs with advisory defaults and explicit opt-in to enforce mode.
- **Context Watchdog** with live thread usage, configurable thresholds, handover briefings and a live view in Capacity & Guard.
- **Unified Dispatch** previews worker assignments and creates visible BB threads with `--execute`.
- **Compliance Auditor** records dispatches and exceptions and tracks pending independent reviews.
- **Attention & Decisions inbox** (`bb harness attention`) for findings and decisions that need a person, with a read-only mirror of `crew` items that need you.
- [15 curated MIT skills](../skills/) covering the engineering workflow from intake to retro, including `side-findings`.

## Dispatch and review

Save a manifest as `dispatch.json`. Code units need exclusive `ownedPaths` and a verification command.

```json
{
  "taskKey": "EX-42",
  "request": "Implement report formatting",
  "units": [
    {
      "id": "format",
      "title": "Format the report",
      "ownedPaths": ["src/format.ts"],
      "verifyCmd": "npm test -- tests/format.test.ts",
      "prompt": "Implement report formatting and run the focused tests."
    }
  ]
}
```

```sh
bb harness dispatch dispatch.json --json
bb harness dispatch dispatch.json --execute --coordinator
bb harness watchdog status
bb harness compliance status
bb harness compliance review "$receipt_id" --unit format --verdict PASS --lab "$reviewer_lab"
bb harness compliance archive "$receipt_id"
```

The first command prepares and stores a receipt. Review its assignments, prompts and warnings before executing. The Watchdog reads live usage for the current or specified `--thread` when either context metric is omitted. Explicit metrics take precedence, and observed snapshots are saved for `watchdog status`.

With `--coordinator`, execution creates an Orchestrator → Coordinator → Units tree. The receipt records the Coordinator before launching any units so a partial retry reuses it. Use `--coordinator-thread <id>` to attach follow-up units to an existing Coordinator. Previews never spawn threads.

Pass `--reviewer-thread <id>` to record the blind reviewer's thread. A `PASS` review archives its unit and that reviewer thread. When the last required review passes, the plugin also archives the Coordinator and any remaining non-review units on the receipt. A `REWORK` or `CHURN` verdict archives the reviewer thread and the build thread of that round, because the next rework round runs in a new thread. Add `--keep-superseded` to keep the build thread, or `--no-archive` to record the verdict without archiving. For receipts with no blind reviews pending, `compliance close <receiptId>` archives their threads in one serialized step and refuses while reviews are still pending, even if a `REWORK` is queued concurrently. Reviewer threads whose archive failed in an earlier round are kept on the unit and retried by later reviews, `archive` and `close`. Use `compliance archive <receiptId>` to explicitly archive all threads on the receipt, even without a PASS. Archive failures are reported without undoing the verdict.

Parallel wave assignments spread comparably scored workers across eligible providers and labs while reserving independent lot reviewers. An eligible worker override pins the worker. Three consecutive unexecuted receipts for the same task after its last execution raise a dry-bypass suspicion in Compliance and Attention. Add `--exclude-provider a,b` to dispatch or plan assignment to omit a comma-separated list of providers. The flag can be repeated. A suspended dispatch requires `--approved-by-owner` after owner approval. A justified `--override-context-limit` is recorded in the audit when it overrides a context block.

For `operationKind: "rework"`, dispatch checks retained receipts for the same task and matches the unit ID or overlapping `ownedPaths`. The fourth round is blocked by default with exit code 2 and a decision in the Attention inbox. Set the limit in Capacity & Guard or with `bb harness watchdog config --max-rework-rounds N` (1–10). For an exception, ask the owner to resolve the rework decision with option `c`, then retry with `--override-rework-limit "<reason>" --approval-id <id> --execute`. With no ID, dispatch looks up the matching decision. Execution consumes the approval and records its ID in the receipt. The gate checks the saved Attention decision. Access to resolve Attention items is governed by BB.

## Release Train (Output Batcher / Merge Queue)

The Release Train batches verified lots into one delivery instead of integrating each lot on its own. It is optional and standalone: with no configuration it stays `off`.

**Direct or Train?** Choose **Direct** for a single isolated lot, an urgent fix or a repository with no verification cost worth sharing. Choose the **Train** when several verified lots land close together and one integration check can cover them all.

**Presets (4):** `off`, `direct`, `streaming-train` and `propose-manual`. A preset only patches the mode, pause flag and integration strategy; every field stays editable afterwards.

**Modes (3):** `off` (never queues), `propose` (queues and proposes, a human confirms) and `auto` (queues and delivers). Precedence is fail-closed: the UI setting wins, and a repository file `.bb/release-train.json` can only keep the same mode or lower it (`off` < `propose` < `auto`), never raise it.

**Delivery executors (5, pluggable):** `deterministic-git` (default, works standalone), `ephemeral-integrator-thread`, `crew-member`, `graph-studio-flow` and `external-command`. The `crew` and `graph-studio` integrations are auto-discovered when installed; otherwise the default applies. External commands run without a shell and reject shell metacharacters, inline-eval flags and forced pushes.

**Streaming `train/<id>`:** lots join a rolling `train/<id>` branch as they are verified, so the window closes on size or age without waiting for the slowest lot.

**Risk isolation:** lots matching editable risk globs (for example migrations, credentials or release tooling) are delivered alone, or only with approval, according to the `t3Policy` setting.

**Bisection:** when the combined verification fails, the train bisects the lots in $O(\log n)$ steps (Bors style) to isolate the culprit and deliver the rest. External failures (network, quota, infrastructure) are never bisected; the train retries or parks instead.

**Post-release sync:** `sync-local --ff-only` fast-forwards the local checkout after a release. It never uses `--force`.

**Metrics:** `bb harness release-train metrics --json` reports deterministic savings (verification runs and integrations avoided) computed only from recorded receipts.

**Disk hygiene:** `diskPreemptiveCleanGb` triggers cleanup before free space runs out and `cleanExternalWorktreesOnIdle` removes idle external worktrees. Neither uses `--force`.

| Command | Result |
| --- | --- |
| `bb harness release-train status` | Mode, queue and open window |
| `bb harness release-train set <projectId> --preset <preset>` | Apply one of the 4 presets |
| `bb harness release-train metrics --json` | Deterministic savings |

Run `bb harness release-train --help` for the installed version's subcommands.

## CLI Quick Reference

| Command | Result |
| --- | --- |
| `bb harness status` | Runtime and integration status |
| `bb harness triage` | Shadow routing recommendation and vetoes |
| `bb harness plan validate` | Plan contract errors and warnings |
| `bb harness plan assign` | Authors and reviewers for a wave with optional `--exclude-provider` |
| `bb harness watchdog status\|config\|check` | Context usage, thresholds and operation checks |
| `bb harness dispatch` | Prepare a manifest or spawn its units with `--execute` |
| `bb harness compliance status\|review\|close\|archive` | Findings, receipts, blind review verdicts and thread archiving |
| `bb harness templates` | Team templates and role recommendations |
| `bb harness attention list\|add\|resolve\|clear` | Findings and decisions inbox |
| `bb harness guard check` | Command dry run and matched rules |
| `bb harness release-train status\|set\|metrics` | Release Train mode, presets and savings |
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

- Architecture guides in [English](HOW-IT-WORKS.md) and [Português](HOW-IT-WORKS.pt.md)
- [Plugin overview](../PLUGIN_OVERVIEW.md) and [security and portability](DEFESA.md)
- [MIT license](../LICENSE) and [third-party notices](../THIRD_PARTY_NOTICES.md)
