# 单测快速验证定位回归与全量门禁提速实施计划（Stage ① 审查修订版）

> **For agentic workers:** Implement this plan task-by-task (or in 4 parallel isolated workspaces/worktrees for Tasks 1–4, followed by sequential merge and final `verify:gate` + `itbed:all` verification). Keep untouched workspace files (`scripts/comfy-tuner/*`) completely out of staging, check off each `- [ ]` step, and commit with `git1` (fallback `git`).

**Goal:** 将 `npm test` 全量墙钟耗时从 ~94 秒压降至 **≤ 20 秒**（提速 4.5× 以上，并使 `npm run verify:gate` 重新跑进 `spec/architecture.json` 规定的 `35s` SLO 预算内），把真进程多拍回放归位到 `itbed` 离线回放车道，在不丢失任何独有回归防线的前提下让单测回归快速确定性验证定位。

**Architecture:** 基于全仓 292 个测试文件的逐文件计时与 Stage ① 深度源码核查（`pi-worker heavy` task `c88c9661-204a-4309-bf5b-2f392bd46d50`），94s 墙钟由 **1 条 79.7s 真进程回放临界路径 + 一批悬空定时器（15s `debouncer` / 10s `fakeEventStream` / 10s 假 DevTools / 未关 `runtime` 适配器）、真 HTTPS 代理超时、49 亿次 DP 空转与高频子进程冷启动** 叠加造成。本计划拆分为**文件所有权 100% 不重叠**的四个任务：① 将单测内嵌的真进程 `replay.ts` 归位回放车道、用不可重试 `400` 消除 15s 重试退避并补齐 `async-jobs` 生命周期停机清场（完整保留 6 条轮引擎回归测试）；② 用 `debouncer.dropAll()`、本地 `CONNECT` 快速拒绝代理桩与相等串快路径消除四个 >10s 挂起/空转大户；③ 全链路贯穿 `killGraceMs`/`devtoolsReadyTimeoutMs`、清理假流与假 DevTools 悬空 `setTimeout` 并收紧沙盒超时；④ 为 `scripts/slang.ts` 注入显式路径上下文（禁 `process.exit`、防写穿 `var/slang.db`）并批处理收敛 ComfyUI Python 冷启动，最终通过 `verify:gate`（含 strict 类型棘轮）与 `itbed:all` 验收。

**Tech Stack:** Node.js `>=22.13` native TS strip-types、`node:test`、`scripts/itbed/` 离线回放、`scripts/referee/` 确定性裁判底盘。

**Spec & Stage ① Review Record:**
- **基线画像**：`pi-worker fast` 只读画像（`96e8aaf4-03d9-451c-bf96-be99f942a07d`，292 文件串行累计 473s / 并发墙钟 94s）。
- **Stage ① Reviewer**：`pi-worker heavy`（`c88c9661-204a-4309-bf5b-2f392bd46d50`，`Kimi-K3.1-Pro` `thinking: max`），共提出 6 项 Critical、6 项 Suggestion、1 项 Minor，**已全部吸纳进本修订版**（无未决项）：
  1. `scripts/slang.ts` 顶层固化 `SLANG_DB_PATH` 与 `process.exit()` → 改为显式注入 `paths` + `stdout/stderr` 上下文并返回退出码（Task 4）；
  2. `failed-run-queue` 与 `model-failure` 500/502 触发 15s 退避 → 改用不可重试 `400 invalid_request_error` 并在 `faux/model.ts` + 新独立回放场景 `model-failure-recover.json` 覆盖故障后恢复（Task 1）；
  3. `test/async-jobs.test.ts` 后半段 6 条轮引擎集成测试具独有防线 → **不删除用例**，改为在 `after()` 完整调用 `debouncer.dropAll()` + `stopEngage/stopNews/stopSlang/closeAdapters` 消除退出挂起（Task 1）；
  4. `test/models.test.ts` 10s 实为 `:661,:729` `fakeEventStream([[10_000, ...]])` 悬空 `setTimeout` → 补 `clearTimeout`/`unref` 清理 + ECDSA P-256 单例证书（Task 3）；
  5. `renderer-server` `onAbort`、`openWebSocket`、`within()` 与 `createFakeDevtools(delayListMs: 10_000)` 悬空定时器 → 全路径透传 `killGraceMs`/`devtoolsReadyTimeoutMs` 并清理测试定时器（Task 3）；
  6. `media-hardening`、`sandbox-runner`、`comfyui-setup` 设定有实测依据的诚实预算并补 `shutdownImageWorker()`（Task 3 / Task 4）；
  7. `group-member-meta` 保留 `state.ts` 装配守卫，使用真实方法名 `debouncer.dropAll()`（Task 2）；
  8. `worker-wiring-tools` `x_search` 实现带 `server.on("connect")` 快速 `502` 的本地代理桩，真实测穿 `xSearchProxy` 接线且 5 次调用 `<50ms`（Task 2）；
  9. `src/egress/policy.ts` 严控 LOC（当前 593 / 上限 600），只加 1 行 `a === b` 快路径 + 源码 `Uint32Array` 静态断言与短异构 `stopAt` 测试（Task 2）；
  11. 删除 `test/replay-chatlog-e2e.test.ts` 前先将其 3 行宵禁+跨预热引用+2h 间隔夹具迁入 `scripts/itbed/datasets/curfew-gap-smoke.jsonl` 并纳入回放车道（Task 1）；
  12. `scripts/itbed/replay-cli.ts` 为 `runReplayOrchestratorCli` 增加可选 supervisor DI，且最终门禁强制跑 `npm run verify:gate`（覆盖 `slotTypecheckRatchet` strict 棘轮）。

