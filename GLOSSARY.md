# Glossary

Plain-language terms used in the README, with the internal names they map to in the code and the guides. The Portuguese term is the one used in the PT guide.

- **Worker (Peixe)**: the agent that does one bounded task in its own isolated worktree. It never merges into `main` and never pushes.
- **Planner or reviewer (Elefante)**: the agent that plans, assigns and reviews. It does not edit product code.
- **Lab**: an independent account or provider. A blind reviewer must come from a different lab than the author of the code.
- **Lot (wave)**: a group of units dispatched together. Each lot is checked before it reaches `main`.
- **Receipt (comprovativo)**: the stored record of a dispatch, with its assignments, warnings and verdicts. Each receipt is the evidence you check later.
- **`ownedPaths`**: the files a unit may change. Two units in one wave never own the same path.
- **`verifyCmd`**: the command that proves a unit works. The harness runs it with `pesado`, so the proof is recorded.
- **CHURN (rework breaker)**: the guard that stops a review-patch loop. The fourth rework round is blocked unless the owner approves it.
- **Shadow triage (Decisor Sombra)**: a read-only suggestion of the route a request should take, shown before any dispatch; the shadow triage never dispatches on its own.
- **Attention inbox (Caixa de Atenção & Decisões)**: the place where findings and decisions that need a person wait, with their recommended option.
- **Context Watchdog (Monitor de contexto)**: the check that warns when a thread is close to its context limit, before a handover is needed.
- **Command guard (Guarda de Comandos)**: the rule packs that flag risky shell commands. It starts in advisory mode and only blocks in enforce mode.
- **Blind review (revisão cega)**: an independent verdict on a unit (`PASS`, `REWORK` or `CHURN`) given without seeing the author's reasoning.
- **Compliance (conformidade)**: the record of dispatches, exceptions and pending reviews, and the archiving of their threads.
