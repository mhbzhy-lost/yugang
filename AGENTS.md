# Yugang 权威主仓 (RL-Isomorphic Engineering Environment)

本仓是 Yugang 的唯一权威源（Node 22 + `--experimental-strip-types` ESM），由只读子模块 `.referee`（`mhbzhy-lost/node-referee`）通过 fail-closed 薄壳门禁。校验失败时先读输出里的 `fix_hint:`；改动代码前先读 [.agents/skills/add-feature/SKILL.md](.agents/skills/add-feature/SKILL.md)。

## Verification & Test Tools

- 裁判环境探针：`./doctor`（等价 `npm run doctor:harness`，安装钩子：`./doctor --install-hooks`；与下方运行时 `npm run doctor` 不同）
- 快速闭环（SLO <= 10s）：`./verify-fast`（DAG/LOC、文档链接、tsc/biome、Vitest 全量 + 3 冒烟 + 104 黑盒向量）
- 合并门禁（SLO <= 30s）：`./verify-gate`（fast + 反作弊守卫/dead-export/lockfile + 声明式 `project_integrity` 槽位）
- 校准与尸检：`./calibrate slo` / `./calibrate canaries` / `./calibrate autopsy <events.jsonl>`
- 底层单跑工具：`npm run typecheck`（tsc）、`npm run lint`（biome）、`npm test`（全量 vitest）、`npx vitest run <test-file>`（单文件定向跑）

## Runtime & Ops CLI

- 运行时：`npm run doctor`（鱼缸配置与连通性自检）、`npm run ping`、`npm run start`、`npm run compact:all`、`npm run memory`、`npm run memes`、`npm run slang`、`npm run smoke:news`、`npm run browser:login`、`npm run creds`、`npm run quota`、`npm run tts`
- 容器运维：`npm run deploy`、`npm run up`、`npm run down`、`npm run ops`（拓扑见 [compose.yaml](compose.yaml)）

## Repository Zones

DAG 顺序：`domain` -> `app` -> `adapters` -> `entrypoints`

| Zone | Path | LOC Limit | Allowed Imports / Responsibility |
| --- | --- | --- | --- |
| `domain` | `src/domain/` | 300 | 无外部依赖；纯规则、配置、策略与端口（禁 `Date`/`process`/`Math.random`/`fetch`） |
| `app` | `src/app/` | 400 | `domain`；编排、Runner、`ProdScheduler`、`runtime_ext` |
| `adapters` | `src/adapters/` | 250 | `domain`, `app`；文件/HTTP/WS 适配器、Sidecar 客户端、`prod_adapters_factory` |
| `entrypoints` | `src/entrypoints/` | 200 | `domain`, `app`, `adapters`；CLI 入口（`cli.ts`、`cli_ext.ts`） |
| `personas` | `personas/` | - | 9 套角色人格配置与提示词模板 |
| `config` | `config/` | - | 示例配置、沙箱策略与 ComfyUI 工作流模板 |
| `sidecars` | `scripts/sidecars/` | - | Browser/Renderer/Sandbox 三个 Sidecar 服务与 Dockerfile |
| `ops` | `scripts/ops/` | - | 容器编排与运维脚本（`cli.mjs`、`runner.mjs`） |
| `tests` | `tests/` | - | Vitest 单测、冒烟向量与 3 份黑盒向量回归测试 |
| `spec` | `spec/` | - | 架构规范与黄金黑盒向量 |
| `evals` | `evals/` | - | 真实鱼缸 F2P/P2P Canary 评测任务卡 |
| `referee` | `.referee/` | - | 只读子模块（指向 `mhbzhy-lost/node-referee`） |

## Specs, Skills & Trust Boundary

- 架构与门禁规则：[spec/architecture.json](spec/architecture.json) | ADR：[docs/adr/0001-agent-friendly-architecture.md](docs/adr/0001-agent-friendly-architecture.md) | 任务台账：[.harness/features.json](.harness/features.json)
- 行为规格：[room1](docs/specs/2026-12-25-room1-capability-inventory.md) · [slice1](docs/specs/2026-12-25-slice1-behavioral-spec.md) · [slice2](docs/specs/2026-12-25-slice2-behavioral-spec.md) · [slice3](docs/specs/2026-12-25-slice3-behavioral-spec.md) · [sidecars](docs/specs/2026-12-25-prod-sidecars-and-ops-spec.md)
- 黄金向量：[smoke](spec/vectors/smoke_vectors.json) · [slice1](spec/vectors/slice1_blackbox_vectors.json) · [slice2](spec/vectors/slice2_blackbox_vectors.json) · [slice3](spec/vectors/slice3_blackbox_vectors.json)
- Agent Skill：[.agents/skills/add-feature/SKILL.md](.agents/skills/add-feature/SKILL.md)
- 信任边界与红线：严禁修改 `.referee/`、`.gitmodules`、`scripts/referee-exec.sh`、根薄壳（`doctor`/`verify-fast`/`verify-gate`/`calibrate`）、`spec/`、`.github/`、`.claude/`、`.agents/`、`evals/`、`AGENTS.md`、`CLAUDE.md`（保持指向 `AGENTS.md` 的 symlink）及黑盒/冒烟测试；严禁添加 `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`/`biome-ignore` 或测试 skip 标记；CI 外部权威验真使用 base 分支锁定 SHA 的裁判且 `CI=true` 禁止 override。