## Global Constraints

- **裁判底盘与受保护测试零削弱**：严禁修改或删减 `spec/architecture.json` 中 `protected_globs` / `assertion_delta_globs` 锁定的 9 类核心安全与契约测试；全仓零 `.skip` / `.todo` / `.only` 硬跳过。
- **生产默认行为、LOC 棘轮与 strict 类型棘轮零退化**：新增可选超时/宽限参数在未传或 `<= 0` / 非有限值时必须 100% 回退原生产常量；`src/egress/policy.ts` 严格 `<= 600` LOC；收口必过 `npm run verify:gate`（含 `03-typecheck-ratchet`）与 `test/no-embedded-prompts.test.ts`。
- **路径隔离铁律**：进程内化任何 `scripts/*.ts` CLI 时严禁依赖运行期改 `process.env.YUGANG_HOME` 动态影响已加载的 `src/paths.ts` 常量，必须通过显式 `paths` 参数贯穿所有读写口，杜绝污染宿主 `var/`。
- **主工作区无关改动隔离**：严禁触碰或暂存 `scripts/comfy-tuner/*`；每次提交显式 `git1 add` 指定文件，遵循 `type(scope): 中文祈使句`（≤50 字、无句号、无 AI 署名）。

## Review Focus

1. **`slang.ts` 进程内调用零 `process.exit`、零真实 `var/slang.db` 触碰**：在测试中检查宿主 `var/slang.db` mtime/不存在性保持不变，且错误参数返回非 0 退出码而不终止测试 runner（由 Task 4 锁定）。
2. **`afterFailedRun: "continue"` 在单测与 `itbed` 双侧真实生效**：`test/failed-run-queue.test.ts` 用不可重试 `400` 证明第一轮 `unanswered` 后第二轮 `queued` 立即变 `done`；`scripts/itbed/scenarios/model-failure-recover.json` 在真进程回放中证明 `400` 故障拍零伪造出站且下一拍正常回复（由 Task 1 锁定）。
3. **`async-jobs` 6 条轮引擎集成回归 100% 保留且退出零挂起**：保留全部 29+ 条用例（含私聊忙拦 `/new`、`preRegistered` 唤醒、`BurstMessage` 无 `chatKey`），仅靠完整生命周期 teardown 将耗时压下（由 Task 1 锁定）。
4. **悬空定时器彻底归零**：`debouncer.dropAll()`、`fakeEventStream` `clearTimeout`/`unref`、`within()` `finally clearTimeout`、`createFakeDevtools` socket/timer 销毁全部到位，单文件跑完立即退出不挂事件循环（由 Task 2 / Task 3 锁定）。
5. **全量 `verify:gate` 重新跑进 `35s` SLO**：`06-full-gate` 与 `03-typecheck-ratchet` 一次性全绿（由集成收口验证锁定）。

