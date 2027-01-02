# 异步并发回放基建（Async Concurrent Replay CLI）Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为 `npm run replay` 增加“一句话、默认异步、多人口并发、自动选本地/macmini”的回放编排层（`run` / `status` / `report` / `wait` / `list` / `cancel` / `datasets` 7 个子命令），配合命名数据集、`--thinking` 覆写、真实入站帧抽样与自动异常哨兵，彻底告别手写长命令与手工 macmini 容器拼装。

**Architecture:** 复用现有真进程回放引擎 `scripts/itbed/chatlog-replay.ts` 与 `scripts/itbed/launch.ts` 作为单人格执行原语（补齐 `--thinking` / `--port-base` / `--sandbox-dir` / `--progress-file`、`SIGTERM` 优雅收摊、真实入站帧抽样与自动异常哨兵），在其上构建四层薄编排：命名数据集解析器（`datasets.ts`）、无竞态动态端口块分配器（`port-pool.ts`）、落盘任务账本 + detached 并发本地调度器（`job-store.ts` + `orchestrator.ts`）、以及 macmini 隔离容器并发执行器（`remote-macmini.ts`），最终通过 `replay-cli.ts` 接入 `scripts/itbed/replay.ts` 并保持所有既有命令 100% 向后兼容。

**Tech Stack:** Node.js `>=22.13` 原生 TypeScript strip-types、`node:test`、`node:child_process`、`node:net`、现有 `scripts/itbed/*` 与 `home-connect` `connect.sh`（零新增 npm 依赖）。

**Spec:** 用户需求（“理论上应该就是一个 npm 命令，参数选择人格和数据，跑就是了，默认异步，支持并发”）+ 既有回放安全与兼容契约 `docs/plans/2026-12-24-unified-offline-replay-phase1-plan.md`、`.agents/skills/offline-replay/SKILL.md` + 质量升级要求（报告附真实入站帧抽样、私聊多轮 RP / Worker 并发撞锁常驻集、顶部自动异常哨兵）。

**Stage ① Review Record:** 已由 `plan-reviewer`（`Gemini Carbon (High)`，只读）完成独立评审（结论 `REVISE`：5 Critical / 6 Important / 2 Suggestion），全部 C1–C5、I1–I6 及 S1–S2 已逐项吸收修订入本计划。

## Global Constraints

- **Node 与零新增依赖**：运行环境 `node >=22.13`，全部新代码落在 `scripts/itbed/` 与 `test/`，零新增第三方 npm 依赖，不改动 `src/` 核心运行时。
- **向后兼容红线**：既有 `npm run replay -- <scenario.json>`、`npm run replay -- chatlog ...`、`npm run style:replay`、`npm run itbed:self-test`、`npm run itbed:all` 与全部既有 `test/*replay*.test.ts` 保持原语义与绿灯。
- **零生产污染与凭据隔离**：绝不修改仓库根 `config/models.json`、`config/auth.json`、`var/fish.db` 或 macmini `~/yugang/var/`；`auth.json` 只软链不拷贝；macmini 容器通过只读挂载 `-v "$HOME/yugang/config:/host-config:ro"` 并软链容器内路径 `/host-config/auth.json`（及 `gcp-*.json`），杜绝宿主机路径软链悬空。
- **路径派生与运行时 env 感知**：任务账本目录通过 `replayJobsRoot(dataHome?)` 优先读入参或当前 `process.env.YUGANG_HOME`，再回落 `DATA_HOME`（避免 `src/paths.ts:21` 模块加载期冻结影响测试隔离），默认落 `var/replay-jobs/<jobId>/`。
- **严格门禁**：因 `tsconfig.json` 未包含 `scripts/itbed/**` 与 `test/replay-*.test.ts`，最终验收除 `npm run typecheck` 外必须跑通 `npm run verify:fast` 与 `npm run verify:gate`（覆盖 `03-typecheck-ratchet` 严格类型棘轮与 35s SLO）。
- **工作区边界**：不触碰用户既有的 `scripts/comfy-tuner/*`；macmini 打包强制 `COPYFILE_DISABLE=1` 且排除 `._*`、`.DS_Store`、`__pycache__`、`node_modules`、`scripts/regional-training`、`scripts/comfy-tuner`，同时包含 `packages`（`assets` 在 macmini 侧只读挂载 `$HOME/yugang/assets:/work/assets:ro`）。

