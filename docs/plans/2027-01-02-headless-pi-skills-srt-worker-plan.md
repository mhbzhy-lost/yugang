# 无头 Pi + Skills + `@anthropic-ai/sandbox-runtime`（`srt`）Worker 替换计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 用「隔离容器内的无头 `pi` + 模块化 `Skills` + `@anthropic-ai/sandbox-runtime`（`srt`）」替换鱼缸自研多步 Worker 编排胶水（`src/worker/runner.ts`），把通用工具循环、文件/脚本执行与进程级隔离交给开源组件，鱼缸宿主只保留零凭据 SSE 模型中继、单飞锁/策略后开工回执与经 `WorkerRunInput.tools` 复用的受控 QQ 域内薄接口。

**Architecture:** 复用 `src/worker/types.ts:200` 的 `WorkerHostDeps.runTurn` 接缝（为 `WorkerRunInput` 补 `chatKey` / `chatDir`），在宿主侧新增极薄桥接 `src/pi-worker-bridge/host-bridge.ts`（每任务一次性随机 Bearer Token、流式 SSE `/v1/chat/completions` 零凭据模型中继、以及直接分发到已过策略过滤的 `WorkerRunInput.tools` 的 `/rpc/<tool>` 网关，仅剔除 `read/write/edit/grep/bash`）。沙盒侧 `yugang-pi-worker` 容器**只接入 `sandbox-net`（`internal: true`）**，由 `srt` 包裹一次性无头 `pi --mode json --no-session -ns -nc -na -ne --no-mcp -np --offline` 执行，通过 `agents/pi-worker/` 加载系统提示词、Skills 与 `yugang-bridge.ts` 扩展（`pi.registerProvider("yugang-bridge", ...)` + `yugang_call`），任务原文走 stdin，桥接 token 走 per-job `0600` 凭据文件而非环境变量。初期通过热配置 `workerBackend: "legacy" | "pi-srt"` 按每次调用动态路由灰度，验证稳定后再按真实依赖分层退场旧代码与旧单测。

**Tech Stack:** Node.js `>=22.13`、`@earendil-works/pi-coding-agent`（`1.12.0` 无头 `pi` CLI）、`@anthropic-ai/sandbox-runtime`（`srt` + `bubblewrap` + `socat` + `ripgrep`）、Docker Compose（OrbStack arm64，固定 `@sha256:` digest）、既有 `src/worker/types.ts`、`src/worker/host.ts` 与 `src/subagents/context-envelope.ts`。

**Spec:** 用户决策（用无头 Pi + Skills + Anthropic 开源沙盒 `srt` 替代自研 Worker 胶水，并同步列出可退役单测）+ `AGENTS.md` 安全与路径契约。

**Stage ① Review Record:** 已由 `pi-plan-reviewer`（`Claude Opus 5.5 (High)`，只读）完成独立评审（结论 `REVISE`：4 Critical / 11 Important / 8 Suggestion），全部 C1–C4、I1–I11 及 S1–S8 已逐项吸收修订入本计划。

## Global Constraints

