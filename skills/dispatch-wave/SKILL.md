---
name: dispatch-wave
description: Assign models and run independent work in isolated worktrees. Use when dispatching a wave or lot, when tasks need isolated checkouts, or when scheduling bounded parallel work.
---

# Dispatch Wave

Run `bb harness plan assign` for the validated wave and inspect the returned author, reviewer and lot assignments. Use repeatable `--exclude-provider a,b` flags to omit providers. Resolve capacity warnings and missing review labs before dispatch. Use the lowest limit imposed by the plan, available runtime slots and current capacity.

Start one worktree per task from the agreed base. Pass the task ID, owned paths, verification command and acceptance criteria. Collect the commit and check output, verify the actual diff against the assigned paths and send the lot for independent review. Start a dependent wave after its prerequisites are integrated.

## Visible parallel execution

Use `bb harness watchdog check --operation new-wave` before dispatch. If context blocks the wave, use the handover briefing to start from a fresh thread. Use `bb harness watchdog status` to inspect usage and thresholds.

Write a JSON manifest with a task key, request and unit list. Each code unit carries its ID, title, prompt, owned paths and verification command. Run `bb harness dispatch dispatch.json --json` to prepare, then inspect capacity, model and cross-lab warnings. Only add `--approved-by-owner` after receiving approval for a suspended request. Use `--override-context-limit` with a concrete reason if an authorised new wave must proceed above a blocking threshold.

Run `bb harness dispatch dispatch.json --execute` from the parent BB thread. Add `--coordinator` for Orchestrator → Coordinator → Units, or `--coordinator-thread <id>` to reuse an existing Coordinator. Dispatch records thread IDs for partial retries. Check `bb harness compliance status` for receipts and pending reviews. Record each verdict with `bb harness compliance review "$receipt_id" --unit "$unit_id" --verdict PASS --lab "$reviewer_lab"` after independent review. PASS archives the unit and the last PASS closes the Coordinator and remaining non-review units. Pass `--reviewer-thread <id>` so the reviewer thread is archived too. REWORK and CHURN archive the reviewer thread and the superseded build thread (`--keep-superseded` keeps the latter). Use `--no-archive` to opt out, `bb harness compliance close "$receipt_id"` for receipts without pending reviews, or `bb harness compliance archive "$receipt_id"` to close threads explicitly. Never hide parallel work in provider subagents, and enable `Disable provider subagents` on the Claude Code and Codex providers.

A worker that finds something outside its `ownedPaths` follows `side-findings`: it does not edit the file, and it reports the finding in `findings[]` or as a BB Task. A structural or product decision holds only the dependent branch. Independent units and waves keep running, and the decision is raised with `bb harness attention add --kind decision`.