## Review Focus

1. **并发本地端口块竞态与临时端口段冲突**：`allocatePortBlocks(count, { stride: 10, startPort: 14400, endPort: 30000 })` 避开 Linux/macOS outbound ephemeral 端口段（`32768+`），多波排队 worker 出队前排除在途块再现探。由 **Task 2** 附单测。
2. **进程树干净回收与防 PID 复用误杀**：`chatlog-replay.ts` 注册 `SIGTERM`/`SIGINT` 转发 `stopLaunch(proc)`；`orchestrator.ts` `SIGKILL` 兜底宽限提高至 `22_000`ms（覆盖 `launch.ts` 17s teardown）；`readJobWithLiveness` 与 `cancel` 通过 `ps -p <pid> -o command=` 校验命令行含 `orchestrator.ts` 与 `<jobId>` 后再判活/发信号，macmini 任务同步触发远端 `docker rm -f` 与清场。由 **Task 2**、**Task 3**、**Task 4** 附单测。
3. **中文人格名无碰撞 ASCII `personaSlug` 与独立 `sandbox` 子目录**：定义确定性 `personaSlug(persona, index)`（`p${index}-${asciiPrefix}${sha256(persona).slice(0, 8)}`）供 Docker `--name` 与目录命名；`sandboxDir` 固定为 `tasks/<slug>/sandbox`（防 `launch.ts:363` `rmSync` 误删同级 `runner.log`/`progress.json`），`keepSandbox: false` 时在归档完报告后清理 `sandbox/` 与临时 `assetsDir`。由 **Task 3**、**Task 4** 附单测。
4. **CLI 同步预检全覆盖**：`--data` 拒绝不存在路径与现存非 `.jsonl` 文件（如 `/etc/passwd`）；`--model` 与本地 `models.json`/`auth.json`、`--thinking`（复用 `RoleThinkingLevel` 含 `max` 且在 `real` 模式下同步覆写残存 `byGroup[*].main.thinking`）、重复/未知 `--persona`、`jobId` 路径穿越（`/^[A-Za-z0-9._-]+$/`）均在 spawn 前同步失败返回 `1`。由 **Task 1**、**Task 5** 附单测。
5. **macmini OrbStack 传输、网络、文件名与异常必清场**：使用 `connect.sh mac put/get`（可选 `lan-check` 走 `put-lan`/`get-lan`/`lan sh`，远端绝对路径 `/tmp/...`）；原话簿文件名对齐 `chatlogFileNameOf` 即 `qq_group_${groupId}.jsonl`；容器用 `--entrypoint node` 直接传参避免 `bash -c` 中文/JSON 引号转义，检测 OrbStack 决定是否加 `--add-host` 并显式清 `-e YUGANG_CONTAINER= -e YUGANG_ROOT=/work -e PROMPT_ROOT= -e AGENTS_ROOT= -e YUGANG_HOME= -e NO_PROXY=localhost,127.0.0.1,::1,host.docker.internal` + `--init`；无论成功/部分失败/取消都清理 `/tmp/yugang-replay-<jobId>`（除非 `--keep-remote`）。由 **Task 4** 附单测。

---

## File Structure