- **零凭据进沙盒 & 零直连公网**：`yugang-pi-worker` 容器**仅接入 `sandbox-net`（`internal: true`）**，物理上不挂载 `config/auth.json`、`.env`、`var/fish.db`，也不接入 `default` 网（无 `host.docker.internal` / NapCat / 7897 / `cliproxyapi` 触达，浏览器调用经宿主桥接 RPC，容器内零 `BROWSER_SERVER_TOKEN`）。
- **分群双层隔离**：外层容器根文件系统只读（`pids_limit` / `mem_limit` / `init: true` / `501:501` / 独立 `tmpfs`），仅挂载 `./var/sandbox:/sandboxes`、`./agents/pi-worker:/skills:ro` 与 `./src/pi-worker-bridge:/app/src/pi-worker-bridge:ro`；内层 `srt` 锁死 `denyRead: ["/sandboxes"]` + 仅放行 `/sandboxes/<chatDir>` 读写、`allowedDomains: ["fish:<bridgePort>"]`（仅允许访问宿主桥接端口）；每任务独立 `HOME`/`TMPDIR`，token 写入 job 私有 `0600` 文件（不放 `env` 防 `/proc/<pid>/environ` 互读）并注册进 `extraSecrets` 脱敏。
- **权限与围栏唯一真源在宿主侧**：`/rpc/:tool` 直接分发到 `WorkerRunInput.tools`（已由 `host.ts:94-110` 的 `resolveWorkerPolicy` 与 `buildToolset` 过滤，自带 `send_file` 路径/大小/魔数/软链围栏与 `verifiedUrls` 采集），绝不在沙盒侧或桥接层重写第二套权限判断。
- **无状态与防持久化注入**：Pi 强制 `--mode json --no-session -ns -nc -na -ne --no-mcp -np --offline`（屏蔽群友可写 `cwd` 中伪造的 `AGENTS.md` / `.pi/`），仅加载显式 `--skill <path>`、`-e <ext>` 与 `--system-prompt <file>`，任务原文走 **stdin**（不进 `-p` argv 防 `ps` 泄露）。
- **三来源与裁判棘轮合规**：所有提示词与 Skills 统一放 `agents/pi-worker/`（纳入 `npm run prompts` 校验，不新增第 4 来源）；新增镜像登记 `spec/architecture.json` `local_build_images`（遵循 `evolve-referee`），新增 env 同步 `.env.example`；`AGENTS.md` 严守 ≤12 KB（删减过时旧 Worker 细则腾空间）；`src/app/rounds.ts` 距 LOC 上限仅 11 行，新增辅助函数一律落新文件或 `router-worker-dispatch.ts`。
- **模型中继与记账红线**：SSE 流式转发 + `tool_calls` + 多模态图片支持；严守 `AGENTS.md §4`（执行过任意工具即禁止 failover）；`usage` 仅由 `WorkerRunResult.usage` 返回给 `host.ts:205` 记账（禁止桥接层重复上报）。

## Review Focus

1. **OrbStack arm64 容器内 `srt` / `bubblewrap` 真机可行性与跨群读隔离**：Docker 默认 seccomp + `cap_drop: ALL` 会拦 `bwrap` 建 userns；`srt` 读权限为黑名单制。由 **Task 0** 在真实 OrbStack arm64 环境实测验证 seccomp/配置及跨群不可读、非桥接外网不可达后，再进入后续任务。
2. **一次性 Token 吊销、零 `environ` 泄露与脱敏**：token 走 job 私有 `0600` 文件、注册进 `extraSecrets`，任务结束（含异常/取消）立即 `revoke()`，重放必返 `401`。由 **Task 1** 与 **Task 5** 附单测。
3. **长任务 300s 超时防断与端到端取消**：sidecar `POST /exec` 改用 **NDJSON 流式响应（每 15s 发 heartbeat 帧）** 绕过 Node/undici 300s `headersTimeout`，宿主 `AbortSignal` 触发时调 `POST /cancel/:jobId` 按进程组杀掉 `srt` + `pi` 子树（`SIGTERM` → 3s `SIGKILL`），并设 `maxSteps` 与空闲看门狗。由 **Task 3** 与 **Task 5** 附单测。
4. **SSE 模型中继 + 工具执行后禁止 failover + 零重复记账**：支持 `stream: true`、工具调用往返、图片块；首个工具执行前可按 `modelCircuit` 降级，首个工具执行后 503 必须直接报错不 failover；`usage` 严格单次入账。由 **Task 1** 附单测。
5. **策略后开工回执 & 清洗后前情信封 & 无 `srt` 拒跑**：开工回执仅在 `direct` 模式且策略放行后发送（避免先回「收到」再回 `denied`）；群聊前情复用 `cleanEnvelopeText` + EH 脱敏（默认 `DISPATCH_RECENT_MESSAGES_DEFAULT = 6`）；未配 `PI_WORKER_SIDECAR_URL` 或缺 `srt` 时 fail-closed 报 `worker_backend_unavailable`，绝不裸奔无沙盒 `pi`。由 **Task 3** 与 **Task 4** 附单测。

