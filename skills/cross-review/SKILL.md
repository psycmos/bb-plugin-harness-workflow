---
name: cross-review
description: Review a lot blindly with independent labs and a bounded correction cycle.
---

# Cross Review

Send the reviewer the diff, acceptance criteria and verification evidence before sharing author conclusions. Check `reviewer.lab !== author.lab` across every author in the lot. Assign one independent reviewer for T1/T2 and two from mutually distinct labs for T3.

Label each finding C1 (blocks acceptance), C2 (important follow-up) or C3 (minor improvement). Include the affected path, evidence and a way to verify the correction. Resolve and recheck all C1 findings within three rounds. Escalate unresolved blockers or missing eligible reviewers at that point.