## File Structure

四个任务文件集合严格正交（零共享文件），支持 `Serial` 或 4 路独立工作区 `Parallel` 执行：

| 任务 | 独立文件所有权 | 实测基线 → 目标上限 |
| --- | --- | --- |
| **Task 1**（回放分层归位 + 不可重试故障快测 + `async-jobs` 句柄清场） | `scripts/itbed/faux/model.ts`、`scripts/itbed/scenarios/model-failure-recover.json`（新建）、`scripts/itbed/datasets/curfew-gap-smoke.jsonl`（新建）、`scripts/itbed/replay-cli.ts`、`test/failed-run-queue.test.ts`、`test/replay-feature-suite.test.ts`、`test/replay-chatlog-e2e.test.ts`（删）、`test/replay-cli.test.ts`、`test/async-jobs.test.ts` | `79.7s + 2.2s + 3.2s + 17.5s + 10.2s` → 合计 `< 3.5s` |
| **Task 2**（`debouncer.dropAll()` + `CONNECT` 快速代理桩 + `policy` 快路径） | `test/worker-wiring-tools.test.ts`、`test/repeat-echo.test.ts`、`test/group-member-meta.test.ts`、`src/egress/policy.ts`、`test/policy.test.ts` | `19.6s + 15.5s + 15.6s + 10.5s` → 合计 `< 2.0s` |
| **Task 3**（`models` 假流定时器 + `cdp`/`spawnCapture` 宽限透传 + `sandbox` 超时收紧） | `test/models.test.ts`、`renderer-server/cdp.mjs`、`test/renderer-server.test.ts`、`src/media/spawn-capture.ts`、`test/media-hardening.test.ts`、`test/sandbox-runner.test.ts` | `10.7s + 12.5s + 7.1s + 10.2s` → 合计 `< 9.0s`（并发分摊后 `< 4.5s`） |
| **Task 4**（`slang.ts` 显式路径 DI 进程内化 + `comfyui-setup` Python 批处理） | `scripts/slang.ts`、`test/slang-cli.test.ts`、`test/comfyui-setup.test.ts` | `5.9s + 9.4s` → 合计 `< 6.0s`（并发分摊后 `< 4.5s`） |

---

### Task 1: 回放分层归位、不可重试故障快测与 `async-jobs` 停机句柄清场

**Depends on:** `none`（可与 Task 2–4 并行）

**Files:**
- Modify: `scripts/itbed/faux/model.ts`
- Create: `scripts/itbed/scenarios/model-failure-recover.json`
- Create: `scripts/itbed/datasets/curfew-gap-smoke.jsonl`
- Modify: `scripts/itbed/replay-cli.ts:340-370,545-580`
- Modify: `test/failed-run-queue.test.ts:1-58`
- Modify: `test/replay-feature-suite.test.ts:1-157`
- Delete: `test/replay-chatlog-e2e.test.ts`
- Modify: `test/replay-cli.test.ts:130-210`
- Modify: `test/async-jobs.test.ts:95-120`

**Interfaces:**
- Consumes: `openFish`（`src/harness.ts`）、`runtime.*`（`src/app/runtime.ts`）
- Produces:
  - `runReplayOrchestratorCli(subcommand: string, args: readonly string[], deps?: ReplayOrchestratorCliDeps): Promise<number>`（`deps` 可选注入 `spawnDetachedSupervisor` / `runJobSupervisor`，默认行为不变）
  - `scripts/itbed/faux/model.ts` 支持当用户消息含 `"不可重试400故障"` 时返回 HTTP `400` JSON 错误（不触发 `pi-ai` 5xx 退避重试）

- [ ] **Step 1: 在 `faux/model.ts` 增加确定性 `400` 故障分支，新增 `model-failure-recover.json` 并加速 `test/failed-run-queue.test.ts`**

