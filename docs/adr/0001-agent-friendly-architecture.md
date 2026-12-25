# ADR 0001: Agent-Friendly Layered Architecture

- Status: Accepted
- Project: Yugang Clean-Room (`yugang-clean`)

## Context

Coding agents require fast, deterministic feedback loops, clear architectural boundaries, and anti-cheat guardrails.

## Decision

1. Enforce a strict 4-layer DAG: `domain` -> `app` -> `adapters` -> `entrypoints`.
2. Keep `src/domain/` pure: relative imports within `src/domain/` only, no non-deterministic globals.
3. Use `node-referee` three-layer verification (`referee/kernel/` locked by `spec/kernel.lock`).
4. Require `vector:<id>` golden vector coverage in `tests/smoke_vectors.test.ts` verified via Vitest JSON output.
