---
name: tdd
description: Build a change in small Red, Green and Refactor cycles. Use when building a feature or fixing a bug test-first, or when a plan mandates TDD.
---

# Tdd

1. Red. Add the smallest test that exercises the observable behaviour through its normal entry point. Run it and confirm the intended assertion fails.
2. Green. Implement the simplest correct change. Rerun the test and related cases. Check that cases executed and assertions still exercise the feature.
3. Refactor. Simplify names or structure while preserving behaviour. Rerun the same checks. Repeat for the next behaviour.

## Vertical slices

Work in vertical slices, not in layers. Each slice is one behaviour test, then the minimal implementation that makes it pass, then repeat. Do not write every test first and the code afterwards.

## Public seams

Test through public seams: the functions, routes or interfaces a caller uses. Never test internal details. A good test still passes after the internals are rewritten, and reads as a specification.

## Anti-patterns

- Implementation-coupled tests: they mock internal collaborators or assert private methods.
- Tautological tests: the assertion recomputes the production formula, so it can never fail. Use an expected value from the specification or a literal example.
- Horizontal slicing: writing all the tests for a layer before any behaviour works.

## Never weaken a test

Never delete, skip or widen a test to get green. A failing test is a signal: fix the code, or stop and report the conflict.