1. 在 `scripts/itbed/faux/model.ts` 现有 `"模型故障测试"`（返回 `500`）分支旁，新增匹配 `/不可重试400故障/` 返回 HTTP `400` `{"error":{"message":"400 invalid_request_error","type":"invalid_request_error"}}`。
2. 新建 `scripts/itbed/scenarios/model-failure-recover.json`：Step 1 `@bot` 发 `"触发不可重试400故障"`（`awaitIdle: true`），Step 2 `@bot` 发 `"故障后恢复提问"`（`awaitIdle: true`）；`expects` 断言日志出现模型错误且最终 `outbound` 收到恢复后的群回复（总耗时 `< 5s`）。
3. 修改 `test/failed-run-queue.test.ts:36-42`：将 4 条 `"upstream 502"` 替换为 1 条 `fauxAssistantMessage("err1", { stopReason: "error", errorMessage: "400 invalid_request_error" })` + 1 条 `fauxAssistantMessage("第二轮正常回复")`，保持 `firstRes.status === "unanswered"` 与 `secondRes.status === "done"` 断言不变。
Run: `/usr/bin/time -p node --test test/failed-run-queue.test.ts && node scripts/itbed/replay.ts scripts/itbed/scenarios/model-failure-recover.json`
Expected: `failed-run-queue.test.ts` PASS 且 `real < 0.80`（原 `17.5s`）；`model-failure-recover.json` PASS。

- [ ] **Step 2: 迁移 chatlog E2E 夹具至 `scripts/itbed/datasets/curfew-gap-smoke.jsonl` 并剥离单测内嵌 `replay.ts` 真进程调用**

1. 将 `test/replay-chatlog-e2e.test.ts` 中的 3 条 `03:00 宵禁 + 跨 warmup 引用 + +2h 间隔` 记录固化为静态数据集 `scripts/itbed/datasets/curfew-gap-smoke.jsonl`，在 `test/replay-feature-suite.test.ts` 中新增 1 个纯函数 `it` 校验 `curfew-gap-smoke.jsonl` 经 `loadChatlogLines` + `buildSlidingWindowPlan` 精确切出 `1 warmup + 2 beats`（`03:05` 与 `05:05`），然后删除 `test/replay-chatlog-e2e.test.ts` 与 `test/replay-feature-suite.test.ts:107-156` 的 79.7s `spawnSync` 真进程回放块（清理未用 import）。
2. 在 `scripts/itbed/replay-cli.ts` 为 `runReplayOrchestratorCli` 增加第 3 个可选参数 `deps?: { spawnDetachedSupervisor?: (jobDir: string) => number | undefined; runJobSupervisor?: (jobDir: string) => Promise<void> }`：当传入 `deps.spawnDetachedSupervisor` 时跳过真实子进程拉起并可同步写完假 worker 终态供 `wait`/`status`/`report`/`list` 完整走通编排落盘闭环；在 `test/replay-cli.test.ts:148-209` 改用该轻量注入测试 `run -> wait -> status -> report -> list`（保留 `:132` 1 次轻量 `--help` CLI 冒烟）。
Run: `/usr/bin/time -p node --test test/replay-feature-suite.test.ts test/replay-cli.test.ts`
Expected: PASS，合计 `real < 0.90`（原 `79.7s + 2.2s + 3.2s = 85.1s`）。

- [ ] **Step 3: 补齐 `test/async-jobs.test.ts` 完整停机清场（保留全部 6 条轮引擎集成回归用例）**

在 `test/async-jobs.test.ts:109-114` 的 `after(async () => { ... })` 中，完整补齐运行态句柄回收（按 `src/index.ts` 停机顺序）：
```ts
after(async () => {
  runtime.debouncer.dropAll();
  await runtime.stopAsyncJobs();
  await runtime.stopEngage();
  await runtime.stopNews();
  await runtime.stopSlang();
  await runtime.stopPiWorkerBridge();
  await runtime.closeAdapters();
  await runtime.closeFish();
  rmSync(WORK, { recursive: true, force: true });
});
```
不删减任何一条测试用例，检查文件内若有遗留 `debouncer` 待发窗口也在对应测试收尾 `runtime.debouncer.dropAll()`。
Run: `/usr/bin/time -p node --test test/async-jobs.test.ts`
Expected: 全部用例 PASS，`real < 2.00`（原 `10.2s`）。

- [ ] **Step 4: Commit Task 1**

