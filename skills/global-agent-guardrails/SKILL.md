---
name: global-agent-guardrails
description: Check shell commands using portable safeguards before execution. Use when a command is blocked, when reviewing dangerous patterns, or when tuning block rules.
---

# Global Agent Guardrails

Stage explicit paths. Avoid broad staging such as `git add -A` and `git add .`. Keep credentials and dotenv contents out of output and commits. Check the target, recovery plan and authorization before destructive commands.

Run `bb harness guard check` with the proposed command as a quoted argument for a dry run. The default advisory mode warns on matches. Explicitly opt into enforce mode to block high and critical matches on guarded execution paths. Follow the reported remediation and rerun the check after changing the command.
