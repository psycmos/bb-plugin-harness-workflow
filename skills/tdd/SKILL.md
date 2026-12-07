---
name: tdd
description: Build a change in small Red, Green and Refactor cycles. Use when building a feature or fixing a bug test-first, or when a plan mandates TDD.
---

# Tdd

1. Red. Add the smallest test that exercises the observable behaviour through its normal entry point. Run it and confirm the intended assertion fails.
2. Green. Implement the simplest correct change. Rerun the test and related cases. Check that cases executed and assertions still exercise the feature.
3. Refactor. Simplify names or structure while preserving behaviour. Rerun the same checks. Repeat for the next behaviour.
