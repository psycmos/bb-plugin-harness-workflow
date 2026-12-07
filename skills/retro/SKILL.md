---
name: retro
description: Finish delivery with a short evidence-based retrospective. Use when the user asks for a retro, after a delivery that hit friction, or when the same mistake repeats. Never run it on a schedule.
---

# Retro

Record what worked using one concrete example. Measure the largest friction using a count or elapsed time. Choose one improvement with an owner and a way to tell at the next delivery whether it helped.

## Where to look

Search these five places for the cause of the friction. Each one names when it is the right place to look.

- **Navigation:** the files and commands people had to hunt for. Use when the delivery spent time finding where things live.
- **Automatic checks:** read the repository's own verify command first, then the checks it runs. Use when a mistake reached review that a check could have caught. A check that exists but is off or broken is the finding, not a reason to skip it.
- **Code patterns:** conventions a reviewer had to repeat by hand. Use when the same comment appears on more than one change.
- **Guidance instructions (`AGENTS.md`):** rules that only live in prose. Use when a rule was broken although someone wrote it down; it should probably be a check.
- **Missing information:** facts the agent had to ask for or guess. Use when work stopped or drifted for lack of context.

## Rules for the fix

- A mechanical violation becomes a deterministic check. Judgment stays a review rule.
- A repository without a command guard or checks is itself a finding. Record it, even when this delivery did not hit it.
