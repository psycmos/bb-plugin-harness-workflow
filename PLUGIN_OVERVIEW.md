# Harness Workflow

Harness Workflow is a standalone, zero-fork, bilingual (**EN + PT**) multi-agent engineering workflow plugin for BB. It validates wave plans, assigns authors and independent cross-lab reviewers, triages incoming requests in shadow mode, and evaluates potentially destructive commands with a sanitized audit trail. Optional integrations (`crew`, `firstmate-crew`, `account-pool-balanced`, and dynamic ACP providers) enhance runtime health, capacity, and model discovery automatically through standard BB APIs.

## Release surfaces

- **1 sidebar panel (`navPanel`):** Overview (with the Attention & Decisions inbox), Team & Templates (with bilingual role guide modals), Shadow Decider, and full-height Capacity & Guard.
- **29 typed RPC methods:** Zod-validated access to status, locale, team templates, wave planning, shadow triage, 6 Guard Rule Packs, attention, Watchdog, Dispatch and Compliance.
- **1 CLI command (`bb harness`):** `status`, `triage`, `plan validate`, `plan assign`, `watchdog status/config/check`, `dispatch`, `compliance status/review`, `templates`, `guard status|mode|check`, `attention list|add|resolve|clear`, `skills list`, and `doctor`.
- **1 declarative setting:** default interface language (`defaultLocale`, `en` or `pt`).
- **1 realtime channel:** `harness-changed` for live view refreshes across open panels.
- **15 curated MIT skills:** portable workflow guidance from intake and wave planning to TDD, cross-lab review, guardrails, retrospective, and `side-findings`.

## Context, dispatch and review

- **Context Watchdog** tracks token use, raises threshold alerts and drafts a handover. Progressive, advisory and strict policies are configurable in Capacity & Guard and through `bb harness watchdog`.
- **Unified Dispatch** uses `bb harness dispatch` to prepare a manifest against live capacity, triage and context. Apply repeatable `--exclude-provider` flags and review the assignments before spawning with `--execute`.
- **Compliance Auditor** keeps bounded receipts, records overrides and reports pending blind reviews through `bb harness compliance`.
- **Rework budget** blocks further rework after three executed rework rounds by default. Within a task, matching unit IDs or overlapping owned paths count. A block opens an Attention decision. `--max-rework-rounds` sets the limit, and `--override-rework-limit` requires an audited reason.

## Attention & Decisions inbox

- Findings and decisions that appear outside the current task are raised as visible items with severity, evidence, options and a dedupe key, instead of dying in a chat paragraph.
- A decision holds only the unit that depends on it. One-click Attention reply delivery sends the owner's answer to the waiting BB thread when they select **Resolve** or run `bb harness attention resolve`. Set the destination with `--reply-thread` or `--reply-self` when raising the item.
- Items waiting on you in an installed `crew` appear in the same inbox through a read-only mirror. Harness Workflow never changes crew state.
- The `side-findings` skill keeps delegated work visible in BB child threads. Enable `Disable provider subagents` on the Claude Code and Codex providers.

## Security and data

- Triage runs strictly in **shadow mode** and never mutates workspace state.
- The command guard defaults to **advisory mode** and requires explicit confirmation to enable `enforce` mode.
- Audit previews are bounded and sanitized before persistence in BB's local plugin storage, with zero external telemetry.
- Read the [architecture guide (EN)](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/HOW-IT-WORKS.md), the [guia de arquitectura (PT)](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/HOW-IT-WORKS.pt.md), and the [security and portability defence](https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/docs/DEFESA.md).
