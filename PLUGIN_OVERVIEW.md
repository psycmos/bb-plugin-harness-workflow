# Harness Workflow

Stop long-running multi-agent BB sessions from drifting, looping forever, or burning the wrong subscription quota. Harness Workflow puts **mechanical guardrails outside the LLM's context window** — standalone, zero-fork, and bilingual (**EN + PT**).

## What you get

- **Context Watchdog (2-tier progressive):** Automatically reads and tracks live thread token usage (`150k / 50%` soft handover warning, `300k / 75%` hard ceiling) with `progressive`, `advisory`, and `strict` policies. Never interrupts active `review`, `rework`, or `cleanup` turns; blocks only new waves at the ceiling unless an audited `--override-context-limit` is provided.
- **Rework CHURN Breaker (`max 3 rounds`):** Stops infinite review-patch loops mechanically after three executed rework rounds — even when an agent renames the unit ID across retries while touching the same `ownedPaths` — and escalates a 3-option decision card. Resolve it with option `c` to approve one audited override round.
- **Unified Multi-Lab Dispatch:** Checks context, triages the request, validates path ownership, enforces provider exclusions and reserves blind reviewers. `bb harness dispatch --coordinator` adds a Coordinator between the orchestrator and its units.
- **Compliance close:** `bb harness compliance review` archives passed units, reviewer threads and the Coordinator after the last PASS; `REWORK` and `CHURN` archive the reviewer and superseded build threads. `bb harness compliance archive` closes whole receipts.
- **Graph Studio:** `status` and `doctor` report the optional integration.
- **Live Team Templates:** The UI and `bb harness templates --json` recommend live coding models by lab, class, family, native provider, and release recency, with bundled defaults offline.
- **DRY-bypass audit:** Three consecutive dry receipts for one task raise a deduplicated alert about possible execution outside the dispatcher.
- **Attention & Decisions inbox with 1-Click Reply:** Side findings, CHURN escalations, and blockers surface as structured cards with Recommended options and a read-only mirror of `crew`. Clicking **Resolve** (or running `bb harness attention resolve`) automatically sends your answer back to the waiting thread (`--reply-thread` / `--reply-self`).
- **6-Pack Command Guard (`Advisory` to `Enforce`):** Protects filesystem, Git history, secrets, databases, runtime plugins, and harness discipline (raw `bb thread spawn`, sync `bb thread wait`, ad-hoc integrator sends) with sanitized audit previews.
- **15 curated MIT skills & full UI:** Portable workflow skills from intake and planning to TDD, cross-lab review, risky changes, retrospective, and `side-findings`, backed by a 4-tab sidebar panel, 31 typed RPC methods, and `bb harness` CLI.

## 30-second Quickstart

- Check live integrations, guard mode, and pool health: `bb harness status`
- Preview a multi-lab wave without touching a busy subscription: `bb harness dispatch wave.json --exclude-provider claude`
- Raise a decision that replies back to the current thread on click: `bb harness attention add --kind decision --title "Choose rollout" --option "a*:Pilot first" --option "b:Full rollout" --reply-self`
- Verify pending blind reviews and overrides: `bb harness compliance status`

## Works standalone, supercharges BB plugins

Zero forks and zero external telemetry. Works out of the box in standalone mode and automatically detects `crew`, `firstmate-crew`, `account-pool-balanced` / `account-pool`, and ACP providers when installed. Audit trails and attention messages are sanitized and bounded locally in BB plugin storage.

Read the [architecture guide (EN)](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/HOW-IT-WORKS.md), the [guia de arquitectura (PT)](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/HOW-IT-WORKS.pt.md), and the [security and portability defence](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/DEFESA.md).
