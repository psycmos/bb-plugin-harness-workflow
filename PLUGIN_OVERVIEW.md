# Harness Workflow

Harness Workflow is a standalone EN/PT plugin for BB. It validates wave plans, ranks author and reviewer candidates, proposes routing in shadow mode, and evaluates potentially destructive commands. Optional integrations supply runtime health, capacity and discovered models through BB APIs.

## Integrated release surfaces

| Surface | Scope |
| --- | --- |
| 1 `navPanel` | Overview, Team & Templates, Shadow Decider, Capacity & Guard |
| 14 RPC methods | Typed access to status, configuration, planning, triage and guard operations |
| 1 CLI command | `bb harness` and its subcommands |
| 1 declarative setting | Default language (`defaultLocale`) |
| 1 realtime channel | Refresh signals for subscribed views |
| 14 MIT skills | Portable workflow guidance from intake to retrospective |

## Security and data

Triage recommends actions in shadow mode. The command guard defaults to advisory and requires explicit opt-in for enforcement. Audit events use a bounded, sanitized preview. The integrated plugin keeps its records in BB's local plugin storage and sends zero external telemetry. Optional capacity reads use the local plugin API. See the [security and portability defence](docs/DEFESA.md).
