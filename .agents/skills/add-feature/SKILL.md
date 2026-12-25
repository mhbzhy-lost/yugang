---
name: add-feature
description: Add a feature following domain -> app -> adapters -> entrypoints DAG and golden vectors.
---

# Add Feature

1. Record the feature in `.harness/features.json` with status `"in_progress"`.
2. Add pure logic and port interfaces in `src/domain/` (no `Date`, `process`, `Math.random`, `fetch`, `performance`, or dynamic `import()`).
3. Orchestrate in `src/app/` using explicit `.ts` extensions for relative ESM imports (Node 22 `--experimental-strip-types`). Never leave stubbed or fake-returning handlers in `runtime_ext*.ts`.
4. Wire concrete I/O in `src/adapters/` and expose CLI/commands in `src/entrypoints/`, respecting each layer's LOC limit in `spec/architecture.json`.
5. Add non-protected unit tests under `tests/` whenever public behavior changes. Never modify `spec/` (including `spec/vectors/`), `tests/smoke_vectors.test.ts`, or `tests/slice*_blackbox.test.ts`; adding or updating golden blackbox vectors requires a separate human-approved protected change process.
6. Run the targeted test first (`npx vitest run <test-file>`), then run `./bin/verify-fast` and `./bin/verify-gate`.
7. Fix any reported violation starting from its `fix_hint:`, and update `.harness/features.json` status to `"passing"` only after real verification passes.