| 文件 | 动作 | 职责 |
| --- | --- | --- |
| `scripts/itbed/datasets.ts` | Create | 命名数据集注册表（含 `defaultWarmup`）与 `--data` 解析器（内置 preset / 本地 `.jsonl` 或目录 / `group:<id>[@day[:N]]`）及输入合法性校验 |
| `scripts/itbed/datasets/adult-innuendo.jsonl` | Create | 8 拍高强度擦边数据集（含合法 `chat`/`kind:"in"` 且拍间 `at` 间隔 `>90_000`ms） |
| `scripts/itbed/datasets/private-rp.jsonl` | Create | 6 轮私聊角色扮演多轮回归集（含重复招牌括号动作，专抓 `duplicate` 误杀与 `turn_limit`） |
| `scripts/itbed/scenarios/worker-lock-busy.json` | Create | Worker 忙时并发第二个 `@` 回归场景（专抓撞单飞锁回落与用户提示） |
| `scripts/itbed/sandbox-config.ts` | Modify | `prepareSandboxModelConfig` 新增 `thinking?: RoleThinkingLevel`，在 `real` 与 `<provider>/<model>` 模式下同步覆写 `models.main.thinking` 及残存 `byGroup[*].main.thinking` |
| `scripts/itbed/launch.ts` | Modify | 接收 `--thinking <level>` 并透传给 `prepareSandboxModelConfig` |
| `scripts/itbed/port-pool.ts` | Create | 无竞态动态端口块分配器 `allocatePortBlocks(count, { stride: 10, startPort: 14400, endPort: 30000 })` |
| `scripts/itbed/chatlog-replay.ts` | Modify | 支持 `--thinking`、`--port-base`、`--sandbox-dir`、`--progress-file`；注册 `SIGTERM`/`SIGINT` 优雅 `stopLaunch`；`finally` 清理临时 `assetsDir`；报告新增「⚠ 自动异常哨兵」顶部段与「真实入站帧抽样（前 2 拍 Router/Speaker 原文）」附录段 |
| `scripts/itbed/job-store.ts` | Create | `ReplayJobRecord` / `ReplayTaskState`、`personaSlug(persona, index)`、原子读写 `job.json`、带 `ps` 指纹校验的 `readJobWithLiveness`、对齐真实报告锚点（`逐拍发言` / `P50 字数` / `缓存命中率` / `等效费用` / `IQR` / `多条率` / 异常告警数）的 `parseReportMetrics` 与 `renderJobSummaryMarkdown` |
| `scripts/itbed/orchestrator.ts` | Create | 默认异步 detached supervisor 启动（透传 `process.env`）、有界并发本地 worker 调度（`tasks/<slug>/sandbox` 隔离 + `keepSandbox:false` 自动清理 + 22s 优雅 `SIGTERM` 进程组收尾 + 部分失败收敛） |
| `scripts/itbed/remote-macmini.ts` | Create | `connect.sh` 发现与 `mac put/get`（支持 `lan-check`）、`COPYFILE_DISABLE=1` 源码打包（含 `packages`，排除 `scripts/comfy-tuner` 等）、`qq_group_<id>.jsonl` 整日/充裕切片、`--entrypoint node` + `/host-config:ro` + `--progress-file` 进度同步 + `finally`/`cancel` 远端清场 |
| `scripts/itbed/replay-cli.ts` | Create | 7 个子命令（`run`/`status`/`report`/`wait`/`list`/`cancel`/`datasets`）同步预检、`--target auto` 选路（同检 `models.json` 与 `auth.json`）、非终态正常时退出码 `1` |
| `scripts/itbed/replay.ts` | Modify | 路由 7 个新子命令至 `replay-cli.ts`，保留 `chatlog`/`scenario`/`<file.json>`/`--all`/`--self-test` 100% 不变 |
| `.agents/skills/offline-replay/SKILL.md` | Modify | 顶部增补一句话异步并发命令用法，并同步修正 macmini 打包清单（补齐 `packages`、`assets`） |
| `test/replay-datasets.test.ts` / `test/replay-port-pool.test.ts` / `test/replay-orchestrator.test.ts` / `test/replay-remote-macmini.test.ts` / `test/replay-cli.test.ts` | Create | 5 个快速单测（orchestrator 注入 50ms 桩 worker，cli 保留 1 条默认异步 `run→wait→status→report` 真进程 `faux` E2E，守住 `verify:gate` 35s SLO） |

