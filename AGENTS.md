# Yugang Clean-Room (`yugang-clean`)

Progressive disclosure map for humans and coding agents. Keep this file <= 75 lines.

## Commands

- Environment probe: `./bin/doctor`
- Fast feedback loop (SLO <= 10s): `./bin/verify-fast`
- Full merge gate (SLO <= 30s): `./bin/verify-gate`
- Harness integrity check: `./bin/verify-harness`
- SLO & canary audit: `./bin/calibrate slo` / `./bin/calibrate canaries`
- Runtime CLI: `npm run doctor` / `npm run ping` / `npm run start` / `npm run compact:all`
- Ops CLI: `npm run deploy` / `npm run up` / `npm run down` / `npm run ops`

## Layer Architecture (DAG)

`domain` -> `app` -> `adapters` -> `entrypoints`

| Layer | Path | LOC Limit | Allowed Imports | Responsibility |
| --- | --- | --- | --- | --- |
| `domain` | `src/domain/` | 300 | none | Pure rules, configs, policies & ports (no `Date`/`process`/`Math.random`/`fetch`) |
| `app` | `src/app/` | 400 | `domain` | Orchestration, runners, `ProdScheduler`, `runtime_ext` |
| `adapters` | `src/adapters/` | 250 | `domain`, `app` | Concrete file/HTTP/WS adapters, sidecar clients & `prod_adapters_factory` |
| `entrypoints` | `src/entrypoints/` | 200 | `domain`, `app`, `adapters` | CLI entrypoints (`cli.ts`, `cli_ext.ts`) |

## Specs & Golden Vectors (104 Blackbox + Smoke)

- Architecture & rules: [spec/architecture.json](spec/architecture.json)
- Production Compose topology: [compose.yaml](compose.yaml)
- ADR: [docs/adr/0001-agent-friendly-architecture.md](docs/adr/0001-agent-friendly-architecture.md)
- Task ledger: [.harness/features.json](.harness/features.json)
- Behavioral specs:
  - [docs/specs/2026-12-25-room1-capability-inventory.md](docs/specs/2026-12-25-room1-capability-inventory.md)
  - [docs/specs/2026-12-25-slice1-behavioral-spec.md](docs/specs/2026-12-25-slice1-behavioral-spec.md)
  - [docs/specs/2026-12-25-slice2-behavioral-spec.md](docs/specs/2026-12-25-slice2-behavioral-spec.md)
  - [docs/specs/2026-12-25-slice3-behavioral-spec.md](docs/specs/2026-12-25-slice3-behavioral-spec.md)
  - [docs/specs/2026-12-25-prod-sidecars-and-ops-spec.md](docs/specs/2026-12-25-prod-sidecars-and-ops-spec.md)
- Vectors:
  - [spec/vectors/smoke_vectors.json](spec/vectors/smoke_vectors.json)
  - [spec/vectors/slice1_blackbox_vectors.json](spec/vectors/slice1_blackbox_vectors.json)
  - [spec/vectors/slice2_blackbox_vectors.json](spec/vectors/slice2_blackbox_vectors.json)
  - [spec/vectors/slice3_blackbox_vectors.json](spec/vectors/slice3_blackbox_vectors.json)
- Agent skills:
  - [.agents/skills/add-feature/SKILL.md](.agents/skills/add-feature/SKILL.md)
  - [.agents/skills/evolve-referee-slot/SKILL.md](.agents/skills/evolve-referee-slot/SKILL.md)

## Clean-Room & Safety Rules

- Strict clean-room boundary: never read legacy source repos outside `yugang-clean`.
- Do not edit `referee/kernel/**` or `spec/kernel.lock`.
- Do not modify `verify:fast` / `verify:gate` scripts or bypass protected-file checks.
- Do not add `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `biome-ignore`, or test skip markers.
- Keep `CLAUDE.md` as a symlink pointing to `AGENTS.md`.
