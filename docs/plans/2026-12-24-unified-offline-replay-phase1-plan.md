# Unified Production-Parity Offline Replay (Phase 1) Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Upgrade `scripts/itbed/` into 鱼缸's sole production-parity offline replay entry (`npm run replay`), running the real `src/index.ts` process driven exclusively by real inbound OneBot messages with declarative per-tool `mock` / `real` execution, optional real/faux models and draw sidecars, migrated chatlog style-replay + cost reporting, retirement of `scripts/local-driver.ts` / `scripts/style-replay.ts` / `scripts/style-replay-mock.ts`, and synchronized replay skills.

**Architecture:** Every offline replay boots the real `src/index.ts` process inside an isolated `<sandbox>/runtime` directory wired to local `faux/napcat.ts` (zero real QQ traffic, zero writes to repo `var/` or `config/`). A strictly env-gated, fail-closed replay layer (`src/app/replay-tool-policy.ts`, `src/app/replay-hooks.ts`, `src/app/replay-control.ts`) activates ONLY when `YUGANG_REPLAY=1` and `YUGANG_CONTAINER !== "1"`, wrapping `FishOptions.wrapToolExecute` for declarative per-tool `mock` (valid `pi-durable` `{ output: [{ type: "text", text }] }` fake success) vs `real` execution with redacted `tool-calls.jsonl` logging, plus a Bearer-authenticated loopback control server (`POST /clock`, `POST /flush-beat` with `expectMessageIds`, `GET /idle` covering conversations, async jobs, debouncer, shards, and outbox) so both message-stream scenarios (e.g., real `/chat-draw` commands) and historical chatlog style replays run through the exact production pipeline without scenario flags, race conditions, or idle timer waits.

**Tech Stack:** Node.js >=22.13 native TypeScript (`node:test`, `node:http`, `node:child_process`), `@earendil-works/pi-durable`, existing `scripts/itbed/` harness, `scripts/cost.ts`, `scripts/style-eval.ts`.

**Spec:** User requirements confirmed in session `1ee53915-b2b3-4e8c-9885-c0709d9285f8` (2026-12-24):
1. 100% production-parity offline replay: zero scenario-flag hacks in fish runtime; features like `/chat-draw`, `/切换人格`, friend-private, master-private, and allowed-group flows are triggered strictly by injecting real inbound messages.
2. Declarative per-tool `mock` (fake success) vs `real` execution policy (`default`, `mock[]`, `real[]`) with structured `tool-calls.jsonl` trace (covering the main-fish tool surface; internal subagent tools are not in `tool-calls.jsonl`).
3. Two-phase unification: Phase 1 makes `scripts/itbed/` (`npm run replay`) the sole offline replay entry, migrates `style:replay` + commit `3a7cfcb`'s mock/cost/model-override features, retires `scripts/local-driver.ts` + `scripts/style-replay.ts` + `scripts/style-replay-mock.ts`, updates all replay skills, and verifies `/chat-draw` offline; Phase 2 (separate plan later) migrates `scripts/e2e-prompt-behavior.ts`, `scripts/real-model-smoke.ts`, and `scripts/news-real-model-smoke.ts`.

## Global Constraints

- **Fail-closed production guard (C9, S3):** Replay hooks (`wrapToolExecute`, `tool-calls.jsonl`, `replayNow()`, `manualBeats`, dummy `renderQqScreenshot`) and the loopback control server MUST require `YUGANG_REPLAY=1` AND MUST refuse activation whenever `YUGANG_CONTAINER === "1"`. Normal production startup has zero behavior change, zero extra open ports, and zero overhead. Loopback control server requires a per-run random Bearer token (`YUGANG_REPLAY_CONTROL_TOKEN`).
- **Clock boundary (C9, S14):** `FishOptions.now`, `drain` expiry/retry backoff, `remind`, and `usage.append` (`src/app/rounds.ts:1170`) MUST stay on real `Date.now()`. `replayNow()` is used ONLY for `roundNow` / `referenceNow` (`src/app/rounds.ts:1273,1530`), `engage` curfew/window rendering, and style-hint ledger timestamps — preventing expired command receipts, broken retry timers, premature reminders, or historical usage date buckets.
- **Entry & assembly guards untouched (C10):** Do NOT modify `src/index.ts` (guarded by `test/index-registration.test.ts`) or `src/harness.ts` (guarded by `test/harness-assembly.test.ts`). Wire replay control server startup/shutdown inside `startEngage()` / `stopEngage()` in `src/app/runtime.ts:419-428`. Do NOT alter tool manifests or `sessionToolChangeFor` isolation (`test/tools.test.ts`).
- **Secret, env, & media isolation (C8, S2, S13):**
  - Never copy `config/auth.json` or `.env` into `<sandbox>`. In `--model real` / `<provider>/<model>` mode, symlink `config/auth.json` into `<sandbox>/runtime/config/auth.json` and write an isolated copy of `config/models.json` into `<sandbox>/runtime/config/models.json`. Default `config` tool to `mock` in chatlog replay; no tool writes `auth.json`.
  - Explicitly clear leaked shell env vars (`COMFYUI_URL`, `LOCAL_DRAW_LLM_URL`, `RENDERER_URL`, `SANDBOX_URL`, `BROWSER_SERVER_URL`, `BROWSER_SERVER_TOKEN`) in `launch.ts` `fishEnv` unless explicitly passed via CLI.
  - NEVER symlink or point `MEDIA_ROOT` at a real media directory (`cleanupExpiredMedia` deletes >7-day files). For `--media-root`, copy ONLY referenced images into sandbox-private assets served by `faux/napcat.ts` and inject them as real OneBot `image` segments.
- **`pi-durable` tool return contract:** Mocked tools MUST return `{ output: [{ type: "text", text: string }] }` (`src/tools/timeout.ts:86`, `src/subagents/draw/dispatch-tool.ts:292`), never `{ content: string }`.
- **Backward compatibility:** `npm run itbed:self-test`, `npm run itbed:smoke`, `npm run itbed:all`, `npm run style:replay`, and `test/e2e-runner.test.ts` MUST stay green.
- **Verification gates & Git:** Final branch passes `npm run typecheck`, `npm run prompts`, `npm run itbed:self-test`, `npm run itbed:all`, and `npm test`. Use `git1` (fallback `git`), commit format `type(scope): 中文祈使句` (<=50 chars, no trailing period, no AI co-author).

## Review Focus

1. **Tool policy conflict, unknown tool name, & container fail-closed guard (C11, S3):** Same tool in both `mock` and `real`, misspelled/unknown tool name (e.g., `"say_word"`), malformed JSON, or `YUGANG_CONTAINER=1` → fail fast before serving any traffic, never silently mock/pass unintended tools (pinned in Task 1 `test/replay-tool-policy.test.ts`).
2. **`--model real` secret isolation, env hygiene, & `byGroup`/`fallbacks` override (C8, S2, S4):** `prepareSandboxModelConfig` copies `models.json` (clearing `models.byGroup[*].main` and `models.fallbacks.main` on explicit `--model`), symlinks `auth.json`, never touches repo files; `launch.ts` strips leaked host `COMFYUI_URL`/`LOCAL_DRAW_LLM_URL`/`RENDERER_URL`/`SANDBOX_URL`/`BROWSER_*`; `--media-root` copies referenced files without modifying source dir (pinned in Task 4 `test/replay-launch-config.test.ts`).
3. **Strict `GET /idle` & `POST /flush-beat` synchronization (C1, C2, C3, C4):** `awaitIdle` must wait across debouncer 15s windows, queued shards + `pendingShards`, `asyncJobs` (`jobs`/`pending`/`pumpTasks`), busy conversations, AND non-empty `OutboxDoc` / `sending` state (requiring 2 consecutive idle polls); `/flush-beat` must wait for `expectMessageIds`, reject busy state cleanly (`"busy"`), validate monotonic outcome `seq`, and run with `manualBeats: true` so clock jumps >3600s never trigger premature tick flushes (pinned in Task 2 `test/replay-control.test.ts`).
4. **Faux draw sidecars verified against REAL production clients (C5, C6):** `faux/local-draw-llm.ts` returns pure-English `draw` tool call verified by running real `planLocalChatDraw`; `faux/comfyui.ts` pre-populates `/object_info/:cls` from repo backends + `CHARACTERS`, infers output node (`SaveImage`→`output`, `PreviewImage`→`temp`) from submitted graph, returns valid `status` + PNG (`image/png`, valid IHDR ≤4096), verified by running real `execGraph` (pinned in Task 3 `test/replay-faux-sidecars.test.ts`).
5. **Clock isolation & `faux/napcat.ts` fidelity (C7, C9, S7, S14, S16):** Setting `POST /clock` to a historical or future timestamp must NOT expire outbox command receipts or pollute usage date buckets (real `Date.now()` kept for `FishOptions.now`/drain/usage); `set_msg_emoji_like` records to `outbound.jsonl`; chatlog `react` increments `reactedCount` without inflating `spokeCount`; persona switch `/切换人格` outbound lines are excluded from Beat 1 metrics via post-switch offset (pinned in Task 2 `test/replay-control.test.ts`, Task 3 `test/replay-faux-sidecars.test.ts`, and Task 6 `test/replay-chatlog-e2e.test.ts`).

