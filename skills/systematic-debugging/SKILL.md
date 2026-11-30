---
name: systematic-debugging
description: Find the root cause with a deterministic reproduction and a regression check.
---

# Systematic Debugging

Capture the inputs, environment and exact failure. Reduce the reproduction to repeatable steps. Trace the failing path, test one hypothesis at a time and record evidence that confirms or rules it out.

Write a regression test that reproduces the failure. Correct the first point where behaviour departs from the expected invariant. Rerun the reproduction, the new test and nearby behaviour tests.