---

### Task 1: 命名数据集、常驻回归集与 `--thinking` 全量覆写

**Depends on:** `none`

**Files:**
- Create: `scripts/itbed/datasets.ts`
- Create: `scripts/itbed/datasets/adult-innuendo.jsonl`
- Create: `scripts/itbed/datasets/private-rp.jsonl`
- Create: `scripts/itbed/scenarios/worker-lock-busy.json`
- Modify: `scripts/itbed/sandbox-config.ts:10-80`
- Modify: `scripts/itbed/launch.ts:100-170`
- Test: `test/replay-datasets.test.ts`

**Interfaces:**
- Consumes: `ROLE_THINKING_LEVELS`, `RoleThinkingLevel` (`src/model/config-schema.ts:96`), `listChatlogFiles` (`scripts/itbed/chatlog-replay.ts`), `prepareSandboxModelConfig` (`scripts/itbed/sandbox-config.ts`).
- Produces:
  - `export function parseReplayThinking(raw: string): RoleThinkingLevel`（支持 `off|minimal|low|medium|high|xhigh|max`）
  - `export type ResolvedReplayDataset = { kind: "preset" | "file"; name: string; inputPath: string; mediaRoot?: string; defaultBeats?: number; defaultWarmup?: number } | { kind: "group"; name: string; groupId: string; day: string; limit: number }`
  - `export function resolveReplayDataset(spec: string, opts?: { repoRoot?: string; cwd?: string }): ResolvedReplayDataset`
  - `export function listPresetDatasets(repoRoot?: string): Array<{ name: string; aliases: string[]; path: string }>`
  - `prepareSandboxModelConfig` 新增 `thinking?: RoleThinkingLevel`（`real` 与 `<provider>/<model>` 均同步覆写 `models.main.thinking` 及残存 `byGroup[*].main.thinking`）。

- [ ] **Step 1: Write the failing test**

