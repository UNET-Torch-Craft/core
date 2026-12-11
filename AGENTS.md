# Agent entrypoint

This repository is Torch Craft's **execution plane**. Headquarters is the control plane.

## Before changing code

1. Read `README.md`.
2. Read the assigned issue/task and any Headquarters command context available to you.
3. If no bounded implementation outcome exists, do not invent the product. Keep the repository domain-neutral.
4. Inspect the current tree and reuse existing owners, interfaces, and test machinery before adding new structure.

## Implementation loop

For each change:

1. State the observable behavior that must become true.
2. Put that behavior with its natural owner; keep cross-owner and external coordination at an orchestration boundary.
3. Keep canonical state distinct from values that can be derived.
4. Expose the smallest public surface callers actually need.
5. Build the smallest useful vertical slice.
6. Prove the real claim with the owning-layer test and, when needed, an end-to-end or integration check.

## Change discipline

- Use issue → branch → pull request for persistent changes.
- Branches should follow `type/<issue>-<slug>`.
- Keep `main` runnable and understandable.
- Never commit credentials, API keys, tokens, private datasets, or other secrets.
- Do not add a framework, provider, database, deployment system, abstraction, or service until the current challenge/change needs it.
- Prefer reversible moves and short feedback loops.
- Do not copy Headquarters planning/evidence into this repository; reference the natural owner instead.

## Completion

A code change is ready when the intended behavior is observable, relevant tests or demo proof pass, material limitations remain visible, and a fresh contributor can discover how to run or verify the changed path.