```bash
G=$(command -v git1 || echo git)
"$G" add scripts/itbed/faux/model.ts scripts/itbed/scenarios/model-failure-recover.json scripts/itbed/datasets/curfew-gap-smoke.jsonl scripts/itbed/replay-cli.ts test/failed-run-queue.test.ts test/replay-feature-suite.test.ts test/replay-cli.test.ts test/async-jobs.test.ts
"$G" rm -f test/replay-chatlog-e2e.test.ts
npm run typecheck && npm run itbed:self-test
"$G" commit -m "test(replay): 剥离单测内嵌真进程回放并修复运行态测试句柄泄漏"
```

---

### Task 2: 清除 `debouncer` 15s 悬空句柄、`x_search` 外网超时与 `policy` 大串空转

**Depends on:** `none`（可与 Task 1、3、4 并行）

**Files:**
- Modify: `test/worker-wiring-tools.test.ts:312-430`
- Modify: `test/repeat-echo.test.ts:250-361`
- Modify: `test/group-member-meta.test.ts:890-910`
- Modify: `src/egress/policy.ts:555-565`
- Modify: `test/policy.test.ts:143-155`

**Interfaces:**
- Consumes: `debouncer.dropAll()`（`src/channel/debounce.ts:279`）、`xSearchProxy`（`src/app/worker-wiring-tools.ts`）、`longestCommonSubstring`（`src/egress/policy.ts`）
- Produces: `longestCommonSubstring` 保持签名不变、`src/egress/policy.ts` 总行数严格 `<= 600`（预计 594 行）。

- [ ] **Step 1: 为 `test/worker-wiring-tools.test.ts` 的 `x_search` 挂载本地快速拒绝 `CONNECT` 代理服务器**

在 `test/worker-wiring-tools.test.ts:312` 用例内，用 `node:http` 启动一个绑定 `127.0.0.1:0` 的本地代理服务器：
- 同时监听普通请求 `(req, res) => { res.writeHead(502); res.end("bad gateway"); }` 与 `server.on("connect", (_req, clientSocket) => { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); clientSocket.end(); })`；
- 将 `http://127.0.0.1:${port}` 作为 `xSearchProxy` 传入 `stubToolPackage({ ..., xSearchProxy })`（真实测穿生产 `worker-wiring-tools.ts` 的 `xSearchProxy` + `unlimitedQuotas: true` 接线），并在 `finally` 中 `proxyServer.closeAllConnections?.(); proxyServer.close()`；
- 5 次 `xSearch.execute` 每次毫秒级返回上游连接失败而非 `x_search_used` 额度拦截。
Run: `/usr/bin/time -p node --test test/worker-wiring-tools.test.ts`
Expected: PASS，`real < 0.80`（原 `19.6s`）。

- [ ] **Step 2: 用 `debouncer.dropAll()` 清除 `repeat-echo.test.ts` 与 `group-member-meta.test.ts` 的 15s 悬空防抖定时器**

1. `test/repeat-echo.test.ts`：在 `makeRig` 返回对象新增 `dispose: () => { pipeline.repeatEcho.dispose(); pipeline.debouncer.dropAll(); }`，把各用例末尾的 `rig.pipeline.repeatEcho.dispose()` 统一改为 `rig.dispose()`；将 `:328-360` 延迟发送用例的 `delayMs: 40` + `sleep(120)` 收紧为 `delayMs: 15` + `sleep(45)`。
2. `test/group-member-meta.test.ts`：**完整保留 `state.ts` 顶层导入与 `:930` 装配守卫不删**；在 `:893` `pipeline：debounce 路径（@ 轮进 15 秒窗口）` 用例中用 `try { ... } finally { rig.pipeline.debouncer.dropAll(); }` 清除 15 秒定时器（同时检查同文件其余 `makeRig` 用例若有进 `window` 的一并 `dropAll()`）。
Run: `/usr/bin/time -p node --test test/repeat-echo.test.ts && /usr/bin/time -p node --test test/group-member-meta.test.ts`
Expected: 均 PASS，各自 `real < 0.80`（原 `15.5s` / `15.6s`）。

- [ ] **Step 3: 为 `src/egress/policy.ts` `longestCommonSubstring` 增加 1 行相等串快路径并补齐 `Uint32Array` 守卫**

1. 在 `src/egress/policy.ts:557` 增加 1 行（确认 `wc -l src/egress/policy.ts <= 596`，严守 `600` LOC 上限）：
   ```ts
   if (a === b) return stopAt !== undefined ? Math.min(a.length, stopAt) : a.length;
   ```