Create `test/replay-datasets.test.ts` covering:
- `adult` / `adult-innuendo` resolves to `adult-innuendo.jsonl` with `defaultWarmup: 0` and `buildSlidingWindowPlan` extracts exactly 8 beats (0 badLines).
- `private-rp` resolves to `private-rp.jsonl` (`defaultWarmup: 0`, 6 beats); `feature-suite` resolves with `mediaRoot: scripts/itbed/datasets/media` and `defaultWarmup: 12`.
- `group:174408629` → `{ kind: "group", groupId: "174408629", day: "latest", limit: 40 }`; `group:659976571@2027-01-01:25` → `day: "2027-01-01", limit: 25`.
- Rejects `/etc/passwd` (existing non-`.jsonl` file!), `group:abc;rm`, `group:123@../etc`, `unknown-preset`.
- `parseReplayThinking("max")` succeeds; `prepareSandboxModelConfig` in BOTH `modelMode: "real"` and `modelMode: "zai-coding-cn/glm-5.4"` overwrites `models.main.thinking` AND any surviving `models.byGroup[*].main.thinking` without mutating `repoModelsPath`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-datasets.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `datasets.ts`, 3 regression datasets/scenarios, and `--thinking` override**
- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/replay-datasets.test.ts test/replay-launch-config.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/datasets.ts scripts/itbed/datasets/adult-innuendo.jsonl scripts/itbed/datasets/private-rp.jsonl scripts/itbed/scenarios/worker-lock-busy.json scripts/itbed/sandbox-config.ts scripts/itbed/launch.ts test/replay-datasets.test.ts
git1 commit -m "feat(replay): 增加命名数据集、常驻回归集与思考档位覆写"
```

---

### Task 2: 无竞态端口块分配器与 `chatlog-replay` 编排原语 + 异常哨兵/入站抽样

**Depends on:** `Task 1`

**Files:**
- Create: `scripts/itbed/port-pool.ts`
- Modify: `scripts/itbed/chatlog-replay.ts`
- Test: `test/replay-port-pool.test.ts`

**Interfaces:**
- Consumes: `parseReplayThinking` (`scripts/itbed/datasets.ts`).
- Produces:
  - `export async function allocatePortBlocks(count: number, opts?: { stride?: number; startPort?: number; endPort?: number; exclude?: ReadonlySet<number> }): Promise<number[]>`（默认 `stride = 10`，范围 `[14400, 30000]` 避开内核临时端口段）
  - `export interface ReplayAnomalyAlert { readonly level: "error" | "warn"; readonly code: string; readonly detail: string }`
  - `export function detectReplayAnomalies(opts: { beats: readonly unknown[]; styleMetrics?: Record<string, number>; fishLog?: string }): ReplayAnomalyAlert[]`（检出 `turn_limit`、连续 `duplicate` 拒收 ≥2 次、自由拍多条率 >75%、IQR < 0.25、Router `hint` 画面白描）
  - `chatlog-replay.ts` 新增 `--thinking`、`--port-base`、`--sandbox-dir`、`--progress-file`；注册 `SIGTERM`/`SIGINT` 调用 `stopLaunch(proc)` 并 `finally` 清理临时 `assetsDir`；报告顶部输出「⚠ 自动异常哨兵」段、末尾附录输出「真实入站帧抽样（前 2 拍 Router/Speaker 原文）」。

- [ ] **Step 1: Write the failing test**

Create `test/replay-port-pool.test.ts` covering:
- `allocatePortBlocks(4)` returns 4 disjoint bases in `[14400, 30000]` with `|a - b| >= 10`, skipping occupied ports and `exclude` set.
- `parseReplayArgs` accepts `--thinking`, `--port-base`, `--sandbox-dir`, `--progress-file` and rejects out-of-range ports / invalid thinking.
- `detectReplayAnomalies` flags `turn_limit`, repeated `duplicate`, `multiMsgRate > 0.75`, and `iqrRatio < 0.25` on fixture inputs, and returns `[]` on healthy inputs.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-port-pool.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `port-pool.ts`, `chatlog-replay.ts` flags/signal/cleanup, anomaly sentinel, and inbound frame sample**
- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/replay-port-pool.test.ts test/replay-chatlog-window.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/port-pool.ts scripts/itbed/chatlog-replay.ts test/replay-port-pool.test.ts
git1 commit -m "feat(replay): 增加无竞态端口块、进度上报与异常哨兵"
```

---

### Task 3: 任务账本（`job-store.ts`）与 Detached 并发本地编排器（`orchestrator.ts`）

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Create: `scripts/itbed/job-store.ts`
- Create: `scripts/itbed/orchestrator.ts`
- Test: `test/replay-orchestrator.test.ts`

**Interfaces:**
- Consumes: `allocatePortBlocks` (`port-pool.ts`), `ReplayProgressSnapshot` (`chatlog-replay.ts`), `ResolvedReplayDataset` (`datasets.ts`).
- Produces:
  - `export function personaSlug(persona: string, index: number): string`（纯 ASCII 无碰撞：`p${index}-${asciiPrefix}${sha256(persona).slice(0, 8)}`）
  - `export function replayJobsRoot(dataHome?: string): string`（优先读入参 → `process.env.YUGANG_HOME` → `DATA_HOME`）
  - `export function parseReportMetrics(reportMd: string): { speakRate?: string; p50Len?: string; iqrRatio?: string; multiMsgRate?: string; cacheHit?: string; costCny?: string; alerts?: number }`（严格匹配真实报告行：`逐拍发言`、`P50 字数`、`字数参差度(IQR比)`、`多条率`、`缓存命中率`、`等效费用`、异常告警条数）
  - `export function readJobWithLiveness(jobDir: string, checkProcess?: (pid: number, jobId: string) => boolean): ReplayJobRecord`（校验 `ps -p <pid> -o command=` 含 `orchestrator.ts` 与 `<jobId>` 防 PID 复用误判）
  - `export function spawnDetachedSupervisor(jobDir: string): number`（`process.execPath` 透传 `process.env`）
  - `export async function runJobSupervisor(jobDir: string, opts?: { spawnWorker?: ..., runRemote?: ... }): Promise<ReplayJobRecord>`（`tasks/<slug>/sandbox` 独立目录、`keepSandbox:false` 自动清理、22s `SIGTERM` 进程组回收、部分失败收敛为 `partial`）

