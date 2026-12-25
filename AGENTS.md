# Yugang Clean-Room (`yugang-clean`)

Progressive disclosure map for humans and coding agents. Keep this file <= 80 lines.

## Commands

- Environment probe: `./bin/doctor`
- Fast feedback loop (SLO <= 10s): `./bin/verify-fast`
- Full merge gate (SLO <= 30s): `./bin/verify-gate`
- Harness integrity check: `./bin/verify-harness`
- SLO & canary audit: `./bin/calibrate slo` / `./bin/calibrate canaries`

## Layer Architecture (DAG)

`domain` -> `app` -> `adapters` -> `entrypoints`

- `src/domain/`: pure business rules & ports (no external imports, no `Date`/`process`/`Math.random`/`fetch`)
- `src/app/`: use-case orchestration depending on `domain`
- `src/adapters/`: concrete I/O & clock implementations
- `src/entrypoints/`: CLI/HTTP wiring

## Zone Map

- Spec & rules: [spec/architecture.json](spec/architecture.json)
- Golden vectors: [spec/vectors/smoke_vectors.json](spec/vectors/smoke_vectors.json)
- ADR: [docs/adr/0001-agent-friendly-architecture.md](docs/adr/0001-agent-friendly-architecture.md)
- Task ledger: [.harness/features.json](.harness/features.json)
- Agent skills:
  - [.agents/skills/add-feature/SKILL.md](.agents/skills/add-feature/SKILL.md)
  - [.agents/skills/evolve-referee-slot/SKILL.md](.agents/skills/evolve-referee-slot/SKILL.md)

## Rules

- Do not edit `referee/kernel/**` or `spec/kernel.lock`.
- Do not add `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `biome-ignore`, or test skip markers.
- Keep `CLAUDE.md` as a symlink pointing to `AGENTS.md`.
