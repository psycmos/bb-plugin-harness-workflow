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
| `graph-studio` | Shows how many custom graphs are available. | Reported as optional; nothing else changes. |
| Dynamic ACP providers | Add models discovered by the BB runtime to the catalogue. | Use the built-in catalogue and verify availability before dispatch. |

BB's plugin APIs provide the optional integration points. The engine, rules and skills ship with the plugin. Zero forks are required.

## Features

- Sidebar with four tabs — Overview (with the Attention & Decisions inbox), Team & Templates, Shadow Decider, and Capacity & Guard.
- `bb harness` CLI for planning, triage, templates, guard checks and diagnostics.
- Portable engine for validating wave contracts and assigning authors and independent reviewers.
- Team templates resolve to live coding models by lab, class, family, native provider and release recency. When no live coding models are known, the bundled templates remain unchanged. Equal assignment scores favour native providers and then newer releases.
- Six command guard rule packs with advisory defaults and explicit opt-in to enforce mode.
- **Context Watchdog** with live thread usage, configurable thresholds, handover briefings and a live view in Capacity & Guard.
- **Unified Dispatch** previews worker assignments and creates visible BB threads with `--execute`.
- **Compliance Auditor** records dispatches and exceptions and tracks pending independent reviews.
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
bb harness attention add --kind decision --severity high --task <KEY> --title "<question>" --scope "<area>" --blocks "Only <unit> waits; independent work continues" --option "a*:Recommended" --option "b:Alternative" --dedupe "<stable-key>" --reply-self
bb harness attention resolve <id> --option a
```

Use `--reply-self` from the waiting BB thread, or set a destination with `--reply-thread thread-lead-01` or the inbox's **Reply thread ID** field. Resolving saves the answer and sends it to the designated thread. The inbox and CLI show the delivery result.

Items that need you in an installed `crew` (`needsYou`) appear in the same inbox through a read-only mirror. For visible delegation, enable `Disable provider subagents` on the Claude Code and Codex providers and run Unified Dispatch from a parent BB thread.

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
| `bb harness plan assign` | Authors and reviewers for a wave with optional `--exclude-provider` |
| `bb harness watchdog status\|config\|check` | Context usage, thresholds and operation checks |
| `bb harness dispatch` | Prepare a manifest or spawn its units with `--execute` |
| `bb harness compliance status\|review\|close\|archive` | Findings, receipts, blind review verdicts and thread archiving |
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
bb plugin install git:https://github.com/psycmos/bb-plugin-harness-workflow.git@semver:^0.3.0
```
