---
name: dispatch-wave
description: Assign models and run independent work in isolated worktrees.
---

# Dispatch Wave

Run `bb harness plan assign` for the validated wave and inspect the returned author, reviewer and lot assignments. Resolve capacity warnings and missing review labs before dispatch. Use the lowest limit imposed by the plan, available runtime slots and current capacity.

Start one worktree per task from the agreed base. Pass the task ID, owned paths, verification command and acceptance criteria. Collect the commit and check output, verify the actual diff against the assigned paths and send the lot for independent review. Start a dependent wave after its prerequisites are integrated.
