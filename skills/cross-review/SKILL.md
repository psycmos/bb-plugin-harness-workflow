---
name: cross-review
description: Review a lot blindly with independent labs and a bounded correction cycle. Use when a lot or wave is ready for review, when all fish have reported receipts, or before a merge gate.
---

# Cross Review

Send the reviewer the diff, acceptance criteria and verification evidence before sharing author conclusions. Check `reviewer.lab !== author.lab` across every author in the lot. Assign one independent reviewer for T1/T2 and two from mutually distinct labs for T3.

Label each finding C1 (blocks acceptance), C2 (important follow-up) or C3 (minor improvement). Include the affected path, evidence and a way to verify the correction. Resolve and recheck all C1 findings within three rounds. Escalate unresolved blockers or missing eligible reviewers at that point.

## Keep findings alive

Do not leave a finding only in the review text. Follow `side-findings` for anything outside the lot's scope. Record each relevant C2 finding as a durable BB Task with its path and evidence. Raise it with `bb harness attention add --kind finding` when it is severe. Record each structural or product decision that needs the owner, even when raised as C3, with options through `bb harness attention add --kind decision`, so only the dependent unit waits and the owner can resolve it in one place.