- [ ] **Step 1: Write the failing test**

Create `test/replay-orchestrator.test.ts` using lightweight 50ms stub workers (zero heavy `launch.ts` process storm!):
- `personaSlug("爱莉希雅", 0)` and `personaSlug("鲸鱼娘", 1)` return distinct valid Docker-safe ASCII names (`/^[a-z0-9][a-z0-9_.-]*$/`).
- `parseReportMetrics` extracts exact `speakRate`, `p50Len`, `iqrRatio`, `multiMsgRate`, `cacheHit`, `costCny`, `alerts` from a real `chatlog-replay.ts` Markdown report sample.
- `readJobWithLiveness` transitions dead/reused-PID `running` job to `crashed`.
- Bounded concurrency (`concurrency: 2` over 3 personas, re-probing free port blocks for wave 2) + partial failure (`1 fail / 2 ok` → `job.status === "partial"`, `summary.md` renders both metrics and failure) + `keepSandbox: false` deletes `tasks/<slug>/sandbox` while keeping `report.md` + `SIGTERM` cleans up child group cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-orchestrator.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `job-store.ts` and `orchestrator.ts`**
- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/replay-orchestrator.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/job-store.ts scripts/itbed/orchestrator.ts test/replay-orchestrator.test.ts
git1 commit -m "feat(replay): 实现异步任务账本与并发本地编排器"
```

---

### Task 4: macmini 隔离容器并发执行器（`remote-macmini.ts`）

**Depends on:** `Task 1`, `Task 3`

**Files:**
- Create: `scripts/itbed/remote-macmini.ts`
- Modify: `scripts/itbed/orchestrator.ts` (wire `runRemoteMacminiJob` + remote cancel)
- Test: `test/replay-remote-macmini.test.ts`

**Interfaces:**
- Consumes: `ReplayJobRecord`, `personaSlug`, `writeJobRecord` (`job-store.ts`), `ResolvedReplayDataset` (`datasets.ts`).
- Produces:
  - `export function findHomeConnectScript(env?: NodeJS.ProcessEnv): string | undefined`
  - `export function buildMacminiContainerArgs(opts: { jobId: string; workDir: string; personaSlug: string; isOrbStack: boolean; groupChatDir?: string; replayArgs: string[] }): string[]`（纯命令构造：`--init`、`--entrypoint node` 直接传参、非 OrbStack 才加 `--add-host=host.docker.internal:host-gateway`、`-v $HOME/yugang/config:/host-config:ro`、`-v $HOME/yugang/assets:/work/assets:ro`、`-v $HOME/yugang/.node_modules-linux:/work/node_modules:ro`、`-v $HOME/yugang/var/media:/media:ro`、每人口独立 `${workDir}/work-${personaSlug}:/work`、显式覆写 `YUGANG_CONTAINER=` / `YUGANG_ROOT=/work` / `PROMPT_ROOT=` / `AGENTS_ROOT=` / `YUGANG_HOME=` / `NO_PROXY=localhost,127.0.0.1,::1,host.docker.internal`、传 `--memes-dir /media/memes` 与 `--progress-file /out/progress.json`）
  - `export async function runRemoteMacminiJob(record: ReplayJobRecord, jobDir: string, signal: AbortSignal, deps?: RemoteMacminiDeps): Promise<void>`
  - `export async function cancelRemoteMacminiJob(jobId: string, slugs: readonly string[], deps?: RemoteMacminiDeps): Promise<void>`

- [ ] **Step 1: Write the failing test**

Create `test/replay-remote-macmini.test.ts` covering:
- `buildMacminiContainerArgs`: never uses `--network host` or `bash -c`; uses `--entrypoint node`, `--init`, `-v .../config:/host-config:ro`, `-e YUGANG_ROOT=/work`, `-e YUGANG_CONTAINER=`, `--progress-file /out/progress.json`, `--memes-dir /media/memes`, and valid ASCII container name `yugang-replay-<jobId>-<slug>`; skips `--add-host` when `isOrbStack: true`.
- Mocked `runRemoteMacminiJob`: uploads tarball via `connect.sh mac put` (never `mac cp`), slices `qq_group_<id>.jsonl` with full-day / sufficient window+warmup margin, links `/host-config/auth.json` inside each `work-<slug>/config/`, polls `progress.json` into local `job.json`, pulls `report.md` via `mac get`, and always runs `docker rm -f` + `rm -rf /tmp/yugang-replay-<jobId>` on success, partial failure, or `signal` abort (unless `keepRemote: true`).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-remote-macmini.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `remote-macmini.ts` and wire into `orchestrator.ts`**
- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/replay-remote-macmini.test.ts test/replay-orchestrator.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/remote-macmini.ts scripts/itbed/orchestrator.ts test/replay-remote-macmini.test.ts
git1 commit -m "feat(replay): 增加 macmini 隔离容器并发回放执行器"
```

