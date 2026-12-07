---
name: risky-changes
description: Prepare a defence and recoverable rollout for T3 or irreversible changes. Use when a mistake could affect customers, when touching billing or stored data, or before shipping a risky default.
---

# Risky Changes

Write a defence that states what can fail, who or what is affected, alternatives, rollback limits and the owner of the decision. Record a verified recovery point and the steps to restore it. Rehearse against a representative safe target and run `bb harness guard check` on the intended command without executing it.

Require explicit authorization covering the exact target and effect, plus the required independent review. Verify the target and recovery point immediately before execution. Check the acceptance criteria after execution and invoke recovery if a stop condition is reached.