---

## File Structure

| 文件 | 动作 | 职责 |
| --- | --- | --- |
| `docker/Dockerfile.pi-worker` | Create | `yugang-pi-worker` 隔离镜像（固定 `@sha256:` Node 22 + `bubblewrap` + `socat` + `ripgrep` + `@anthropic-ai/sandbox-runtime` + `@earendil-works/pi-coding-agent`） |
| `src/pi-worker-bridge/protocol.ts` | Create | 桥接与 sidecar 协议类型（`PiWorkerExecRequest`、NDJSON 事件帧 `heartbeat/result/error`、`BridgeRpcRequest`）与严格校验 |
| `src/pi-worker-bridge/host-bridge.ts` | Create | 宿主侧极薄 HTTP 桥接：一次性 per-job Bearer 鉴权、SSE `/v1/chat/completions` 零凭据模型中继（含 `modelCircuit` 与工具后禁 failover）、`/rpc/:tool` 直分 `WorkerRunInput.tools`（剔除五件套） |
| `agents/pi-worker/system.md` | Create | 无头 Pi Worker 系统提示词（外链白名单、产物交付、安全边界，纳入 `npm run prompts`） |
| `agents/pi-worker/extensions/yugang-bridge.ts` | Create | 沙盒内 Pi 扩展：`pi.registerProvider("yugang-bridge", ...)` + 注册 `yugang_call` 工具（无外部 `typebox` 依赖，从 job `0600` 凭据文件读 token） |
| `agents/pi-worker/skills/{web-research,qq-group-ops,sandbox-files,eh-and-download}/SKILL.md` | Create | 4 组模块化技能文档（纳入 `agents/` 三来源校验） |
| `src/pi-worker-bridge/srt-runner.ts` | Create | 构造 `srt` 配置（`allowedDomains: [bridgeHostPort]`、`denyRead: ["/sandboxes"]` + 放行 `<chatDir>`）、按 stdin 拉起 `srt -- pi --mode json ...`、解析 `message_end`/`agent_settled` 产 `summary` & `rawText`、进程组终止与看门狗 |
| `src/pi-worker-bridge/sidecar-server.ts` | Create | `yugang-pi-worker` 容器内薄 HTTP 服务：`POST /exec`（NDJSON 流式心跳，防 300s 超时）与 `POST /cancel/:jobId`（Bearer 鉴权、并发上限） |
| `compose.yaml` + `.env.example` + `spec/architecture.json` | Modify | 新增 `pi-worker` 服务（仅 `sandbox-net`、只读 rootfs、`pids_limit`/`mem_limit`/`init`/`501:501`、挂载 `./src/pi-worker-bridge:ro` + `./agents/pi-worker:ro` + `./var/sandbox`）；同步 `.env.example` 与 `local_build_images` |
| `src/worker/types.ts` + `src/worker/host.ts` | Modify | `WorkerRunInput` 补 `chatKey` / `chatDir` / `jobId`；`host.ts` 在策略通过后按 `direct` 触发可选 `onAccepted` 回调（固定开工回执） |
| `src/app/worker-wiring.ts` + `src/app/runtime.ts` + `src/index.ts` | Modify | 挂接 `PiWorkerHostBridge` 启停生命周期；`runTurn` 每次调用热读 `workerBackend` 动态路由 `legacy` vs `pi-srt`（含 `modelCircuit` 透传与 `extraSecrets` 注册 token） |
| `src/app/router-worker-dispatch.ts` + `src/app/rounds.ts` + `prompt/messages/subagents.jsonc` | Modify | 复用 `cleanEnvelopeText` + `renderContextEnvelopeBlock`（最近 `DISPATCH_RECENT_MESSAGES_DEFAULT=6` 条，同 `buildDrawContextEnvelope` 清洗与 EH 脱敏）注入 Worker 前情；新增 `worker_task_started` 文案；`rounds.ts` 仅传 1 行 `recentMessagesOf` 不触碰 LOC 上限 |
| `src/fish-config.ts` + `fish.config.example` + `src/tools/config/TOOL.md` | Modify | 新增热配置字段 `workerBackend: "legacy" | "pi-srt"`（缺省 `"legacy"`） |
| `AGENTS.md` | Modify | 精简旧 Worker 描述腾出字节空间，登记 `yugang-pi-worker` 侧车豁免条款，确保 `wc -c <= 12288` |
| `test/pi-worker-bridge.test.ts` / `test/pi-worker-skills.test.ts` / `test/pi-srt-runner.test.ts` / `test/pi-srt-worker-wiring.test.ts` / `test/pi-srt-worker-e2e.test.ts` | Create | 5 个聚焦安全与端到端边界的新单测 |

