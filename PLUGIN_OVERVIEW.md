# Harness Workflow

Harness Workflow is a standalone, zero-fork, bilingual (**EN + PT**) multi-agent engineering workflow plugin for BB. It validates wave plans, assigns authors and independent cross-lab reviewers, triages incoming requests in shadow mode, and evaluates potentially destructive commands with a sanitized audit trail. Optional integrations (`crew`, `firstmate-crew`, `account-pool-balanced`, and dynamic ACP providers) enhance runtime health, capacity, and model discovery automatically through standard BB APIs.

## Release surfaces

- **1 sidebar panel (`navPanel`):** Overview, Team & Templates (with bilingual role guide modals), Shadow Decider, and full-height Capacity & Guard.
- **14 typed RPC methods:** Zod-validated access to status, locale, team templates, wave planning, shadow triage, and guard rules.
- **1 CLI command (`bb harness`):** `status`, `triage`, `plan validate`, `plan assign`, `templates`, `guard status|mode|check`, `skills list`, and `doctor`.
- **1 declarative setting:** default interface language (`defaultLocale`, `en` or `pt`).
- **1 realtime channel:** `harness-changed` for live view refreshes across open panels.
- **14 curated MIT skills:** portable workflow guidance from intake and wave planning to TDD, cross-lab review, guardrails, and retrospective.

## Security and data

- Triage runs strictly in **shadow mode** and never mutates workspace state.
- The command guard defaults to **advisory mode** and requires explicit confirmation to enable `enforce` mode.
- Audit previews are bounded and sanitized before persistence in BB's local plugin storage, with zero external telemetry.
- Read the [architecture guide (EN)](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/HOW-IT-WORKS.md), the [guia de arquitectura (PT)](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/HOW-IT-WORKS.pt.md), and the [security and portability defence](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/DEFESA.md).