---

## File Structure

| Action | File | Responsibility |
| --- | --- | --- |
| Create | `src/app/replay-tool-policy.ts` | Pure, zero-IO per-tool `mock`/`real` policy parser, conflict & registered-tool validator (`validateReplayToolPolicyNames`), `resolveToolMode`, `mockToolResult`, and `makeMockToolOutput` (`{ output: [{ type: "text", text }] }`). |
| Create | `src/app/replay-hooks.ts` | Fail-closed env-gated replay hooks (`YUGANG_REPLAY=1`, refused when `YUGANG_CONTAINER=1`): `createReplayToolHooksFromEnv()`, redacted `tool-calls.jsonl` logger (reusing secret-redaction rules, not `sanitizeExternalText`), dummy `renderQqScreenshot` stub when `screenshot_messages` is mocked, `replayNow()` / `setReplayNowOverride()`, and `isReplayManualBeatsEnabled()`. |
| Create | `src/app/replay-control.ts` | Env-gated (`YUGANG_REPLAY=1` + `YUGANG_REPLAY_CONTROL_PORT`, refused when `YUGANG_CONTAINER=1`) Bearer-authenticated loopback (`127.0.0.1`) HTTP control server: `GET /health`, `POST /clock`, `POST /flush-beat` (with `expectMessageIds` wait + monotonic `seq`), `GET /idle` (full idle check across conversations, `asyncJobs`, `debouncer`, `engageNext`, `OutboxDoc`/`sending`, plus `UsageDoc` snapshot). |
| Modify | `src/app/boot.ts` | Wire `createReplayToolHooksFromEnv()` (`wrapToolExecute`, optional dummy `renderQqScreenshot`), validate policy tool names against `fish.toolNames` right after `openFish()` (C11); keep `FishOptions.now` on real `Date.now()` (C9). |
| Modify | `src/app/rounds.ts` | Use `replayNow()` ONLY for `roundNow` snapshots (L1273, L1530) while keeping `usage.append` (L1170) on real `Date.now()` (S14); compute `silentTag` & `assistantCalls` from entry delta (`beforeCount` → `afterView`, S5) and store monotonic `{ seq, status, spokeCount, silentTag, assistantCalls }` in `lastRoundOutcomeOf(chatKey)`. |
| Modify | `src/channel/engage-next.ts` | Add `manualBeats?: boolean` on `EngageNextDeps` (C3: tick skips auto `freeBeat`), plus `flushNow(chatKey)` (C1: returns `"busy" | "empty" | "skipped" | "flushed"`, increments `pendingShards`), `pendingShardIds(chatKey)` (C2), and `hasPendingWork()` (C4). |
| Modify | `src/channel/debounce.ts` | Add `hasPending(): boolean` on debouncer (C4). |
| Modify | `src/app/async-jobs.ts` | Add `isIdle(): boolean` and `pendingTotal(): number` using real `jobs`, `pending`, `pumpTasks` fields (C4). |
| Modify | `src/app/runtime.ts` | Pass `now: replayNow` & `manualBeats: isReplayManualBeatsEnabled()` to `createEngageNext`; start replay control server in `startEngage()` after `engageNext.start()` and close in `stopEngage()` (C10). |
| Modify | `scripts/itbed/faux/napcat.ts` | Record `set_msg_emoji_like` to `outbound.jsonl`; accept `eventAt`, `senderRole`, `senderTitle`, `seedQuoted`; dynamically register unknown injected `userId` into roster; hash non-numeric `userId`; start `messageIdSeq` at `900_000_000` (S7); support `--master <id>` and `--assets <dir>`. |
| Create | `scripts/itbed/faux/comfyui.ts` | Loopback faux ComfyUI server pre-populating `/object_info/:cls` from repo backends + `CHARACTERS`, inferring output node (`SaveImage`→`output`, `PreviewImage`→`temp`) from submitted graph, serving valid `status` + PNG (`image/png`, valid IHDR ≤4096) matching `src/tools/draw/engine.ts` (C6). |
| Create | `scripts/itbed/faux/local-draw-llm.ts` | Loopback faux local uncensored LLM server serving `POST /v1/chat/completions` returning valid pure-English `draw` tool call matching `planLocalChatDraw` (`src/tools/draw/local-llm.ts:992-1023`, C5). |
| Create | `scripts/itbed/sandbox-config.ts` | Pure, testable sandbox config module extracted from `launch.ts` (S9): `prepareSandboxModelConfig`, `buildIsolatedFishEnv` (clears leaked host env vars, S2), `stageReferencedMediaAssets` (copies only referenced images into sandbox assets without touching source dir, C8). |
| Create | `scripts/itbed/replay-pricing.ts` | Pure model-ref validation (`listReplayModelRefs`, `parseReplayModelSpec`, `resolveReplayModelRef`), `readToolCallLog`, `summarizeReplayToolCalls`, and Token/Cost summary & Markdown rendering (reading sandbox `var/usage` + `UsageDoc` via `scripts/cost.ts`, S4). |
| Modify | `scripts/itbed/launch.ts` | Consume `sandbox-config.ts`; add `--model faux\|real\|<provider>/<model>`, `--tool-default`, `--mock-tools`, `--real-tools`, `--groups`, `--master-qq`, `--assets-dir`, `--manual-beats`, `--faux-draw`, `--comfy-url`, `--local-draw-llm-url`, `--control-port`; generate random `YUGANG_REPLAY_CONTROL_TOKEN`; emit `toolCalls`, `controlUrl`, `controlToken`, `modelMode`, `mainModelId` in `[itbed-ready]`. |
| Modify | `scripts/itbed/assert.ts` | Add `kind: "tool"` assertion source against `tool-calls.jsonl` entries (`tool`, `mode`, `ok`, `argsSummary`, `resultSummary`, `error`). |
| Modify | `scripts/itbed/driver.ts` | Support scenario `model`, `toolPolicy` (process-wide, validated via `parseReplayToolPolicy`), `fauxDraw`, `groups`, `masterQq`; step `awaitIdle` (two consecutive `GET /idle` polls), `idleTimeoutMs`, `clockMs`; allow `--timeout-ms` up to `600_000` (S1); 7-port free allocation (stride 8); Token/Cost + Tool Call summary; export `runDriverCli`. |
| Create | `scripts/itbed/chatlog-replay.ts` | Real-process historical chatlog replay engine: pure helpers (`parseReplayArgs`, `buildReplayBeatsFromChatlog`, `createReplayRoundCollector`, `isSilentReplyText`, `renderReplayReport`, etc.) + `runChatlogReplay()` driving `launch.ts --serve --manual-beats` via `/clock`, `/inject` (with `seedQuoted` + staged image segments), `/flush-beat` (with `expectMessageIds`), `/idle`, post-persona-switch outbound offset (S16), background-module disable patch (S6), and `style-eval` + cost/tool report. |
| Create | `scripts/itbed/replay.ts` | Sole unified offline replay CLI (`npm run replay`): routes `<scenario.json>` / `scenario` → `driver.ts`, `chatlog` → `chatlog-replay.ts`, `--all` / `--self-test` → `driver.ts`. |
| Create | `scripts/itbed/scenarios/chat-draw-toggle.json` | Deterministic faux-model scenario (`itbed:all`) testing real `/chat-draw` toggle in master private (`1000002`), friend private (`1000101` via `privateWhitelist: ["1000101"]`), and allowed group (`424242` sent by non-master `1000101`), plus `tool-calls.jsonl` assertion (C7, S12). |
| Create | `scripts/itbed/scenarios-real/chat-draw.json` | Real-model message-stream scenario testing master private + friend private + allowed group `/chat-draw` ON → chat+draw (`awaitIdle: true`, `dispatch_draw` real) → OFF (compatible with `--faux-draw` or real 5090 D passthrough). |
| Delete | `scripts/local-driver.ts`, `scripts/style-replay.ts`, `scripts/style-replay-mock.ts` | Retired legacy offline replay scripts (and any unused `local-driver` fixture files found in pre-delete scan, S10). |
| Modify | `package.json` | Add `"replay": "node scripts/itbed/replay.ts"`, update `"style:replay": "node scripts/itbed/replay.ts chatlog"`. |
| Modify | `test/group-presence.test.ts`, `test/style-replay-mock.test.ts` | Migrate imports & CLI dry-run tests to unified modules. |
| Create | `test/replay-tool-policy.test.ts`, `test/replay-control.test.ts`, `test/replay-faux-sidecars.test.ts`, `test/replay-launch-config.test.ts`, `test/replay-chatlog-e2e.test.ts` | Dedicated unit & real-process integration tests covering every Review Focus item and faux-model chatlog E2E (S11). |
| Create | `.agents/skills/offline-replay/SKILL.md` | Dedicated offline replay skill documenting the sole unified entry, per-tool `mock`/`real`, scope of `tool-calls.jsonl` (S15), chatlog replay, `/chat-draw` testing, and isolation boundaries. |
| Modify | `.agents/skills/persona-crafting/references/yugang-runtime.md`, `.agents/skills/ops/SKILL.md`, `.agents/skills/planner-eval/SKILL.md`, `scripts/itbed/README.md`, `AGENTS.md` | Synchronize all replay docs and skills to the sole unified entry. |

