---
name: before-building
description: Surface the consequential choices hidden in a proposed build before any code. Use when the user proposes a feature or refactor, when a plan is about to start, or before a risky change. Do not invoke it on your own.
---

# Before Building

- Read the current instructions and follow the normal entry point through to the affected state.
- Record permissions, scope, dependencies and invariants. Include existing data and retries where relevant.
- Identify the critical path and any checks that require a live integration.
- Write an observable acceptance criterion for each intended change and name the command or evidence that verifies it.