2. 在 `test/policy.test.ts:148`：保留 `longestCommonSubstring(big, big) === 70_000`，新增 `longestCommonSubstring(big, big, 24) === 24`（验证快路径遵守 `stopAt`）、一条异构串 `longestCommonSubstring("前缀" + "a".repeat(200), "后缀" + "a".repeat(200), 24) === 24` 早退验证，以及读取 `src/egress/policy.ts` 断言 `longestCommonSubstring` 内部使用 `Uint32Array`（绝不退回 `Uint16Array`）。
Run: `wc -l src/egress/policy.ts && /usr/bin/time -p node --test test/policy.test.ts`
Expected: `policy.ts <= 600` 行，PASS，`real < 0.50`（原 `10.5s`）。

- [ ] **Step 4: Commit Task 2**

```bash
G=$(command -v git1 || echo git)
"$G" add test/worker-wiring-tools.test.ts test/repeat-echo.test.ts test/group-member-meta.test.ts src/egress/policy.ts test/policy.test.ts
npm run typecheck && node --test test/no-embedded-prompts.test.ts
"$G" commit -m "perf(test): 清理防抖悬空定时器并加速外网代理桩与公共子串快路径"
```

---

### Task 3: 修复 `models` / `renderer` 悬空长定时器并参数化子进程宽限期

**Depends on:** `none`（可与 Task 1、2、4 并行）

**Files:**
- Modify: `test/models.test.ts:418-600,655-740`
- Modify: `renderer-server/cdp.mjs:285-330,465-607`
- Modify: `test/renderer-server.test.ts`
- Modify: `src/media/spawn-capture.ts:15-95,120-144`
- Modify: `test/media-hardening.test.ts:70-155,600-631`
- Modify: `test/sandbox-runner.test.ts:260-330,435-465,650-688`

**Interfaces:**
- Consumes: none
- Produces:
  - `spawnCapture(command, args, options: { timeoutMs: number; signal?: AbortSignal; maxBytes?: number; killGraceMs?: number; closeGraceMs?: number }): Promise<CaptureResult>`（未传或 `<= 0` / 非有限值时回退 `1500` / `2000`）
  - `renderHtmlToPngViaCdp(html, opts?: { ..., killGraceMs?: number, devtoolsReadyTimeoutMs?: number, httpConnectTimeoutMs?: number })`（全路径贯穿 `onAbort`、`teardownRenderProcess`、`launchChromium`、`fetchPageWsUrl`、`openWebSocket`，未传或 `<= 0` 回退原常量）

- [ ] **Step 1: 修复 `test/models.test.ts` `fakeEventStream` 10s 悬空定时器并复用 ECDSA 自签证书**

1. 在 `test/models.test.ts:658-665` 修改 `fakeEventStream`：当 `for-await` 消费者提前结束（`finally` / `return()`）时立即 `clearTimeout`，同时对 `setTimeout` 调用 `timer.unref()`，彻底消除 `:729` `fakeEventStream([[10_000, ...]])` 在 30ms 超时落定后继续把进程挂住 10 秒的问题。
2. 将 `:424` 与 `:527` 两处 `openssl req -x509 -newkey rsa:2048` 提取为文件级惰性单例（ECDSA `prime256v1` 生成 1 次复用，`after()` 清理）。
Run: `/usr/bin/time -p node --test test/models.test.ts`
Expected: PASS，`real < 1.20`（原 `10.7s`）。

- [ ] **Step 2: 全路径透传 `renderer-server/cdp.mjs` 宽限/超时参数，并清除 `test/renderer-server.test.ts` 悬空定时器**

1. 在 `renderer-server/cdp.mjs`：
   - 定义 `const posOr = (v, d) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);`；
   - `teardownRenderProcess(child, conn, userDataDir, killGraceMs)` 传 `posOr(killGraceMs, KILL_GRACE_MS)` 给 `killProcessGroup`；
   - `renderHtmlToPngViaCdp(html, opts = {})` 解析 `graceMs = posOr(opts.killGraceMs, KILL_GRACE_MS)`、`readyMs = posOr(opts.devtoolsReadyTimeoutMs, DEVTOOLS_READY_TIMEOUT_MS)`、`connectMs = posOr(opts.httpConnectTimeoutMs, HTTP_CONNECT_TIMEOUT_MS)`，同时传给 `onAbort` 的 `killProcessGroup(child, graceMs)`、`launchChromium`、`fetchPageWsUrl`、`openWebSocket` 与 `finally` 的 `teardownRenderProcess(child, conn, userDataDir, graceMs)`。
