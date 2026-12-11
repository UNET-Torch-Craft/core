# Torch Craft Core

This repository is the **execution plane** for Torch Craft.

It owns the code, tests, runtime configuration, prototypes, benchmarks, and other executable artifacts produced during the AI hackathon.

## Operating boundary

- **Headquarters** owns problem interpretation, evidence, architecture decisions, task decomposition, integration state, and team coordination.
- **Core** owns implementation and proof that the implementation works.
- Product/domain choices stay intentionally open until the hackathon challenge is known.
- Prefer the smallest demoable end-to-end slice over speculative framework work.
- Do not duplicate Headquarters planning or governance here; link back to its natural owner when that repository is wired in.

## Start here

Until the challenge is revealed, keep this repository lean. The first product-specific change should establish only the stack and structure required by the accepted first vertical slice.

## Integration

Headquarters will consume this repository as its main code submodule once the Headquarters repository is accessible through the connected GitHub installation.