---

### Task 5: 统一 CLI 7 子命令（`run`/`status`/`report`/`wait`/`list`/`cancel`/`datasets`）与文档/门禁收口

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `scripts/itbed/replay-cli.ts`
- Modify: `scripts/itbed/replay.ts`
- Modify: `.agents/skills/offline-replay/SKILL.md`
- Test: `test/replay-cli.test.ts`

**Interfaces:**
- Consumes: `datasets.ts`, `job-store.ts`, `orchestrator.ts`, `remote-macmini.ts`.
- Produces:
  - `export async function runReplayOrchestratorCli(subcommand: "run" | "status" | "report" | "wait" | "list" | "cancel" | "datasets", args: readonly string[]): Promise<number>`
  - `wait` / `--sync` return exit code `0` ONLY on `status === "done"`, and exit code `1` on `partial | failed | cancelled | crashed | timeout`.

- [ ] **Step 1: Write the failing test**

Create `test/replay-cli.test.ts` covering:
- Synchronous pre-flight rejection (exit `1`, zero job dirs created): unknown persona, duplicate persona, `--data /etc/passwd`, invalid `--thinking`, invalid `--model`, invalid `jobId` (`../evil`).
- `--target auto` routing: checks BOTH local `models.json` (containing requested `<provider>/<model>`) and `auth.json`, falling back to `macmini` when missing or when `--data group:*`.
- **1 full default-async E2E** (`run` without `--sync` → immediate exit `0` + `jobId` → `wait <jobId>` → `status <jobId>` → `report <jobId>` → `list`) using `--model faux --persona 爱莉希雅,gemini --data feature-suite --beats 1` under temp `YUGANG_HOME`.
- Backwards compatibility: `scripts/itbed/replay.ts --help` preserves legacy `chatlog`/`scenario`/`--all`/`--self-test`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-cli.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `replay-cli.ts`, wire `replay.ts`, and update `SKILL.md` (including macmini tarball `packages`/`assets` fix)**
- [ ] **Step 4: Run full verification gate (including `verify:fast` & `verify:gate` strict ratchet)**

Run:
```bash
npm run typecheck && npm run itbed:self-test && node --test test/replay-*.test.ts && npm run verify:fast && npm run verify:gate
```
Expected: All 5 commands exit `0`, zero regressions, within 35s gate SLO.

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/replay-cli.ts scripts/itbed/replay.ts .agents/skills/offline-replay/SKILL.md test/replay-cli.test.ts
git1 commit -m "feat(replay): 接入异步并发回放 CLI 子命令与文档"
```
