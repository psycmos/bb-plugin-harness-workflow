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