---

### Task 1: Per-Tool Replay Policy & Fail-Closed Env-Gated Hooks

**Depends on:** `none` *(parallelizable with Task 3)*

**Files:**
- Create: `src/app/replay-tool-policy.ts`
- Create: `src/app/replay-hooks.ts`
- Modify: `src/app/boot.ts:210-370,485-505`
- Test: `test/replay-tool-policy.test.ts`

**Interfaces:**
- Consumes: `FishOptions` (`src/fish/types.ts:174`), `ToolRegistration` (`@earendil-works/pi-durable`), `PRIVATE_ONLY_TOOL_NAMES` / `GROUP_ONLY_TOOL_NAMES` (`src/tools/catalog.ts`)
- Produces:
  - `src/app/replay-tool-policy.ts`:
    - `export type ReplayToolMode = "real" | "mock";`
    - `export interface ReplayToolPolicy { readonly default: ReplayToolMode; readonly mock: readonly string[]; readonly real: readonly string[]; }`
    - `export const REPLAY_DEFAULT_REAL_TOOLS: readonly string[] = ["say_words", "say_media", "say_meme", "react"];`
    - `export function parseReplayToolPolicy(raw: unknown): ReplayToolPolicy`
    - `export function parseReplayToolPolicyJson(json: string): ReplayToolPolicy`
    - `export function validateReplayToolPolicyNames(policy: ReplayToolPolicy, knownToolNames: Iterable<string>): void`
    - `export function resolveToolMode(policy: ReplayToolPolicy, toolName: string): ReplayToolMode`
    - `export function mockToolResult(name: string, args: unknown, seq: number): string`
    - `export function makeMockToolOutput(text: string): { output: [{ type: "text"; text: string }] }`
  - `src/app/replay-hooks.ts`:
    - `export interface ReplayToolCallRecord { readonly at: string; readonly conversationId: string; readonly chatKey?: string; readonly tool: string; readonly mode: ReplayToolMode; readonly durationMs: number; readonly ok: boolean; readonly argsSummary: string; readonly resultSummary: string; readonly error?: string; }`
    - `export interface ReplayToolHooks { readonly policy: ReplayToolPolicy; readonly logPath?: string; readonly wrapToolExecute: NonNullable<FishOptions["wrapToolExecute"]>; readonly needsDummyScreenshotStub: boolean; }`
    - `export function isReplayModeAllowed(env?: NodeJS.ProcessEnv): boolean` (`env.YUGANG_REPLAY === "1" && env.YUGANG_CONTAINER !== "1"`)
    - `export function isReplayManualBeatsEnabled(env?: NodeJS.ProcessEnv): boolean` (`isReplayModeAllowed(env) && env.YUGANG_REPLAY_MANUAL_BEATS === "1"`)
    - `export function redactReplayText(text: string, maxLen?: number): string` (masks Bearer tokens, `apiKey`/`token`/`key`/`secret` JSON/kv fields, `sk-*` keys — NOT `sanitizeExternalText`, S8)
    - `export function createReplayToolHooks(opts: { policy: ReplayToolPolicy; logPath?: string; chatKeyFor?: (id: string) => string | undefined }): ReplayToolHooks`
    - `export function createReplayToolHooksFromEnv(opts?: { env?: NodeJS.ProcessEnv; chatKeyFor?: (id: string) => string | undefined }): ReplayToolHooks | undefined`
    - `export function replayNow(): number`
    - `export function setReplayNowOverride(nowMs: number | null): void`

- [ ] **Step 1: Write failing tests in `test/replay-tool-policy.test.ts`**