2. 在 `test/renderer-server.test.ts`：
   - 修改 `within(p, ms)`：用 `let timer; try { return await Promise.race([...]); } finally { clearTimeout(timer); }` 避免胜出后残留超时器；
   - 修改 `createFakeDevtools`：记录所有 `delayListMs` 创建的 `setTimeout`（并 `.unref()`），在 `server.on("close")` 中全部 `clearTimeout`；
   - 对文件内所有测 `ignoreSigterm`、silent 启动超时、慢 `/json/list` 的 `renderHtmlToPngViaCdp` / server 用例传入 `killGraceMs: 60`、`devtoolsReadyTimeoutMs: 120`、`httpConnectTimeoutMs: 120`，并将固定长 `sleep` 改为 `until(...)` 短步轮询。
Run: `/usr/bin/time -p node --test test/renderer-server.test.ts`
Expected: PASS，`real < 2.20`（原 `12.5s`）。

- [ ] **Step 3: 参数化 `spawnCapture` 宽限期并收紧 `media-hardening.test.ts` 与 `sandbox-runner.test.ts`**

1. `src/media/spawn-capture.ts`：`options` 新增可选 `killGraceMs?: number; closeGraceMs?: number`，用 `options.killGraceMs !== undefined && Number.isFinite(options.killGraceMs) && options.killGraceMs > 0 ? options.killGraceMs : SIGKILL_GRACE_MS`（`closeGraceMs` 同理）；在 `test/media-hardening.test.ts` 对应两个用例传 `killGraceMs: 80`（断言 `elapsed >= 60`）与 `closeGraceMs: 100`（断言 `elapsed < 1500`），并在文件级 `test.after(() => shutdownImageWorker())` 确保 worker 线程立即回收。
2. `test/sandbox-runner.test.ts`：核查 `:267, :314, :443, :659-685` 等含 `sleep` / 子进程超时的用例，将单次超时参数与 `sleep` 秒数在保持进程互斥/超时信号确定性的前提下按比例收紧（如 `sleep 0.4` → `sleep 0.08`、`timeoutMs: 1000` → `250`）。
Run: `/usr/bin/time -p node --test test/media-hardening.test.ts && /usr/bin/time -p node --test test/sandbox-runner.test.ts`
Expected: 均 PASS，`media-hardening.test.ts` `real < 3.80`（原 `7.1s`），`sandbox-runner.test.ts` `real < 4.50`（原 `10.2s`）。

- [ ] **Step 4: Commit Task 3**

```bash
G=$(command -v git1 || echo git)
"$G" add test/models.test.ts renderer-server/cdp.mjs test/renderer-server.test.ts src/media/spawn-capture.ts test/media-hardening.test.ts test/sandbox-runner.test.ts
npm run typecheck && node --test test/no-embedded-prompts.test.ts
"$G" commit -m "perf(test): 清除假流悬空定时器并参数化子进程回收宽限"
```

---

### Task 4: `scripts/slang.ts` 显式路径 DI 进程内化与 `comfyui-setup` 冷启动收敛

**Depends on:** 代码修改与 Task 1–3 零文件重叠（可并行开发；合入全部任务后跑 Step 3 全量 `verify:gate` 验收）

**Files:**
- Modify: `scripts/slang.ts`
- Modify: `test/slang-cli.test.ts`
- Modify: `test/comfyui-setup.test.ts`

**Interfaces:**
- Consumes: `SlangStore`（`src/slang/store.ts`）、`scripts/comfy-manifest/manifest_tool.py`
- Produces:
  ```ts
  export interface SlangCliContext {
    readonly paths: {
      readonly repoRoot: string;
      readonly dataHome: string;
      readonly slangDbPath: string;
      readonly syncLogPath: string;
      readonly promptRoot: string;
    };
    readonly env?: NodeJS.ProcessEnv;
    readonly stdout?: (line: string) => void;
    readonly stderr?: (line: string) => void;
  }
  export async function runSlangCli(argv: readonly string[], ctx?: Partial<SlangCliContext>): Promise<number>;
  ```