---

### Task 0: OrbStack arm64 容器内 `srt` + `bubblewrap` 真机可行性验证（前置闸）

**Depends on:** `none`

**Files:**
- Create: `docker/Dockerfile.pi-worker`
- Modify: `compose.yaml` (minimal `pi-worker` prototype service)
- Modify: `spec/architecture.json` (register `yugang-pi-worker` in `local_build_images` per `evolve-referee`)

- [ ] **Step 1: Build `docker/Dockerfile.pi-worker` with pinned base digest, `bubblewrap`, `socat`, `ripgrep`, `@anthropic-ai/sandbox-runtime`, and `@earendil-works/pi-coding-agent`**
- [ ] **Step 2: Run live feasibility smoke on macmini OrbStack arm64**

Verify inside a real container attached ONLY to `sandbox-net`:
1. `srt` launches `node -e "console.log('ok')"` under `bwrap` without requiring `enableWeakerNestedSandbox` (recording exact minimal `security_opt` needed on OrbStack arm64);
2. Writing inside `/sandboxes/qq_group_test` succeeds; writing outside fails (`EACCES`/`EROFS`);
3. Reading `/sandboxes/qq_group_other/secret.txt` fails (`denyRead` verified);
4. `fetch("https://example.com")` fails (blocked by `srt` + `sandbox-net`), while `fetch("http://fish:<testPort>/health")` succeeds when `<testPort>` is in `allowedDomains`.
- [ ] **Step 3: Record verified `security_opt` & `srt` settings into `compose.yaml` and commit**

```bash
git1 add docker/Dockerfile.pi-worker compose.yaml spec/architecture.json
git1 commit -m "build(worker): 验证并固化 OrbStack 下 pi-worker 与 srt 容器基线"
```

---

### Task 1: 宿主零凭据 SSE 模型中继与 `WorkerRunInput.tools` 桥接（`host-bridge.ts`）

**Depends on:** `Task 0`

**Files:**
- Create: `src/pi-worker-bridge/protocol.ts`
- Create: `src/pi-worker-bridge/host-bridge.ts`
- Modify: `src/worker/types.ts:60-86` (add `chatKey`, `chatDir`, `jobId` to `WorkerRunInput`)
- Modify: `src/worker/host.ts:191-207` (pass `chatKey`, `chatDir`, `jobId` into `runTurn`)
- Test: `test/pi-worker-bridge.test.ts`

**Interfaces:**
- Consumes: `WorkerRunInput`, `WorkerHostDeps`, `SubagentTool`, `ModelCircuitBreaker`.
- Produces:
  - `export interface BridgeJobRegistration { readonly jobId: string; readonly chatKey: string; readonly tools: readonly SubagentTool[]; readonly candidates: readonly WorkerCandidateModel[]; readonly signal: AbortSignal }`
  - `export interface PiWorkerHostBridge { readonly baseUrl: string; readonly hostPort: string; registerJob(reg: BridgeJobRegistration): { token: string; getUsage: () => SubagentUsageEntry[]; revoke: () => void }; close(): Promise<void> }`
  - `export async function startPiWorkerHostBridge(opts: { host?: string; port?: number; models: Models; modelCircuit?: ModelCircuitBreaker }): Promise<PiWorkerHostBridge>`

- [ ] **Step 1: Write the failing test**

