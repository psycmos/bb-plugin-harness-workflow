---
name: harness-workflow
description: Run the nine-phase Elefante–Peixe engineering workflow in BB.
---

# Harness Workflow

1. Intake. Agree on the outcome, authority and acceptance checks.
2. Shadow triage. Review the recommendation and any questions.
3. Before building. Read repository rules and verify the critical path.
4. Plan and wave contract. Sequence dependencies and assign paths.
5. Dispatch by wave. Give each worker an isolated worktree and a bounded task.
6. TDD. Record a failing check, pass it and refactor.
7. Independent cross-review. Ask eligible reviewers from different labs to review the diff blindly.
8. Verification. Run the acceptance checks on the integrated result and record the revision.
9. Retro. Pick one measurable workflow improvement.

The Elefante coordinates, reviews or integrates. The Peixe implements one bounded change. Use `bb harness status` and `bb harness doctor` to inspect the installation, `bb harness triage` for a recommendation, `bb harness plan validate` and `bb harness plan assign` for waves, `bb harness templates` to inspect teams, and `bb harness guard check` for a command dry run.

Before launching a wave, check context with `bb harness watchdog check` and inspect the policy with `bb harness watchdog status`. Use `bb harness dispatch dispatch.json` for a safe preview, then `--execute` from the parent thread. Both dispatch and plan assignment accept repeated `--exclude-provider a,b` flags. Use `bb harness compliance status` to inspect tracked dispatches and pending blind reviews, and `bb harness compliance review` to record verdicts. The `dispatch-wave` skill describes the dispatch and handover steps.

## Release Train

When several verified lots are ready, `bb harness release-train status` shows the mode and queue, `bb harness release-train set <projectId> --preset <preset>` applies a preset and `bb harness release-train metrics --json` reports deterministic savings. Modes are `off`, `propose` and `auto`; the UI setting wins and a repository file can only lower it. Never bisect external failures and never use `--force`.

Closing contract `programAcceptance`: a program closes only after its acceptance checks pass on the integrated result, with the revision recorded in the receipt.

## Side findings and the Attention inbox

Anything you notice outside the current focus follows the `side-findings` skill: fix in-scope blockers now, note cosmetic issues, record real out-of-scope bugs as durable BB Tasks, and escalate structural or product decisions without stopping independent work. Applying it never changes a wave's `ownedPaths`.

| Command | Result |
| --- | --- |
| `bb harness attention list` | Open findings and decisions, including the read-only `crew` `needsYou` mirror |
| `bb harness attention add` | Raise a finding or a decision with severity, evidence, options and a `--dedupe` key |
| `bb harness attention resolve <id> --option a` | Answer a decision or close a finding |

Delegation is always visible. Start background or parallel work with `bb thread spawn --parent-self` (or `bb crew`) so each task is a child thread in the BB sidebar. Never hide it in provider subagents, and enable `Disable provider subagents` on the Claude Code and Codex providers.