- [ ] **Step 1: 重构 `scripts/slang.ts` 为显式路径上下文驱动（零 `process.exit`、零顶层固化路径泄漏）并加速 `test/slang-cli.test.ts`**

1. 在 `scripts/slang.ts`：
   - 构造 `resolveSlangCliContext(ctx)`：未传 `ctx.paths` 时才默认使用 `src/paths.ts` 的 `{ repoRoot: REPO_ROOT, dataHome: DATA_HOME, slangDbPath: SLANG_DB_PATH, syncLogPath: SLANG_SYNC_LOG_PATH, promptRoot: PROMPT_ROOT }`；**所有 `cmd*` 与内部 helper 统一从传入的 `resolvedCtx.paths` 取数据库、同步日志、`fish.db`（`join(paths.dataHome, "fish.db")`）、配置与种子默认路径**，禁止在函数体内直接读顶层 `SLANG_DB_PATH` / `DATA_HOME`；
   - 将所有 `process.exit(code)` 改为返回数值退出码（或抛带 `exitCode` 的内部控制错误由 `runSlangCli` 捕获转退出码并写 `resolvedCtx.stderr`）；
   - 文件底部加 `if (import.meta.main) { process.exitCode = await runSlangCli(process.argv.slice(2)); }`。
2. 在 `test/slang-cli.test.ts`：
   - 将 `runSlangCli` / `runSlangCliAsync` 测试辅助函数改为按 `envOverrides` 显式派生隔离临时 `paths`（`dataHome`、`slangDbPath`、`syncLogPath`）直接 `await runSlangCli(args, { paths, env, stdout, stderr })`；
   - 保留 **1 条** 真实 `spawnSync(process.execPath, [CLI_PATH, "--stats"], ...)` 子进程冒烟用例验证 `import.meta.main` CLI 入口完好，并加断言确认仓库根 `var/slang.db` 未被测试创建或改写。
Run: `/usr/bin/time -p node --test test/slang-cli.test.ts`
Expected: PASS，`real < 1.80`（原 `5.9s`）。

- [ ] **Step 2: 批处理收敛 `test/comfyui-setup.test.ts` 中的串行子进程冷启动**

核查 `test/comfyui-setup.test.ts` 中所有 `runCmd` / `spawnSync` 慢点（包括 `:490-555` 的多次 `manifest_tool.py` 调用与前段 `sync_git_repo` / bash 脚本重复启动）：
- 对 `check-launch-args`（1 次合法 + 4 次非法）与 `fingerprint` 确定性比对，保留 1 次真实 `runCmd(PYTHON_BIN, [MANIFEST_TOOL, ...])` CLI 调用，其余合并进单次 `python3 -c` 进程内调用 `manifest_tool` 函数批量断言；
- 对同测试内可合并的临时 git fixture 初始化用 `git init` 单进程脚本批建替代十余次逐条 `spawnSync("git", ...)`。
Run: `/usr/bin/time -p node --test test/comfyui-setup.test.ts`
Expected: PASS，`real < 4.50`（原 `9.4s`）。

- [ ] **Step 3: Commit Task 4（及全任务合入后的终局 SLO 门禁验收）**

```bash
G=$(command -v git1 || echo git)
"$G" add scripts/slang.ts test/slang-cli.test.ts test/comfyui-setup.test.ts
npm run typecheck
"$G" commit -m "perf(test): 支持热梗 CLI 显式路径进程内测试并收敛 ComfyUI 子进程冷启动"
```

全任务合并后必跑终局验收：
```bash
/usr/bin/time -p npm test
npm run verify:gate
npm run itbed:all
```
Expected:
- `npm test`：`0 fail / 0 todo / 0 cancelled`，总墙钟 **`real <= 20.0s`**（从 94s 降至 20s 以内）；
- `npm run verify:gate`：`[VERIFY-GATE] PASS`（含 `00-guard`、`01-ast-grep`、`02-arch-contracts`、`03-typecheck-ratchet`、`04-prompts`、`06-full-gate <= 35000ms`）；
- `npm run itbed:all`：全部假模型回放场景（含新增 `model-failure-recover.json`）100% PASS。