Pin (Review Focus #1, C11, S3, S8):
1. `parseReplayToolPolicy`: parses `{ default: "real", mock: ["dispatch_research"], real: ["dispatch_draw"] }`, trims/deduplicates, rejects tool in both `mock` and `real` (`/冲突/`), rejects invalid `default`, non-array `mock`/`real`, malformed JSON.
2. `validateReplayToolPolicyNames`: passes when all `mock`/`real` names exist in `knownToolNames`; throws with misspelled name and available list when unknown tool name (e.g. `"say_word"`) is configured (C11).
3. `createReplayToolHooks`:
   - Mocked tool does NOT invoke original `execute`, returns `{ output: [{ type: "text", text }] }` (NOT `{ content }`), and logs `ReplayToolCallRecord` (`mode: "mock"`, `ok: true`) to `logPath`.
   - Real tool invokes original `execute`, preserves return value or rethrows error, logs `mode: "real"` with redacted `argsSummary`/`resultSummary`/`error` (secret token `"Bearer secret-xyz"` masked in log, S8).
   - `needsDummyScreenshotStub` is `true` iff `resolveToolMode(policy, "screenshot_messages") === "mock"`.
4. `createReplayToolHooksFromEnv`:
   - Returns `undefined` when `YUGANG_REPLAY !== "1"` even if `YUGANG_REPLAY_TOOL_POLICY` is set (S3 fail-closed!).
   - Throws / refuses when `YUGANG_REPLAY === "1"` AND `YUGANG_CONTAINER === "1"` (S3!).
   - Returns hooks with `default: "real"` when `YUGANG_REPLAY=1` and only `YUGANG_REPLAY_TOOL_LOG` is set.
5. `replayNow()` / `setReplayNowOverride()`: defaults to `Date.now()`, honors override, resets on `null`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-tool-policy.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `src/app/replay-tool-policy.ts`, `src/app/replay-hooks.ts`, and wire into `src/app/boot.ts`**

- Implement `src/app/replay-tool-policy.ts` (migrating all 13 `mockToolResult` cases + fallback from `scripts/style-replay-mock.ts:81-116`, returning `{ output: [{ type: "text", text }] }`).
- Implement `src/app/replay-hooks.ts` (strict `YUGANG_REPLAY=1` + `YUGANG_CONTAINER !== "1"` gate, regex secret redactor matching `scripts/itbed/assert.ts` `redact`, JSONL log writer).
- In `src/app/boot.ts`:
  - Call `const replayHooks = createReplayToolHooksFromEnv({ chatKeyFor });`
  - Keep `FishOptions.now` untouched (real `Date.now()`, C9!).
  - Pass `...(replayHooks ? { wrapToolExecute: replayHooks.wrapToolExecute } : {})` and conditional dummy `renderQqScreenshot` stub when `!qqScreenshotService && replayHooks?.needsDummyScreenshotStub`.
  - Immediately after `const fish = await openFish(...)` (L494): if `replayHooks`, call `validateReplayToolPolicyNames(replayHooks.policy, fish.toolNames)` so misspelled tool names fail fast at boot before accepting any message (C11).

- [ ] **Step 4: Run targeted tests and typecheck**

Run: `node --test test/replay-tool-policy.test.ts test/index-registration.test.ts test/harness-assembly.test.ts test/tools.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/app/replay-tool-policy.ts src/app/replay-hooks.ts src/app/boot.ts test/replay-tool-policy.test.ts
git1 commit -m "feat(replay): 新增按工具粒度 mock/real 策略与 fail-closed 钩子"
```

---

### Task 2: Replay Control Loopback Server & Synchronization Primitives

**Depends on:** `Task 1`

**Files:**
- Modify: `src/channel/engage-next.ts:135-290,400-440`
- Modify: `src/channel/debounce.ts:180-240`
- Modify: `src/app/async-jobs.ts:560-583`
- Modify: `src/app/rounds.ts:1165-1180,1265-1285,1520-1545,1610-1655`
- Create: `src/app/replay-control.ts`
- Modify: `src/app/runtime.ts:260-290,415-438`
- Test: `test/replay-control.test.ts`

**Interfaces:**
- Consumes: `isReplayModeAllowed`, `isReplayManualBeatsEnabled`, `replayNow`, `setReplayNowOverride` (`src/app/replay-hooks.ts`), `sumUsage` (`src/records/usage.ts`), `OutboxDoc` (`src/store.ts`), `UsageDoc` (`@earendil-works/pi-durable`)
- Produces:
  - `EngageNextDeps.manualBeats?: boolean` (`src/channel/engage-next.ts`: when `true`, tick skips automatic `freeBeat` flushing, C3).
  - `EngageNext.flushNow(chatKey: string): Promise<"busy" | "empty" | "skipped" | "flushed">` (C1: checks `deps.busy(chatKey)` first and returns `"busy"` without draining shard; increments/decrements `phase.pendingShards` during `onShard`).
  - `EngageNext.pendingShardIds(chatKey: string): readonly string[]` (C2: returns stringified `messageId`s currently buffered in `phase.shard`).
  - `EngageNext.hasPendingWork(): boolean` (C4: true if any phase has buffered shard messages or `pendingShards > 0`).
  - `Debouncer.hasPending(): boolean` (`src/channel/debounce.ts`, C4).
  - `AsyncJobCoordinator.isIdle(): boolean` & `pendingTotal(): number` (`src/app/async-jobs.ts`: checks real `jobs.size === 0 && pumpTasks.size === 0 && [...pending.values()].every((q) => q.length === 0)`, C4).
  - `RoundEngine.lastRoundOutcomeOf(chatKey: string): { seq: number; status: string; spokeCount: number; silentTag: boolean; assistantCalls: number } | undefined` (`src/app/rounds.ts`, C1 & S5: `silentTag` & `assistantCalls` computed from `conv.context()` entry delta `beforeCount` → `afterView`).
  - `src/app/replay-control.ts`:
    - `export interface ReplayControlDeps { engageNext: Pick<EngageNext, "flushNow" | "pendingShardIds" | "hasPendingWork">; hasDebouncerPending: () => boolean; isConversationBusy: (convKey: string | number) => boolean; conversations: () => Iterable<{ chatKey: string; id: ConversationId }>; asyncJobsIdle: () => boolean; pendingAsyncJobs: () => number; hasPendingOutbox: () => Promise<boolean>; usageSnapshotOf: (convId: ConversationId) => Promise<UsageSnapshot>; lastRoundOutcomeOf: (chatKey: string) => { seq: number; status: string; spokeCount: number; silentTag: boolean; assistantCalls: number } | undefined; drainLoop: () => Promise<void>; }`
    - `export interface ReplayControlServer { readonly port: number; close(): Promise<void>; }`
    - `export function startReplayControlServer(opts: { port: number; token?: string; deps: ReplayControlDeps }): Promise<ReplayControlServer>`
    - `export function startReplayControlServerFromEnv(deps: ReplayControlDeps, env?: NodeJS.ProcessEnv): Promise<ReplayControlServer | undefined>`

- [ ] **Step 1: Write failing tests in `test/replay-control.test.ts`**

Pin (Review Focus #3, #5, C1–C4, C9, C10, S3, S5, S14):
1. `EngageNext` with `manualBeats: true`:
   - Jumping `now` forward by `7_200_000`ms (> `freeSeconds=3600`) across ticks does NOT auto-flush shard messages (C3).
   - `pendingShardIds(chatKey)` returns the queued `messageId`s (C2).
   - `flushNow(chatKey)` returns `"busy"` without draining shard when `busy(chatKey) === true` (C1); when idle, flushes immediately even during `02:00-09:00` curfew and returns `"flushed"`, clearing `hasPendingWork()`.
2. `AsyncJobCoordinator.isIdle()` & `pendingTotal()`: reflects `jobs`, `pending`, and `pumpTasks` accurately (returns `false` while job active, `true` after `settle(..., "none")`, C4).
3. `startReplayControlServer` (with Bearer `token: "test-tok"`):
   - Unauthenticated request returns `401`; authorized `GET /health` returns `{ ok: true }`.
   - `POST /clock` `{ nowMs: 1700000000000 }` updates `replayNow()` (verified to NOT affect `Date.now()`, C9); `{ nowMs: null }` restores real clock.
   - `GET /idle` returns `{ idle: false }` when ANY ONE of: busy conversation, `!asyncJobsIdle()`, `hasDebouncerPending()`, `engageNext.hasPendingWork()`, or `await hasPendingOutbox()` is true; returns `{ idle: true, totalUsage, usageByChat }` only when ALL are idle (C4).
   - `POST /flush-beat` `{ chatKey, expectMessageIds: ["m1", "m2"], waitMs: 2000 }`: waits until `pendingShardIds` includes `m1` & `m2`, flushes, verifies monotonic `outcome.seq` increased (C1, C2); times out with HTTP 408 error if an expected `messageId` never arrives.
   - `startReplayControlServerFromEnv(deps, {})` returns `undefined`; with `YUGANG_CONTAINER=1` returns `undefined` (refuses start, S3).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-control.test.ts`
Expected: FAIL (missing `manualBeats`, `flushNow`, `pendingShardIds`, `hasPendingWork`, `isIdle`, `src/app/replay-control.ts`).

- [ ] **Step 3: Implement synchronization primitives and `src/app/replay-control.ts`, wire in `src/app/runtime.ts`**

- Update `src/channel/engage-next.ts`: add `manualBeats`, `flushNow`, `pendingShardIds`, `hasPendingWork`.
- Update `src/channel/debounce.ts`: add `hasPending()` checking if any bucket has pending messages or active timer.
- Update `src/app/async-jobs.ts`: add `isIdle()` and `pendingTotal()` on `AsyncJobCoordinator` using `jobs`, `pending`, `pumpTasks`.
- Update `src/app/rounds.ts`: replace `roundNow = Date.now()` at L1273 & L1530 with `replayNow()` (KEEP L1170 `usage.append` on real `Date.now()`, S14!); record `lastOutcomeByChat` using entry delta (`beforeCount` → `afterView`) to compute `silentTag` (`text.trim() === "[潜水]"`) & `assistantCalls` + monotonic `seq` (C1, S5).
- Create `src/app/replay-control.ts`: bind strictly to `127.0.0.1`, enforce Bearer token when `token` set (constant-time compare), implement `GET /health`, `POST /clock`, `POST /flush-beat` (poll `pendingShardIds` for `expectMessageIds`, capture `beforeSeq`, call `flushNow` + `drainLoop`, return `outcome` only if `outcome.seq > beforeSeq`), `GET /idle`.
- Update `src/app/runtime.ts`: pass `now: replayNow` & `manualBeats: isReplayManualBeatsEnabled()` to `createEngageNext`; inside `startEngage()` (L419) start `replayControl` right after `engageNext.start()`, checking `OutboxDoc` queues + `drainLoop` active flag for `hasPendingOutbox`; close `replayControl` & reset `setReplayNowOverride(null)` inside `stopEngage()` (L424, C10).

- [ ] **Step 4: Run targeted tests and typecheck**

Run: `node --test test/replay-control.test.ts test/engage-next.test.ts test/async-jobs.test.ts test/index-registration.test.ts test/harness-assembly.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/channel/engage-next.ts src/channel/debounce.ts src/app/async-jobs.ts src/app/rounds.ts src/app/replay-control.ts src/app/runtime.ts test/replay-control.test.ts
git1 commit -m "feat(replay): 增加回放控制面、全量空闲判定与手动拍冲刷"
```

---

### Task 3: Faux Draw Sidecars & NapCat Fidelity Upgrades

**Depends on:** `none` *(parallelizable with Task 1)*

**Files:**
- Modify: `scripts/itbed/faux/napcat.ts:80-130,380-420,430-565`
- Create: `scripts/itbed/faux/comfyui.ts`
- Create: `scripts/itbed/faux/local-draw-llm.ts`
- Test: `test/replay-faux-sidecars.test.ts`

**Interfaces:**
- Consumes: real `execGraph` (`src/tools/draw/engine.ts`), real `planLocalChatDraw` (`src/tools/draw/local-llm.ts:992-1023`), repo draw backends (`src/tools/draw/backends/index.ts`), `PERSONA_DRAW_ROLES` / `CHARACTERS` (`src/tools/draw/persona-role.ts`, `src/tools/draw/backends/anima3.8b/`)
- Produces:
  - `scripts/itbed/faux/napcat.ts`:
    - `set_msg_emoji_like` calls `recordOutbound(action, params, echo)` (Review Focus #5).
    - `POST /inject` accepts optional `eventAt?: number`, `senderRole?: "owner" | "admin" | "member"`, `senderTitle?: string`, `seedQuoted?: { id: string | number; userId?: number | string; nickname?: string; text: string }`.
    - Coerces non-numeric `userId` via deterministic positive integer hash (never `NaN`), dynamically registers unknown injected `userId` into the group's roster (so `get_group_member_info` never returns 1404 on historical chatlog speakers, S7), supports `--master <id>`, and starts `messageIdSeq` at `900_000_000` (avoiding collisions with real chatlog `msgId`, S7).
  - `scripts/itbed/faux/comfyui.ts`: CLI `--port <N>` (`--delay-ms <N>` optional default `20`), serves:
    - `GET /health` → `{ ok: true }`
    - `GET /queue` → `{ queue_running: [], queue_pending: [] }`
    - `GET /object_info/:cls` → dynamically derived from repo backends + Anima character/persona LoRAs (`DeltaMix`, `aigrilsV1.0.safetensors`, all `AnimaLoRARemapTagLoader` / `UNETLoader` / `LoraLoader` / `CLIPLoader` / `VAELoader` names needed by `src/tools/draw/engine.ts` preflight, C6)
    - `POST /prompt` → inspects submitted `prompt` graph to identify the actual output node (`SaveImage` → `type: "output"`, `PreviewImage` → `type: "temp"`), stores history entry with `status: { status_str: "success", completed: true }` and `outputs[outputNode].images = [{ filename: "faux_00001_.png", subfolder: "", type }]`, echoes exact `prompt_id`
    - `GET /history/:id` → returns stored history entry
    - `GET /view` → returns HTTP 200 with `content-type: image/png` and a valid minimal 16x16 PNG (valid PNG magic + IHDR width=16, height=16 ≤ 4096)
    - `POST /interrupt` → returns HTTP 200 `{ ok: true }`
  - `scripts/itbed/faux/local-draw-llm.ts`: CLI `--port <N>`, serves:
    - `GET /health` → `{ ok: true }`
    - `POST /v1/chat/completions` → returns valid OpenAI JSON whose `choices[0].message.tool_calls[0]` calls tool name **`"draw"`** with pure-English tag arguments `{ prompt: "1girl, solo, looking at viewer, warm indoor lighting, cozy desk, smiling", description: "cozy chat-draw test illustration", ratio: "3:4" }` (preserving character key if present in user message, passing `assertPureEnglishTags` and `planLocalChatDraw`, C5).

- [ ] **Step 1: Write failing tests in `test/replay-faux-sidecars.test.ts`**

Pin (Review Focus #4, #5, C5, C6, S7):
1. Spawn `faux/napcat.ts` on ephemeral port:
   - `POST /inject` with `userId: "legacy_nick"`, `nickname: "老友"`, `eventAt: 1700000000000`, `senderRole: "admin"`, `senderTitle: "摸鱼王"`, `seedQuoted: { id: "q-99", nickname: "甲", text: "前文" }`, `quote: "q-99"` → numeric `user_id > 0`, `event.time === 1700000000`, `sender.role === "admin"`, `sender.title === "摸鱼王"`; WS `get_msg("q-99")` returns seeded quote; WS `get_group_member_info` succeeds for the dynamically registered user; WS `set_msg_emoji_like` appends a JSONL entry to `outbound.jsonl`.
2. Spawn `faux/local-draw-llm.ts` on ephemeral port and invoke REAL `planLocalChatDraw` (`src/tools/draw/local-llm.ts`) against it (with real `loadPrompts(PROMPT_ROOT)`) → succeeds, returns valid `built.graph` (`anima3.8b` `single-chat`) and pure-English `prompt` (C5).
3. Spawn `faux/comfyui.ts` on ephemeral port and invoke REAL `execGraph` (`src/tools/draw/engine.ts`) with the `built` graph from `planLocalChatDraw` → passes `/queue`, `/object_info` preflight, `POST /prompt`, `/history/:id`, and `GET /view`, returning a valid PNG buffer (`\x89PNG\r\n\x1a\n`) (C6).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-faux-sidecars.test.ts`
Expected: FAIL (missing `comfyui.ts`, `local-draw-llm.ts`, and `napcat.ts` features).

- [ ] **Step 3: Implement `faux/napcat.ts` upgrades, `faux/comfyui.ts`, and `faux/local-draw-llm.ts`**

Implement cleanly with zero external npm dependencies (using `node:http`, `node:zlib` for valid PNG generation, and importing backend/character metadata directly for `/object_info` completeness).

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test test/replay-faux-sidecars.test.ts && npm run typecheck`
Expected: PASS (both real `planLocalChatDraw` and real `execGraph` pass end-to-end against faux sidecars).

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/faux/napcat.ts scripts/itbed/faux/comfyui.ts scripts/itbed/faux/local-draw-llm.ts test/replay-faux-sidecars.test.ts
git1 commit -m "feat(replay): 补齐 faux napcat 完整保真与本地画图侧车"
```

---

### Task 4: Pure Sandbox Config, Pricing Module & `launch.ts` Upgrade

**Depends on:** `Task 1`, `Task 3`

**Files:**
- Create: `scripts/itbed/sandbox-config.ts`
- Create: `scripts/itbed/replay-pricing.ts`
- Modify: `scripts/itbed/launch.ts:1-588`
- Test: `test/replay-launch-config.test.ts`

**Interfaces:**
- Consumes: `parseReplayToolPolicy` (`src/app/replay-tool-policy.ts`), `DEFAULT_USD_RATE` / `resolvePrice` / `PriceEntry` / `pricesFromModelsConfig` / `readPricesOverride` (`scripts/cost.ts`), `UsageSnapshot` (`src/records/usage.ts`)
- Produces:
  - `scripts/itbed/sandbox-config.ts` (pure, zero top-level CLI side effects, S9):
    - `export function prepareSandboxModelConfig(opts: { modelMode: string; repoModelsPath: string; repoAuthPath: string; runtimeConfigDir: string; fauxModelPort: number }): { mode: "faux" | "real"; mainModelId: string; startFauxModel: boolean }`
    - `export function buildIsolatedFishEnv(opts: { ...; baseEnv?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv` (explicitly strips/clears `COMFYUI_URL`, `LOCAL_DRAW_LLM_URL`, `RENDERER_URL`, `SANDBOX_URL`, `BROWSER_SERVER_URL`, `BROWSER_SERVER_TOKEN` unless explicitly supplied, S2; sets `YUGANG_REPLAY=1` when replay hooks/control enabled)
    - `export function stageReferencedMediaAssets(opts: { sourceMediaRoot: string; refs: readonly string[]; targetAssetsDir: string }): Map<string, string>` (C8: copies ONLY referenced `inbound/*` files into sandbox-private `targetAssetsDir`, rejects traversal/symlinks, NEVER touches or symlinks `sourceMediaRoot`)
  - `scripts/itbed/replay-pricing.ts`:
    - `REPLAY_DEFAULT_USD_RATE`, `listReplayModelRefs`, `parseReplayModelSpec`, `resolveReplayModelRef`, `ReplayToolCall`, `summarizeReplayToolCalls`, `readToolCallLog`, `ReplayUsageSummary`, `buildReplayUsageSummary`, `formatReplayUsage`, `renderReplayUsageSection`, `readSandboxUsageTotals(sandboxVarDir: string): { total: UsageSnapshot; byChat: Record<string, UsageSnapshot> }` (S4).
  - `scripts/itbed/launch.ts`:
    - New optional CLI flags (preserving default `--model faux` 100% unchanged): `--model faux|real|<provider>/<model>`, `--tool-default real|mock`, `--mock-tools <csv>`, `--real-tools <csv>`, `--groups <csv>`, `--master-qq <id>`, `--assets-dir <dir>`, `--manual-beats`, `--faux-draw`, `--comfy-url <url>`, `--local-draw-llm-url <url>`, `--control-port <N>`.
    - Generates per-run random `controlToken` (`randomBytes(16).toString("hex")`) when control server is enabled; emits `toolCalls`, `controlUrl`, `controlToken`, `modelMode`, `mainModelId`, and optional `ports.{comfy,localDrawLlm,control}` in `[itbed-ready]` JSON.

- [ ] **Step 1: Write failing tests in `test/replay-launch-config.test.ts`**

Pin (Review Focus #2, C8, S2, S4, S9):
1. `prepareSandboxModelConfig("faux")` writes faux `models.json` + dummy `auth.json` and returns `startFauxModel: true`.
2. `prepareSandboxModelConfig("real")` writes a plain-file copy of `models.json` (not symlink), symlinks `auth.json` (`lstatSync().isSymbolicLink() === true`), leaves repo files unmodified, returns `startFauxModel: false`.
3. `prepareSandboxModelConfig("zai-coding-cn/glm-5.3-flash")` validates via `resolveReplayModelRef`, sets `models.main`, clears `models.byGroup[*].main` AND `models.fallbacks.main` in sandbox copy (S4), throws with available list on unknown provider/model.
4. `buildIsolatedFishEnv` clears leaked `COMFYUI_URL` / `LOCAL_DRAW_LLM_URL` / `RENDERER_URL` / `SANDBOX_URL` / `BROWSER_SERVER_URL` from parent `process.env` unless explicitly passed (S2).
5. `stageReferencedMediaAssets` copies referenced files into `targetAssetsDir` and leaves `sourceMediaRoot` completely unchanged (identical file list/mtimes, no symlinks into source, C8).
6. `replay-pricing.ts`: verifies `parseReplayModelSpec`, `resolveReplayModelRef`, `buildReplayUsageSummary`, `formatReplayUsage`, `renderReplayUsageSection`, `readToolCallLog`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-launch-config.test.ts`
Expected: FAIL (missing `sandbox-config.ts` and `replay-pricing.ts`).

- [ ] **Step 3: Implement `sandbox-config.ts`, `replay-pricing.ts`, and upgrade `launch.ts`**

- Create `scripts/itbed/sandbox-config.ts` and `scripts/itbed/replay-pricing.ts`.
- Upgrade `scripts/itbed/launch.ts` to consume `sandbox-config.ts`, wire all new flags, spawn optional `faux/comfyui.ts` (`base+4`) and `faux/local-draw-llm.ts` (`base+5`) on `--faux-draw`, pass `--groups`, `--master`, `--assets` to `faux/napcat.ts`, tear down all spawned sidecars cleanly, and emit enriched `[itbed-ready]` JSON.

- [ ] **Step 4: Run targeted tests, `itbed:smoke`, and typecheck**

Run: `node --test test/replay-launch-config.test.ts && npm run itbed:smoke && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/sandbox-config.ts scripts/itbed/replay-pricing.ts scripts/itbed/launch.ts test/replay-launch-config.test.ts
git1 commit -m "feat(replay): 升级 itbed 启动器支持真模型隔离、费用模块与画图侧车"
```

---

### Task 5: Upgrade `assert.ts` & `driver.ts` (Tool Assertions, `awaitIdle`, Scenario Policy & Cost Summary)

**Depends on:** `Task 2`, `Task 4`

**Files:**
- Modify: `scripts/itbed/assert.ts:1-360`
- Modify: `scripts/itbed/driver.ts:1-894`

**Interfaces:**
- Consumes: `launch.ts` (`[itbed-ready]` JSON including `toolCalls`, `controlUrl`, `controlToken`, `mainModelId`), `replay-pricing.ts`, `replay-tool-policy.ts` (`parseReplayToolPolicy`)
- Produces:
  - `scripts/itbed/assert.ts`: `ExpectKind = "outbound" | "log" | "tool" | "none"`; `ObservedView` adds optional `tool?: AttributedEntry[]` (`none` remains outbound+log so existing scenarios stay compatible).
  - `scripts/itbed/driver.ts`:
    - `Scenario` adds optional top-level `model?: string`, `toolPolicy?: ReplayToolPolicy` (process-wide, validated via `parseReplayToolPolicy` inside `parseScenario`, S12), `fauxDraw?: boolean`, `groups?: string[]`, `masterQq?: string`, `timeoutMs?: number`.
    - `ScenarioStep` adds optional `awaitIdle?: boolean`, `idleTimeoutMs?: number`, `clockMs?: number`.
    - `BUDGET_CAP_MS` raised to `600_000` (default still `180_000` for faux scenarios, S1); `findFreePortBase` checks 7 consecutive ports (`base..base+6`) with stride 8.
    - `awaitIdle` polls `GET <controlUrl>/idle` (with `Authorization: Bearer <controlToken>`) after 400ms initial grace and requires **2 consecutive** `{ idle: true }` polls 250ms apart (C4).
    - Parses `ready.toolCalls` into `view.tool`; prints Token/Cost (from `GET /idle` + sandbox `var/usage`) & Tool Call summary at end of every run; supports CLI overrides (`--model`, `--tool-default`, `--mock-tools`, `--real-tools`, `--faux-draw`, `--comfy-url`, `--local-draw-llm-url`, `--usd-rate`, `--prices`, `--out`).
    - Exports `runDriverCli(argv: readonly string[]): Promise<number>` guarded by `pathToFileURL(process.argv[1]).href === import.meta.url`.

- [ ] **Step 1: Add failing assertions to `driver.ts --self-test`**

Extend `runSelfTest()` in `scripts/itbed/driver.ts` to verify:
1. `parseScenario` accepts `model`, process-wide `toolPolicy`, `fauxDraw`, `groups`, `masterQq`, step `{ inject, awaitIdle: true, clockMs }`, and rejects conflicting `toolPolicy` via `parseReplayToolPolicy` (S12).
2. `assert.ts` evaluates `kind: "tool"` matching `{ fields: { tool: "dispatch_draw", mode: "real", ok: true } }` (pass & fail).
3. `assert.ts` `kind: "none"` remains unaffected by `tool` entries.

- [ ] **Step 2: Run `--self-test` to verify it fails**

Run: `npm run itbed:self-test`
Expected: FAIL on new self-test assertions.

- [ ] **Step 3: Implement `assert.ts` and `driver.ts` upgrades**

- Update `scripts/itbed/assert.ts` for `kind: "tool"`.
- Update `scripts/itbed/driver.ts` for new scenario/step fields, CLI overrides, Bearer-authenticated `/clock` & `/idle` (2 consecutive idle polls), 7-port allocation (stride 8), `tool-calls.jsonl` parsing, end-of-run Token/Cost & Tool Call summary, and exported `runDriverCli`.

- [ ] **Step 4: Run self-test, full existing `itbed:all`, and typecheck**

Run: `npm run itbed:self-test && npm run itbed:all && npm run typecheck`
Expected: PASS (self-test green; all 3 existing scenarios PASS).

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/assert.ts scripts/itbed/driver.ts
git1 commit -m "feat(replay): 驱动器与断言支持工具轨迹、双确认空闲与费用统计"
```

---

### Task 6: Real-Process Chatlog Replay Engine & Sole Unified CLI (`replay.ts`)

**Depends on:** `Task 4`, `Task 5`

**Files:**
- Create: `scripts/itbed/chatlog-replay.ts`
- Create: `scripts/itbed/replay.ts`
- Modify: `package.json:35-46`
- Test: `test/replay-chatlog-e2e.test.ts`

**Interfaces:**
- Consumes: `launch.ts` (`--serve --manual-beats`), `faux/napcat.ts`, `replay-control.ts`, `sandbox-config.ts` (`stageReferencedMediaAssets`), `replay-pricing.ts`, `scripts/style-eval.ts`, `scripts/cost.ts`, `driver.ts` (`runDriverCli`)
- Produces:
  - `scripts/itbed/chatlog-replay.ts`:
    - Pure exports (100% compatible with existing tests): `REPLAY_DEFAULT_BEATS`, `REPLAY_DEFAULT_GAP_SECONDS`, `REPLAY_DEFAULT_GROUP`, `REPLAY_DEFAULT_EXCLUDE`, `ReplayArgs`, `ReplayHelp`, `replayUsage`, `parseReplayArgs`, `ReplayChatlogLine`, `parseChatlogLine`, `listChatlogFiles`, `loadChatlogLines`, `groupOfFileName`, `chatKeyOfGroup`, `ReplayMessage`, `ReplayBeat`, `ReplayBeatOptions`, `buildReplayBeatsFromChatlog`, `excludeRegexOf`, `ReplayBeatRun`, `isSilentReplyText`, `createReplayRoundCollector`, `renderReplayReport`, `runChatlogReplayCli(argv: readonly string[]): Promise<number>`.
    - Supports `--model <faux|real|provider/model>` (defaults to `real` for chatlog replay), per-tool `--tool-default`, `--mock-tools`, `--real-tools` plus aliases `--mock-all-tools` / `--no-mock-all-tools` (default: `default: "mock"`, `real: ["say_words", "say_media", "say_meme", "react"]`, plus `"look"` when `--media-root` passed; `config` stays mocked, S13).
    - Real-process execution (`!dryRun`):
      1. If `--media-root` provided, copies ONLY referenced `inbound/*` images via `stageReferencedMediaAssets` into `<sandbox>/assets` and rewrites injected message segments to OneBot `image` segments (C8: zero symlinks, zero writes/deletes on source media dir).
      2. Spawns `scripts/itbed/launch.ts --serve --manual-beats --groups <groupId> --model <args.model ?? "real">` with default config patch disabling background side systems (`{ engage: { freeBrowsePerHour: 0, freeSeconds: 3600 }, news: { enabled: false }, slang: { enabled: false }, asr: { enabled: false } }`, S6).
      3. If `args.persona !== "默认"`, injects `{ kind: "group", groupId, userId: 1000002, text: "/切换人格 " + args.persona }`, waits for 2 consecutive `/idle` polls, and records `outbound.jsonl` byte offset AFTER persona switch so receipt/opener/portrait never contaminates Beat 1 stats (S16).
      4. For each beat:
         - Wait for `/idle` (C1).
         - `POST /clock { nowMs: roundWallAt }` (with Bearer token).
         - Record current `outbound.jsonl` byte offset.
         - Inject every message in `beat.messages` via `POST /inject` (`kind: "group"`, `groupId`, `userId`, `nickname`, `messageId`, `text` or image segments, `quote`, `seedQuoted`, `eventAt`, `senderRole`, `senderTitle`), collecting all returned `messageId`s.
         - `POST /flush-beat { chatKey, expectMessageIds }` (C2: guarantees all messages arrived in shard before flush, verifies monotonic outcome `seq`).
         - Read new `outbound.jsonl` lines since beat offset: `send_group_msg` text segments → `spoken` & `spokeCount`; `set_msg_emoji_like` → `reactedCount` (never inflating `spokeCount`, Review Focus #5); combine with `outcome.silentTag` / `outcome.status`.
      5. After all beats: query `GET /idle` + sandbox `var/usage` (S4), read `tool-calls.jsonl`, compute `evaluateStyleGroup` + `buildReplayUsageSummary`, render Markdown report (stdout + `--out`), and `SIGTERM` launch cleanly.
  - `scripts/itbed/replay.ts`: sole unified CLI routing `chatlog`, `scenario`, `--all`, `--self-test`, `<file.json>`, `-`, `--help`.
  - `package.json`: `"replay": "node scripts/itbed/replay.ts"`, `"style:replay": "node scripts/itbed/replay.ts chatlog"`.

- [ ] **Step 1: Write failing faux-model real-process E2E test in `test/replay-chatlog-e2e.test.ts`**

Pin (S11, C1–C4, S16):
1. Create a temp 2-beat chatlog JSONL (including a beat at 03:00 local time during curfew, a quoted message from before Beat 1, and a second beat 2 hours later >3600s).
2. Run `npm run replay -- chatlog --input <file> --persona 鲸鱼娘 --group 659976571 --model faux --out <report.md>` against the REAL `src/index.ts` process with faux model.
3. Assert exit code `0`, report contains 2 beats, Beat 1 wall time rendered as `03:00`, persona switch receipt did NOT leak into Beat 1 `spoken`, both beats produced deterministic faux replies, and `tool-calls.jsonl` summary lists `say_words` (`mocked 0 / 真实 >=2`).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/replay-chatlog-e2e.test.ts`
Expected: FAIL (missing `chatlog-replay.ts` and `replay.ts`).

- [ ] **Step 3: Implement `scripts/itbed/chatlog-replay.ts`, `scripts/itbed/replay.ts`, and update `package.json`**

Implement both scripts and update `package.json` (`replay` and `style:replay`).

- [ ] **Step 4: Run E2E test, CLI help checks, and typecheck**

Run: `node --test test/replay-chatlog-e2e.test.ts && npm run replay -- --help && npm run replay -- --self-test && npm run typecheck`
Expected: PASS (real-process faux chatlog E2E passes cleanly!).

- [ ] **Step 5: Commit**

```bash
git1 add scripts/itbed/chatlog-replay.ts scripts/itbed/replay.ts package.json test/replay-chatlog-e2e.test.ts
git1 commit -m "feat(replay): 落地统一离线回放入口与真进程原话簿回放引擎"
```

---

### Task 7: Retire Legacy Scripts, Migrate Tests & Add `/chat-draw` Scenarios

**Depends on:** `Task 5`, `Task 6`

**Files:**
- Delete: `scripts/local-driver.ts`
- Delete: `scripts/style-replay.ts`
- Delete: `scripts/style-replay-mock.ts`
- Modify: `test/group-presence.test.ts:12-20,135-151`
- Modify: `test/style-replay-mock.test.ts:1-269`
- Create: `scripts/itbed/scenarios/chat-draw-toggle.json`
- Create: `scripts/itbed/scenarios-real/chat-draw.json`

**Interfaces:**
- Consumes: `src/app/replay-tool-policy.ts`, `src/app/replay-hooks.ts`, `scripts/itbed/replay-pricing.ts`, `scripts/itbed/chatlog-replay.ts`, `scripts/itbed/replay.ts`
- Produces:
  - Zero remaining references to `scripts/local-driver.ts`, `scripts/style-replay.ts`, `scripts/style-replay-mock.ts` in code/tests (checked BEFORE delete, S10).
  - `scripts/itbed/scenarios/chat-draw-toggle.json` (deterministic faux-model scenario in `itbed:all`, C7, S12):
    - Top-level `configOverride`: `{ "privateWhitelist": ["1000101"], "chatDraw": { "allowedGroups": ["424242"] }, "engage": { "freeBrowsePerHour": 0 } }` (flat array `privateWhitelist`!).
    - Top-level `toolPolicy`: `{ "default": "mock", "real": ["say_words", "say_media", "say_meme", "react"] }`.
    - Steps (100% real inbound messages, `awaitIdle: true`):
      1. Master private (`userId: 1000002`, `kind: "private"`): `/chat-draw` → toggles ON.
      2. Friend private (`userId: 1000101`, `kind: "private"`): `/chat-draw` → toggles ON.
      3. Allowed group (`groupId: 424242`, non-master `userId: 1000101`, `kind: "group"`): `/chat-draw` → toggles ON (exercises `allowedGroups` branch, C7!).
      4. Allowed group (`groupId: 424242`, `userId: 1000101`, `at: ["bot"]`): `"测试聊图开关"` → faux model calls `say_words` (`kind: "tool"` asserts `tool: "say_words"`, `mode: "real"`, `ok: true`).
      5. Master private (`userId: 1000002`, `kind: "private"`): `/chat-draw` → toggles OFF (explicitly specifies master private session, S12).
  - `scripts/itbed/scenarios-real/chat-draw.json` (real-model scenario for live `/chat-draw` verification):
    - Top-level `model: "real"`, `fauxDraw: true`, `timeoutMs: 300000`, `configOverride: { "privateWhitelist": ["1000101"], "chatDraw": { "allowedGroups": ["424242"] }, "engage": { "freeBrowsePerHour": 0 } }`, `toolPolicy: { "default": "mock", "real": ["say_words", "say_media", "say_meme", "react", "dispatch_draw"] }`.
    - Steps (100% real inbound messages with `awaitIdle: true`):
      1. Master private (`1000002`): `/chat-draw` → ON.
      2. Master private (`1000002`): `"刚下班累死了，你现在在干嘛呀"` → expects `say_words` (`real`) + `dispatch_draw` (`real`) + image outbound (`send_private_msg` with `image`).
      3. Master private (`1000002`): `/chat-draw` → OFF.
      4. Friend private (`1000101`): `/chat-draw` → ON → `"周末一起去海边喝咖啡吧"` → expects `say_words` + `dispatch_draw` (`real`) + image outbound.
      5. Allowed group (`424242`, non-master `1000101`): `/chat-draw` → ON → `@bot` `"画一下你在工位摸鱼的样子"` → expects `say_words` + `dispatch_draw` (`real`) + image outbound.

- [ ] **Step 1: Run pre-delete reference scan across repo (S10)**

Run:
```bash
grep -rnE "local-driver|style-replay|style-replay-mock" src/ scripts/ test/ .agents/ README.md prompt/ package.json AGENTS.md 2>/dev/null || true
```
Record every non-doc hit (and check for any leftover `local-driver` fixture files under `scripts/` or `test/`) so nothing is missed before deletion.

- [ ] **Step 2: Delete retired scripts & migrate `test/group-presence.test.ts` and `test/style-replay-mock.test.ts`**

- Delete `scripts/local-driver.ts`, `scripts/style-replay.ts`, `scripts/style-replay-mock.ts` (and any orphaned `local-driver` fixture files found in Step 1; note `scripts/news-real-model-smoke.ts` Phase 2 is left untouched except verifying it has zero import of `local-driver.ts`).
- Update `test/group-presence.test.ts`: import from `../scripts/itbed/chatlog-replay.ts` and spawn `scripts/itbed/replay.ts chatlog --input ... --dry-run`.
- Update `test/style-replay-mock.test.ts`: test `createReplayToolHooks` + `parseReplayToolPolicy` (`{ output: [{ type: "text", text }] }`), `replay-pricing.ts`, and `chatlog-replay.ts` CLI flags (`--tool-default`, `--mock-tools`, `--real-tools`, `--mock-all-tools`, `--no-mock-all-tools`, `--model`, `--usd-rate`, `--prices`).

- [ ] **Step 3: Create `scripts/itbed/scenarios/chat-draw-toggle.json` and `scripts/itbed/scenarios-real/chat-draw.json`**

Write both scenarios using exact `privateWhitelist: ["1000101"]` and non-master group toggle.

- [ ] **Step 4: Run migrated tests + `itbed:all` (now 4/4 scenarios) + typecheck**

Run: `node --test test/group-presence.test.ts test/style-replay-mock.test.ts test/e2e-runner.test.ts && npm run itbed:all && npm run typecheck`
Expected: PASS (4/4 scenarios in `scripts/itbed/scenarios/` PASS, including `chat-draw-toggle.json`).

- [ ] **Step 5: Commit**

```bash
git1 add -A scripts/local-driver.ts scripts/style-replay.ts scripts/style-replay-mock.ts test/group-presence.test.ts test/style-replay-mock.test.ts scripts/itbed/scenarios/chat-draw-toggle.json scripts/itbed/scenarios-real/chat-draw.json
git1 commit -m "refactor(replay): 取缔旧离线回放脚本并补齐聊图对等回放场景"
```

---

### Task 8: Create Dedicated Replay Skill & Synchronize All Docs / Skills

**Depends on:** `Task 6`, `Task 7`

**Files:**
- Create: `.agents/skills/offline-replay/SKILL.md`
- Modify: `.agents/skills/persona-crafting/references/yugang-runtime.md:20-30,70-112`
- Modify: `.agents/skills/ops/SKILL.md:105-120`
- Modify: `.agents/skills/planner-eval/SKILL.md:8-20`
- Modify: `scripts/itbed/README.md:1-60`
- Modify: `AGENTS.md:55-68`

**Interfaces:**
- Consumes: finalized CLI commands and flags from Tasks 4–7 (`npm run replay`, `npm run style:replay`, `npm run itbed:all`, `scripts/itbed/scenarios-real/chat-draw.json`)
- Produces: accurate, synchronized skills and repository docs with zero stale references to retired scripts.

- [ ] **Step 1: Create `.agents/skills/offline-replay/SKILL.md`**

Cover:
- Frontmatter (`name: yugang-offline-replay`, triggers: 离线回放、offline replay、回放测试、模拟线上回放、chat-draw 离线测、工具 mock/real、npm run replay、itbed).
- Core principle: sole production-parity real-process entry (`src/index.ts` in isolated sandbox) driven strictly by real inbound messages (no scenario flags); declarative per-tool `mock` vs `real` policy.
- Quick Reference commands:
  1. Message-stream scenario replay (`npm run replay -- <scenario.json>`, `--model faux|real|<provider>/<model>`, `--tool-default`, `--mock-tools`, `--real-tools`, `--faux-draw`, `--comfy-url` / `--local-draw-llm-url`, `--keep-sandbox`, `--timeout-ms`).
  2. Real `/chat-draw` offline test (`npm run replay -- scripts/itbed/scenarios-real/chat-draw.json --faux-draw` and 5090 D passthrough).
  3. Historical chatlog style replay (`npm run replay -- chatlog --input <path> --persona <名>` / `npm run style:replay -- ...`, `--dry-run`, `--out`).
  4. Deterministic CI regression (`npm run itbed:self-test`, `npm run itbed:all`, `npm run itbed:smoke`).
- Evidence inspection (`outbound.jsonl`, `tool-calls.jsonl` — explicitly noting S15: traces main-fish tool surface only, not internal subagent tools — `logs/fish.log`, Token & Cost summary).
- Hard boundaries (`YUGANG_REPLAY=1` fail-closed & refused in container, never read `.env` / `config/auth.json`, never touch repo `var/` or real media directories).

- [ ] **Step 2: Update all existing replay-referencing skills, `scripts/itbed/README.md`, and `AGENTS.md`**

Update `.agents/skills/persona-crafting/references/yugang-runtime.md`, `.agents/skills/ops/SKILL.md`, `.agents/skills/planner-eval/SKILL.md`, `scripts/itbed/README.md`, and `AGENTS.md` (and check `README.md` / `docs/` excluding `docs/plans/` per S10).

- [ ] **Step 3: Run full stale-reference scan & all repository verification gates**

Run:
```bash
grep -rnE "scripts/style-replay\.ts|scripts/style-replay-mock\.ts|scripts/local-driver\.ts" src/ scripts/ test/ .agents/ README.md prompt/ package.json AGENTS.md 2>/dev/null || true
npm run typecheck && npm run prompts && npm run itbed:self-test && npm run itbed:all && npm test
```
Expected: zero stale references to the 3 deleted files; all 5 verification commands exit 0.

- [ ] **Step 4: Commit**

```bash
git1 add .agents/skills/offline-replay/SKILL.md .agents/skills/persona-crafting/references/yugang-runtime.md .agents/skills/ops/SKILL.md .agents/skills/planner-eval/SKILL.md scripts/itbed/README.md AGENTS.md
git1 commit -m "docs(replay): 新增离线回放技能并同步更新全部回放文档与契约"
```

---

## Stage ① Plan Review Record

- **Reviewer:** `swarm claude opus 5.5` (`claude-opus-5-5-high`, read-only plan review, board msg #4)
- **Initial verdict:** `NEEDS REWORK` — identified 11 Criticals (C1–C11) and 16 Suggestions (S1–S16), all verified against repository source code.
- **Resolution:** All 11 Criticals (C1–C11) and all 16 Suggestions (S1–S16) have been incorporated directly into the Global Constraints, Review Focus, File Structure, and Tasks 1–8 above. Zero unresolved Critical findings remain.
