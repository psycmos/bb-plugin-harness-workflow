---
name: side-findings
description: Decide in seconds what to do with any bug, tech debt, risk or decision you notice outside the current task focus. Use it automatically whenever you spot something out of scope or off-focus, before editing an unrelated file, before leaving a risk in chat, or before pausing work for a decision. Fix in-scope blockers now, note cosmetic issues, record real out-of-scope bugs as durable tasks with evidence, and escalate structural or product decisions as visible Attention items without stopping independent work. Delegate background investigation through visible BB child threads only.
---

# Side Findings

While working on one task you will keep noticing other things: a bug in a neighbouring module, a missing test, a risky default, an architectural fork that needs the owner. This skill decides, in seconds, what to do with each one so that you neither lose focus nor let an important problem die inside the conversation.

## Guiding principle: Distance × Need × Focus × Risk

Ask four quick questions about every finding.

- **Distance.** Is the code inside the task's `ownedPaths`, or somewhere else?
- **Need.** Does the current task fail, or cannot be verified, without it? A direct blocker is never "out of scope".
- **Focus.** Would touching it add unrelated changes to the current diff, review and verification?
- **Risk.** How severe is it (1–10) and who is hurt if nobody ever hears about it?

Short distance or high need means fix it. Long distance and low risk means a single note. Long distance and real risk means a durable record, then back to work. Anything that needs the owner to choose means an explicit decision, with only the dependent branch waiting.

## Decision matrix

| Level | Situation | Action | What you do |
| --- | --- | --- | --- |
| 1 | In-scope (`ownedPaths`) or a direct blocker for the current task | **Fix now** | Fix it directly, add the smallest test that proves it, and mention it in the summary. |
| 2 | Out-of-scope, low severity (`sev 1–3`, cosmetic or minor polish) | **Note only** | Do not edit outside the focus. Leave one concise line in the final notes. Do not pollute the tracker. |
| 3 | Out-of-scope real bug, security issue or tech debt (`sev 4–10`), no product decision needed | **Record and stay focused** | Create a durable record, raise attention if severe, and return to the main task immediately. |
| 4 | Structural, architectural or product decision that needs the owner (`C3`) | **Isolate, escalate and keep parallel work moving** | Record the decision with options, raise a visible decision item, hold only the dependent unit. |

### Level 1 — Fix now

- The file is inside your `ownedPaths`, or the task cannot pass its acceptance check without the change.
- Make the smallest fix, add or extend one test that fails before and passes after, and report it in your summary.
- If the fix would need a file outside `ownedPaths`, it is not level 1. Treat it as a blocker: record it (level 3 or 4) and report the task as blocked on that unit instead of editing the file.

### Level 2 — Note only

- Typos in unrelated comments, naming nits, formatting, small cosmetic polish.
- Do not edit and do not create a task. Write one line in the final notes: `path:line — what and why it is minor`.
- If the same note keeps appearing across tasks, that is a signal to promote it to level 3.

### Level 3 — Record and stay focused

1. Never mix changes outside `ownedPaths` into the current diff.
2. Check for duplicates first:
   ```sh
   bb tasks list
   bb harness attention list
   ```
3. Create a durable BB Task with evidence (`file:line`), impact and a minimal acceptance criterion:
   ```sh
   bb tasks create --title "<concise issue>" --priority medium --description "Evidence: <file:line>. Impact: <who or what is hurt>. Done when: <minimal check>."
   ```
   If you are inside a structured wave, report it in the `findings[]` of your result instead and let the coordinator harvest it.
4. If it is `sev 7+` or security related, also raise a visible attention item in the Harness panel:
   ```sh
   bb harness attention add --kind finding --severity high --task <KEY> --title "<concise issue>" --scope "<area>" --evidence "<file:line>" --detail "<impact and minimal fix>" --dedupe "<stable-key>"
   ```
5. Go straight back to the main task.

### Level 4 — Isolate, escalate and keep parallel work moving

**Golden rule: never stop the whole project.** Only the branch or task that directly depends on the decision is held. Every other task and every independent wave keeps running normally.

1. Record the decision durably in a BB Task (label `decision`, `--priority high`) with two or three concrete options, the recommended one first as `(a) Recommended`, the trade-offs, and the list of units that depend on it.
2. Raise an interactive item in **Harness Workflow → Overview**:
   ```sh
   bb harness attention add --kind decision --severity high --task <KEY> --title "<decision question>" --scope "<area>" --blocks "Only <dependent unit> waits; independent work continues" --option "a*:Recommended option" --option "b:Alternative option" --detail "<context and trade-offs>" --dedupe "<stable-key>" --reply-self
   ```
   Use `--reply-self` from the waiting BB thread or `--reply-thread thread-lead-01` to identify a specific destination. Resolving sends the saved answer to that thread.
3. Move on to the next independent unit. Park only the dependent one, with cause, owner and trigger written in the Task.
4. The owner sees the question in one panel and answers with one click, or from the CLI:
   ```sh
   bb harness attention resolve <id> --option a
   ```
5. When it is resolved, resume the parked unit with the chosen option.

## Delegation is always visible (zero hidden subagents)

When a finding or an investigation needs parallel or background execution, never hide it inside the provider's internal subagents, which nobody can follow or audit.

- Delegate with **`bb thread spawn --parent-self`** (or `bb crew`). Each background task then appears as a visible, trackable, auditable child thread in the BB sidebar.
- Give each child one bounded task, its own worktree, its `ownedPaths` and a verification command.
- In BB, enable `Disable provider subagents` on the Claude Code and Codex providers so that 100% of delegation goes through visible BB threads.

## Anti-patterns

1. "I'll just quickly fix this file outside `ownedPaths`." It breaks path ownership, review and rollback. Record it instead.
2. Leaving a risk or a decision only in a conversation paragraph. It will be gone at the next compaction. Make it a Task, and an attention item when severe.
3. Stopping the whole team for a local decision. Hold only the dependent unit.
4. Creating five tasks for the same problem. Search first and always pass a stable `--dedupe` key.
5. Hiding background investigation in invisible provider subagents. Use `bb thread spawn --parent-self`.

## Quick checklist

- [ ] Is it inside `ownedPaths` or a direct blocker? Fix it now with a minimal test.
- [ ] Is it cosmetic (`sev 1–3`)? One note line, no edit.
- [ ] Is it a real bug or debt (`sev 4–10`)? Check duplicates, create a Task with `file:line`, raise attention if `sev 7+` or security, then return.
- [ ] Does it need the owner? Task plus decision attention item with options, hold only the dependent unit.
- [ ] Did I delegate anything? It went through `bb thread spawn --parent-self`.