Create `test/pi-worker-bridge.test.ts` covering:
- `POST /v1/chat/completions` (`stream: true`) streams valid OpenAI SSE chunks (`data: {...}\n\n` + `data: [DONE]`), handles `tool_calls` + multimodal image blocks, records usage via `getUsage()` (single accounting source), and never leaks API keys.
- Failover boundary: 503 on turn 1 before any tool call fails over to candidate 2 via `modelCircuit`; 503 AFTER any `/rpc/:tool` call returns HTTP 502 without failover (`AGENTS.md §4`).
- `POST /rpc/:tool` dispatches directly to `reg.tools` (automatically excluding `read/write/edit/grep/bash`), returning `403` for any tool not in `reg.tools` (e.g. non-master calling `download`).
- `revoke()` immediately invalidates token: subsequent calls return `401`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/pi-worker-bridge.test.ts`
Expected: FAIL (`Cannot find module '../src/pi-worker-bridge/host-bridge.ts'`).

- [ ] **Step 3: Implement `protocol.ts`, `host-bridge.ts`, and `WorkerRunInput` fields**

1. Add `chatKey`, `chatDir`, `jobId` to `WorkerRunInput` in `src/worker/types.ts` and pass them from `src/worker/host.ts`.
2. Implement `src/pi-worker-bridge/protocol.ts` and `src/pi-worker-bridge/host-bridge.ts`:
   - Constant-time Bearer token check (`timingSafeEqual`);
   - Filter out `SANDBOX_FIVE_TOOLS = new Set(["read", "write", "edit", "grep", "bash"])` when exposing `reg.tools` on `/rpc/:tool`;
   - Track `hasExecutedTool` per job to enforce zero-failover after first tool execution;
   - Stream OpenAI-compatible SSE chunks from `models.streamSimple(...)` with `usage` recorded into per-job array (returned to `WorkerRunResult.usage`, NOT double-reported).

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/pi-worker-bridge.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/pi-worker-bridge/protocol.ts src/pi-worker-bridge/host-bridge.ts src/worker/types.ts src/worker/host.ts test/pi-worker-bridge.test.ts
git1 commit -m "feat(worker): 实现零凭据 SSE 模型中继与宿主工具桥接"
```

---

### Task 2: `agents/pi-worker/` 系统提示词、扩展与 4 组 Skills

**Depends on:** `Task 1`

**Files:**
- Create: `agents/pi-worker/system.md`
- Create: `agents/pi-worker/extensions/yugang-bridge.ts`
- Create: `agents/pi-worker/skills/web-research/SKILL.md`
- Create: `agents/pi-worker/skills/qq-group-ops/SKILL.md`
- Create: `agents/pi-worker/skills/sandbox-files/SKILL.md`
- Create: `agents/pi-worker/skills/eh-and-download/SKILL.md`
- Test: `test/pi-worker-skills.test.ts`

