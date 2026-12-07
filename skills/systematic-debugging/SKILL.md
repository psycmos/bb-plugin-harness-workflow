---
name: systematic-debugging
description: Find the root cause with a deterministic reproduction and a regression check. Use when a test fails unexpectedly, when a fix did not work, or when a user reports a bug.
---

# Systematic Debugging

Capture the inputs, environment and exact failure. Reduce the reproduction to repeatable steps. Trace the failing path, test one hypothesis at a time and record evidence that confirms or rules it out.

Write a regression test that reproduces the failure. Correct the first point where behaviour departs from the expected invariant. Rerun the reproduction, the new test and nearby behaviour tests.

## Four phases

1. **Root-cause investigation.** Read the exact error and the code path it crosses. Reproduce it with one command and keep its output.
2. **Pattern analysis.** Find code that already does the same thing correctly and list the differences that could explain the failure.
3. **Hypothesis and test.** State one hypothesis, change one variable, rerun the same command. Keep the hypothesis only if the output confirms it.
4. **Implementation.** Write the regression test first and watch it fail. Then make the smallest change at the first point where behaviour departs from the invariant.

## Gate: no hypothesis before red

No hypothesis before a command that already failed red on this bug. If nothing has failed red yet, return to phase 1. Without a red command there is no phase 2 and no phase 3.

## What «tight» means

A reproduction is tight when it is fast, deterministic, asserts the exact symptom and runs without a human. A check that needs a person to look, or that passes for a different reason, is not tight.

## Three-fix rule

If three fixes have failed, stop. Do not try a fourth fix. Question the architecture: the design that lets this bug happen is the finding to report.
