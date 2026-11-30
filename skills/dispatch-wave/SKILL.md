---
name: dispatch-wave
description: Assign models and run independent work in isolated worktrees.
---

# Dispatch Wave

Run `bb harness plan assign` for the validated wave and inspect the returned author, reviewer and lot assignments. Resolve capacity warnings and missing review labs before dispatch. Use the lowest limit imposed by the plan, available runtime slots and current capacity.

Start one worktree per task from the agreed base. Pass the task ID, owned paths, verification command and acceptance criteria. Collect the commit and check output, verify the actual diff against the assigned paths and send the lot for independent review. Start a dependent wave after its prerequisites are integrated.

## Visible parallel execution

Run every parallel task with `bb thread spawn --parent-self`, so each worker is a visible, trackable child thread in BB. Never hide parallel work in provider subagents, and enable `Disable provider subagents` on the Claude Code and Codex providers.

A worker that finds something outside its `ownedPaths` follows `side-findings`: it does not edit the file, and it reports the finding in `findings[]` or as a BB Task. A structural or product decision holds only the dependent branch. Independent units and waves keep running, and the decision is raised with `bb harness attention add --kind decision`.