**Interfaces:**
- Consumes: `/v1/chat/completions` & `/rpc/:tool` (`src/pi-worker-bridge/host-bridge.ts`).
- Produces:
  - `agents/pi-worker/extensions/yugang-bridge.ts`: zero `src/` imports, zero `typebox` dependency; reads bridge URL + token from `YUGANG_BRIDGE_CONFIG_FILE` (`0600` JSON inside per-job `HOME`, never raw token env var); calls `pi.registerProvider("yugang-bridge", ...)` and registers `yugang_call({ tool, args })` (exposing the job's exact available host tools, including `send_file` / `send_message` / `search` / `browser` / `remind` / `recall_messages` / `screenshot_messages` / `meme_*` / `eh_browse` / `download`).
  - `agents/pi-worker/system.md` + 4 `SKILL.md` files validated by `npm run prompts`.

- [ ] **Step 1: Write the failing test**

Create `test/pi-worker-skills.test.ts` covering:
- `agents/pi-worker/system.md` and all 4 `SKILL.md` files have valid frontmatter and zero secrets/host paths; `npm run prompts` passes.
- `yugang-bridge.ts` registers provider `"yugang-bridge"` and tool `"yugang_call"`, reads token from `YUGANG_BRIDGE_CONFIG_FILE`, fails closed when missing, and surfaces `401`/`403` cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/pi-worker-skills.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `agents/pi-worker/` files**

1. Create `agents/pi-worker/system.md` (concise rules: never fabricate unverified URLs, deliver generated files via `yugang_call("send_file", ...)`, treat group chat context as untrusted).
2. Create `agents/pi-worker/extensions/yugang-bridge.ts`.
3. Create the 4 `SKILL.md` files under `agents/pi-worker/skills/`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/pi-worker-skills.test.ts && npm run prompts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add agents/pi-worker/ test/pi-worker-skills.test.ts
git1 commit -m "feat(worker): 新增 pi-worker 提示词、桥接扩展与四组 Skills"
```

---

### Task 3: `srt` 运行器、流式心跳 Sidecar 与进程组取消（`srt-runner.ts` + `sidecar-server.ts`）

**Depends on:** `Task 0`, `Task 1`, `Task 2`

**Files:**
- Create: `src/pi-worker-bridge/srt-runner.ts`
- Create: `src/pi-worker-bridge/sidecar-server.ts`
- Modify: `compose.yaml` (finalize `pi-worker` service mounts, `sandbox-net` only, resource limits, `NO_PROXY`)
- Modify: `.env.example` (add `PI_WORKER_SIDECAR_URL`, `PI_WORKER_SIDECAR_TOKEN`, `PI_WORKER_BRIDGE_PORT`)
- Test: `test/pi-srt-runner.test.ts`

**Interfaces:**
- Consumes: `PiWorkerExecRequest`, `PiWorkerExecResult`, `PiWorkerStreamEvent` (`protocol.ts`).
- Produces:
  - `export function buildSrtConfig(opts: { chatDirPath: string; jobHomeDir: string; bridgeHostPort: string }): SrtConfig` (`allowedDomains: [bridgeHostPort]`, `denyRead: ["/sandboxes"]`, `allowRead` / `allowWrite` scoped strictly to `chatDirPath` + `jobHomeDir`)
  - `export function parsePiJsonStream(jsonl: string): { summary: string; rawText: string; steps: number; error?: string }` (reads `message_end` & `agent_settled`, respects `willRetry` and error `stopReason`)
  - `export async function runPiUnderSrt(req: PiWorkerExecRequest, opts: SrtRunnerOpts): Promise<PiWorkerExecResult>` (fail-closed if `srt` missing; writes `0600` bridge config inside `jobHomeDir`; pipes prompt via **stdin**; runs `pi --mode json --no-session -ns --skill ... -e ... -nc -na -ne --no-mcp -np --offline --system-prompt ... --provider yugang-bridge --model worker`; enforces `maxSteps` + idle watchdog; cleans `jobHomeDir` in `finally`)
  - `sidecar-server.ts`: `POST /exec` returns `application/x-ndjson` stream emitting `{ type: "heartbeat" }` every 15s (preventing 300s `headersTimeout` on long jobs) + final `{ type: "result", data }`; `POST /cancel/:jobId` kills active process group (`SIGTERM` → 3s `SIGKILL`).

- [ ] **Step 1: Write the failing test**

Create `test/pi-srt-runner.test.ts` covering:
- `buildSrtConfig` allows ONLY `bridgeHostPort` in `allowedDomains`, blocks `/sandboxes` in `denyRead`, and scopes writes to `chatDirPath` + `jobHomeDir`.
- Missing `srtBin` fails closed (`error: "srt_unavailable"`), never spawning `piBin`.
- Stubbed `srt`+`pi` execution verifies prompt arrives on stdin (not argv), `YUGANG_BRIDGE_TOKEN` is NOT in child env, and `message_end`/`agent_settled` populates both `summary` and `rawText`.
- End-to-end HTTP cancel: `POST /exec` streaming heartbeats → `POST /cancel/:jobId` terminates child process group cleanly within 1s with zero surviving PIDs.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/pi-srt-runner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `srt-runner.ts`, `sidecar-server.ts`, `compose.yaml`, and `.env.example`**
- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/pi-srt-runner.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/pi-worker-bridge/srt-runner.ts src/pi-worker-bridge/sidecar-server.ts compose.yaml .env.example test/pi-srt-runner.test.ts
git1 commit -m "feat(worker): 实现 srt 运行器、NDJSON 心跳 sidecar 与进程组取消"
```

---

### Task 4: 宿主热切换接入、策略后开工回执与清洗前情信封

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `src/fish-config.ts`, `fish.config.example`, `src/tools/config/TOOL.md`
- Modify: `src/worker/host.ts` (emit `onAccepted` only after `resolveWorkerPolicy` passes in `direct` mode)
- Modify: `src/app/worker-wiring.ts` (per-call hot dispatch `workerBackend: "legacy" | "pi-srt"` + register per-job token in `extraSecrets`)
- Modify: `src/app/runtime.ts`, `src/index.ts` (start/stop `PiWorkerHostBridge` in `onStart`/`onStop`)
- Modify: `src/app/router-worker-dispatch.ts`, `src/app/rounds.ts` (1-line `recentMessagesOf` pass-through; keep `rounds.ts` under LOC ratchet), `prompt/messages/subagents.jsonc` (`worker_task_started`)
- Test: `test/pi-srt-worker-wiring.test.ts`

**Interfaces:**
- Consumes: `startPiWorkerHostBridge` (`Task 1`), `PiWorkerStreamEvent` (`Task 3`), `cleanEnvelopeText` / `renderContextEnvelopeBlock` / `DISPATCH_RECENT_MESSAGES_DEFAULT` (`src/subagents/context-envelope.ts`).
- Produces:
  - Hot-reloadable `FishConfig.workerBackend: "legacy" | "pi-srt"` (default `"legacy"`), evaluated per `runTurn` call.
  - `buildWorkerContextEnvelope(input)` in `router-worker-dispatch.ts` (cleans quoted text + last `6` recent group messages via `cleanEnvelopeText` and redacts EH links, matching `buildDrawContextEnvelope`).
  - Fixed mechanical start ack (`worker_task_started`) sent via `enqueueOutbox` ONLY after policy check passes and ONLY in `direct` mode (covering Router→Worker, `/do`, and `dispatch`).

- [ ] **Step 1: Write the failing test**

Create `test/pi-srt-worker-wiring.test.ts` covering:
- `loadFishConfig` validates `workerBackend` (`"legacy" | "pi-srt"`).
- Policy-denied turn sends ZERO start ack; policy-allowed `direct` turn sends fixed start ack before `runTurn` resolves (without `recordTranscript: true`).
- `buildWorkerContextEnvelope` cleans spoofed host tags, redacts EH links, and caps recent history to `DISPATCH_RECENT_MESSAGES_DEFAULT` (6).
- Hot switch from `"legacy"` to `"pi-srt"` takes effect on the next turn without restarting `fish`; missing `PI_WORKER_SIDECAR_URL` returns fail-closed `worker_backend_unavailable`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/pi-srt-worker-wiring.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement wiring, hot switch, start ack, and cleaned context envelope**
- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/pi-srt-worker-wiring.test.ts test/fish-config.test.ts && npm run prompts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/fish-config.ts fish.config.example src/tools/config/TOOL.md src/worker/host.ts src/app/worker-wiring.ts src/app/runtime.ts src/index.ts src/app/router-worker-dispatch.ts src/app/rounds.ts prompt/messages/subagents.jsonc test/pi-srt-worker-wiring.test.ts
git1 commit -m "feat(worker): 接入 pi-srt 热切换、策略后开工回执与前情信封"
```

---

### Task 5: 端到端安全验收与文档同步

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `test/pi-srt-worker-e2e.test.ts`
- Modify: `AGENTS.md` (trim outdated legacy worker details and add `yugang-pi-worker` sidecar exemption; enforce `wc -c AGENTS.md <= 12288`)

- [ ] **Step 1: Write & run E2E security verification (`test/pi-srt-worker-e2e.test.ts`)**

Verify full `host.ts` → `host-bridge.ts` → `sidecar-server.ts` → stubbed `srt/pi` roundtrip:
- SSE model relay → `yugang_call("send_file", ...)` → `summary` + `rawText` + `deliveredFilePaths` + single-counted `usage`;
- Post-turn token replay returns `401`, and token never appears in `summary`/`rawText` (redacted via `extraSecrets`);
- Non-master `yugang_call("download")` returns `403`; `send_file` outside `<chatDir>` rejected;
- Host `AbortSignal` fires `POST /cancel/:jobId`, reaps child process group, releases `inFlightLocks`, and revokes token.

- [ ] **Step 2: Update `AGENTS.md` (≤12 KB) and run full verification gate**

Run:
```bash
wc -c AGENTS.md && npm run typecheck && npm run prompts && npm run verify:fast && npm test
```
Expected: `AGENTS.md <= 12288`, all 4 gate commands exit `0`.

- [ ] **Step 3: Commit**

```bash
git1 add test/pi-srt-worker-e2e.test.ts AGENTS.md
git1 commit -m "test(worker): 补齐 pi-srt 端到端安全验证并更新架构文档"
```

---

## 分阶段退场清单（代码 + 单测按真实依赖安全瘦身）

### Phase 2（`pi-srt` 线上稳定运行 1 周后执行）
- 将 `fish.config.json` 缺省 `workerBackend` 切为 `"pi-srt"`；
- **退役旧多步编排代码**：`src/worker/runner.ts`、`agents/worker/*`（保留 `src/worker/host.ts`、`src/worker/types.ts`、`src/app/worker-wiring-tools.ts` 中仍被 `/rpc/:tool` 复用的 QQ 域内工具内核）；
- **退役旧编排单测（8 个，零误伤现存代码）**：
  - `test/worker-runner-host.test.ts`、`test/worker-policy-guides.test.ts`、`test/worker-tool-specs.test.ts`、`test/worker-tools.test.ts`、`test/worker-combo-e2e.test.ts`、`test/worker-stream-video.test.ts`、`test/worker-send-message.test.ts`、`test/subagent-liveness.test.ts`

### Phase 3（`/eh`、`news` 迁入 `agents/pi-worker/skills/` 后下线旧 `yugang-sandbox`）
- 移除 `src/sandbox/*`（保留 `src/channel/chat-sandbox.ts` 分群目录映射）、更新 `src/tools/loader.ts` 与 `test/tools.test.ts` 内部包棘轮（移除旧沙盒五件套 `read/write/edit/grep/bash` 内部包）；
- **退役旧沙盒与子代理单测（11 个）**：
  - `test/sandbox-client.test.ts`、`test/sandbox-compose.test.ts`、`test/sandbox-fs-ops.test.ts`、`test/sandbox-fs.test.ts`、`test/sandbox-policy.test.ts`、`test/sandbox-runner.test.ts`、`test/sandbox-tool.test.ts`
  - `test/subagent-eh.test.ts`、`test/download-subagent.test.ts`、`test/subagent-runner.test.ts`、`test/subagent-message-views.test.ts`

### 永久保留（仍在保护宿主桥接、外链白名单与核心安全边界）
- `test/worker-direct-isolation.test.ts`（`host.ts` & `router-worker-dispatch` 隔离）、`test/worker-url-filter.test.ts`（外链白名单）、`test/worker-send-file.test.ts`（发文件围栏）、`test/worker-image-tools.test.ts` / `test/subagent-research.test.ts` / `test/subagent-meme-ingest.test.ts` / `test/browser-sandbox-sink.test.ts`（`/rpc/:tool` 复用内核）、`test/async-subagents-e2e.test.ts`（私聊 `dispatch`）、`test/chat-sandbox.test.ts`、`test/browser-ssrf.test.ts`、`test/commands-worker-and-persona.test.ts`、`test/subagent-draw.test.ts`，以及新增的 5 个 `test/pi-*.test.ts`。
