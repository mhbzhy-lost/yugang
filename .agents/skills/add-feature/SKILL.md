---
name: add-feature
description: Add a feature following domain -> app -> adapters -> entrypoints DAG and golden vectors.
---

# Add Feature

1. Record the feature in `.harness/features.json` with status `"in_progress"`.
2. Add pure logic and port interfaces in `src/domain/`.
3. Orchestrate in `src/app/` using `.js` extensions for NodeNext ESM imports.
4. Wire concrete I/O in `src/adapters/` and expose in `src/entrypoints/`.
5. Add tests under `tests/` and run `./bin/verify-fast` then `./bin/verify-gate`.
6. Update `.harness/features.json` status to `"passing"`.
