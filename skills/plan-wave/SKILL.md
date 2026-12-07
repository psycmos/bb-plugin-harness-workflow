---
name: plan-wave
description: Write and validate a portable version 1 planContract for sequential waves. Use when planning multi-wave delivery, when splitting work into tiers, or before dispatching a plan.
---

# Plan Wave

Number waves consecutively from 1. Use unique task IDs and list dependencies in earlier waves. Give each task repo-relative paths with no overlap in its wave, including parent directories, and a real command that checks the change. Keep the wave within the parallel slot limit. Run `bb harness plan validate plan.md` and resolve errors before assignment.

```yaml
planContract:
  version: 1
  taskKey: EX-1
  profile: balanced
  maxParallelSlots: 1
  waves:
    - number: 1
      tasks:
        - id: update-parser
          title: Update parser
          tier: T1
          domain: parser
          dependsOn: []
          ownedPaths: [src/parser.ts, tests/parser.test.ts]
          verifyCmd: npm test -- tests/parser.test.ts
```
