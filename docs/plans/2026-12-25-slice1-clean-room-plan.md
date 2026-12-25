# Yugang Clean-Room Slice 1 Implementation Plan

> **For agentic workers (Room 2 — Clean Room):** You MUST NEVER read, grep, or open any file in `/home/mhbzhy/yugang` (legacy repo). Design and implement strictly from the sanitized spec and black-box vectors in this repository (`/home/mhbzhy/yugang-clean`). Work task-by-task in TDD order (failing test → run fail → minimal implementation → run pass → commit). If you hit an unspecified edge case, STOP and report a Spec Gap Query — never guess or peek at legacy code.

**Goal:** Build Slice 1 of `yugang-clean` (QQ-only OneBot v11 bot core: ingress, gate & timing, session/personas/commands, egress policy & two-phase outbox, config & circuit-breaker model routing, compaction, and core ops CLIs) strictly inside `node-referee`'s 4-layer architecture, passing all 48 black-box vectors and `verify-fast` / `verify-gate`.

**Architecture:** Strict 4-layer DAG enforced by `node-referee` (`domain -> app -> adapters -> entrypoints`). All business rules, state transitions, validation pipelines, circuit breaking, and compaction logic live in 100% pure, deterministic `src/domain/` modules (`<= 300 LOC`, zero Node IO/globals); `src/app/` orchestrates ports (`<= 400 LOC`); `src/adapters/` implements OneBot WS, persistence, media magic-byte/realpath guards, and HTTP model clients (`<= 250 LOC`); `src/entrypoints/cli.ts` wires `start` / `doctor` / `ping` / `compact:all` (`<= 200 LOC`).

**Tech Stack:** Node.js >= 22.0.0 ESM (`"type": "module"`), TypeScript `5.7.3` strict (`NodeNext`), Biome `1.9.4`, Vitest `3.0.9`, `node-referee` chassis (`./bin/verify-fast`, `./bin/verify-gate`, `./bin/doctor`).

**Spec:** `/home/mhbzhy/yugang-clean/docs/specs/2026-12-25-slice1-behavioral-spec.md`
**Black-Box Vectors:** `/home/mhbzhy/yugang-clean/spec/vectors/slice1_blackbox_vectors.json` (48 vectors across domains A/B/C/D/E/F/R)

## Global Constraints

- **Clean-Room Isolation Wall:** Room 2 workers are strictly forbidden from reading `/home/mhbzhy/yugang`.
- **Node-Referee 4-Layer DAG & Purity:** `src/domain/*.ts` may ONLY import relative files inside `src/domain/` and MUST NOT reference `process`, `Date`, `Math.random`, `fetch`, `performance`, or dynamic `import(`.
- **LOC & Lint Caps:** `domain <= 300 LOC`, `app <= 400 LOC`, `adapters <= 250 LOC`, `entrypoints <= 200 LOC`; zero `any`, zero `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`/`biome-ignore`.
- **Zero Skips / Todos:** Every Vitest run must have `numFailedTests === 0`, `numPendingTests === 0`, `numTodoTests === 0`.
- **Protected Files Discipline:** Only Task 1 (with `NODE_REFEREE_ALLOW_PROTECTED_EDIT=1` to register Slice 1 vectors & update `package.json` scripts) may touch protected config; Tasks 2–8 MUST NOT touch `spec/**`, `referee/**`, `bin/**`, `biome.json`, `tsconfig.json`, `vitest.config.ts`, or `tests/smoke_vectors.test.ts`, and every task ends with `./bin/verify-fast` passing.
- **Git Commit Format:** `type(scope): 中文祈使句` (<= 50 chars, no trailing period, no AI co-author).

## Review Focus

- **Curfew & Backpressure Atomicity (B4/B5):** Curfew `[02:00, 09:00)` must block free-beat submission and autonomous speak while NEVER blocking `@` mandatory rounds or private chats; failed free-beat submission must atomically requeue to head without loss (pinned in Task 2).
- **Outbox Zero-Retry Crash Recovery (D7):** An `inflight` record past `max(30s, pacing + sectionSpan + 15s)` or with uncertain send outcome MUST be dropped/held — NEVER retried or duplicated; failed send must roll back send-pacing slot (pinned in Task 4).
- **Egress Validation Pipeline Order & Normalization (D2–D5):** Free-round `<= 4` segments must not split URLs, paired quotes, or numbers; anti-plagiarism strips URLs before `>= 24`-char LCS check against last 40 thinking/tool blocks; rejected calls do NOT increment the 6-utterance round counter (pinned in Task 4).
- **Config Hot-Reload Safety & Secret-Key Rejection (E1–E3):** Invalid `fish.config.json` retains last known-good config; any secret-like key (`apiKey`/`key`/`token`/`access`/`refresh`/`secret`) anywhere inside a controlled block rejects that entire block; `vision_fallback` + `fallbacks.vision` fails startup; `byGroup` rejects `qq:group:` prefix (pinned in Task 5).
- **Circuit Breaker & Compaction Fallback (E4, F):** Hard errors trip in 1 strike, transient in 2 consecutive strikes, cancel/400/context-overflow never switch or trip; all-open chain still tries earliest-expiry candidate; 3 failed compaction card attempts fall back to mechanical header + last 50 raw entries without losing current page on error (pinned in Task 5 & Task 6).

---

## File Structure Map

- **Task 1 (Domain Foundation, Session Keys, Ports & Message Normalization):** `src/domain/{ports,session_key,message_normalize}.ts`, `tests/domain_normalize.test.ts` (removes starter `greeting.ts`/`run_greeting.ts` placeholder once replaced or keeps smoke vectors synced)
- **Task 2 (Gate, Coalescing, Free Beat, Curfew & Autonomous Timing):** `src/domain/{gate,timing_policy}.ts`, `tests/domain_gate_timing.test.ts`
- **Task 3 (Personas & Command Router):** `src/domain/{personas,commands}.ts`, `tests/domain_commands.test.ts`
- **Task 4 (Egress Policy & Two-Phase Outbox Policy):** `src/domain/{egress_policy,outbox_policy}.ts`, `tests/domain_egress_outbox.test.ts`
- **Task 5 (Config Validation & Circuit-Breaker Model Routing):** `src/domain/{config_schema,circuit_breaker}.ts`, `tests/domain_config_breaker.test.ts`
- **Task 6 (Compaction Profile Card & Mechanical Fallback):** `src/domain/compaction_policy.ts`, `tests/domain_compaction.test.ts`
- **Task 7 (App Orchestration Layer):** `src/app/{config_loader,outbox_dispatcher,round_orchestrator,inbound_pipeline,ops_runner}.ts`, `tests/app_orchestration.test.ts`
- **Task 8 (Adapters, Entrypoints CLI & Full 48-Vector Black-Box Suite):** `src/adapters/{system_clock,onebot_ws,file_store,file_media_guard,http_model_client}.ts`, `src/entrypoints/cli.ts`, `tests/slice1_blackbox.test.ts`, `tests/adapters_onebot.test.ts`

---

### Task 1: Domain Foundation (`ports.ts`, `session_key.ts`, `message_normalize.ts`)

**Depends on:** `none`

**Files:**
- Modify: `src/domain/ports.ts`
- Create: `src/domain/session_key.ts`
- Create: `src/domain/message_normalize.ts`
- Test: `tests/domain_normalize.test.ts`

**Interfaces:**
- Produces:
  - `ports.ts`: `Clock` (`nowMs(): number`, `localHour(ms: number): number`, `formatLocal(ms: number): string`), `Random` (`next(): number`), `Logger` (`info/warn/error(msg: string): void`), `OneBotTransport`, `OutboxStore`, `SessionStore`, `ModelClient`, `MediaGuard`
  - `session_key.ts`: `parseSessionKey(raw: string) -> SessionKey | null`, `formatSessionKey(kind: "group" | "private", id: string, persona?: string) -> string`, `isValidQqId(id: string) -> boolean`
  - `message_normalize.ts`: `normalizeInboundMessage(raw: RawOneBotMessage, selfId: string) -> NormalizedMessage | { dropped: true, reason: string }`

- [ ] **Step 1: Write failing tests in `tests/domain_normalize.test.ts`**

Test: valid/invalid session keys (`qq:group:70001`, `qq:private:10001`, `#凯尔希`, invalid format fail-closed); CQ-code & segment-array parsing (`text`, `at`, `reply`, `image`, `video`, `record`, `json`, `face`, `mface`, `forward`); face/mface restored ONLY in `modelText` and excluded from `gateText`; bare `@` -> `（被 @ 了一下，没说话）`; non-`@` punctuation/emoji-only dropped; nickname priority `card -> nickname -> userId`; private message always `mentioned = true`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/domain_normalize.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `ports.ts`, `session_key.ts`, `message_normalize.ts`**

Strictly pure `src/domain/`, each `<= 300 LOC`.

- [ ] **Step 4: Run test & `./bin/verify-fast`**

Run: `npx vitest run tests/domain_normalize.test.ts && ./bin/verify-fast`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/domain/ports.ts src/domain/session_key.ts src/domain/message_normalize.ts tests/domain_normalize.test.ts
git commit -m "feat(domain): 实现会话键、端口契约与入站消息标准化"
```

---

### Task 2: Gate Admission, Coalescing Window, Free Beat, Curfew & Autonomous Timing

**Depends on:** `Task 1`

**Files:**
- Create: `src/domain/gate.ts`
- Create: `src/domain/timing_policy.ts`
- Test: `tests/domain_gate_timing.test.ts`

**Interfaces:**
- Consumes: `session_key.ts`, `message_normalize.ts`
- Produces:
  - `gate.ts`: `evaluateGate(msg: NormalizedMessage, ctx: GateContext) -> GateDecision` (`reject` | `mandatory` | `free_beat`), `canUseDraw(groupId, senderId, ctx) -> boolean`, `canUseBypass(groupId, senderId, ctx) -> boolean`
  - `timing_policy.ts`: `isCurfewHour(localHour: number) -> boolean` (`[2, 9)`), `computeBrowseIntervalSec(ratePerHour: number, rand01: number) -> number | null`, `CoalescerState` (15s per `chatKey+sender`, cancel-and-reset, last-anchor, any-`@` makes group mandatory), `FreeBeatState` (60s default, 1s tick, `freeBatchMax=50` drop-oldest, anti-cut `min(8s, beat/3)` cap `min(20s, beat)`, backpressure & atomic requeue-to-head on failure, curfew defer), `computeLurkHeader(state) -> string`

- [ ] **Step 1: Write failing tests in `tests/domain_gate_timing.test.ts`**

Cover Spec B1–B6 and Vectors `GATE-01`..`GATE-19`:
- Private: `MASTER_QQ` -> master mandatory; `privateWhitelist` -> friend mandatory (not master); stranger -> silent reject.
- Group: `GROUPS` undefined -> reject all (including master); `GROUPS=""` -> allow all; non-empty list -> allow listed only.
- Group routing: `@` -> mandatory; forward/reply-forward without `@` -> reject without expanding; reply-to-bot without `@` -> free beat.
- Coalescing 15s per `(chatKey, sender)`, independent senders, persona binding locked at window creation.
- Free beat 60s, curfew `[02:00, 09:00)` defers free beat & autonomous speak without blocking `@`/private, anti-cut extension, `freeBatchMax` overflow drops oldest, busy backpressure, failed commit atomic requeue-to-head.
- Autonomous browse interval `T = (3600/rate)*(1+(2r-1)*0.3)`, 12 min quiet requirement, max 10s tick delta, lurk/speak header transitions.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/domain_gate_timing.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/domain/gate.ts` and `src/domain/timing_policy.ts`**

Pure deterministic state machines (`<= 300 LOC` each).

- [ ] **Step 4: Run test & `./bin/verify-fast`**

Run: `npx vitest run tests/domain_gate_timing.test.ts && ./bin/verify-fast`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/domain/gate.ts src/domain/timing_policy.ts tests/domain_gate_timing.test.ts
git commit -m "feat(domain): 实现规则闸、合并窗口、自由拍与宵禁策略"
```

---

### Task 3: Personas Registry & Command Router (`personas.ts`, `commands.ts`)

**Depends on:** `Task 2`

**Files:**
- Create: `src/domain/personas.ts`
- Create: `src/domain/commands.ts`
- Test: `tests/domain_commands.test.ts`

**Interfaces:**
- Consumes: `gate.ts`
- Produces:
  - `personas.ts`: `BUILTIN_PERSONAS` (9 sorted: `claude`, `gemini`, `grok`, `qwen`, `凯尔希`, `爱莉希雅`, `长征机`, `鲸鱼娘`, `默认`), `resolvePersona(name: string, available: readonly string[]) -> string` (dangling falls back to `默认`)
  - `commands.ts`: `routeCommand(input: CommandInput) -> CommandResult` (exact routing order C3, permissions & exact receipts C4 for `/help`/`/帮助`, `/查询可用人格`/`/人格`, `/切换人格 <名>`/`/人格 <名>`, `/new`, `/压缩`, `/meta`, `/开看图`, `/关看图`, unknown `/xxx`, friend private subset, reserved Slice 2+ slots silent for non-master)

- [ ] **Step 1: Write failing tests in `tests/domain_commands.test.ts`**

Cover Spec C1–C4 and Vectors `CMD-01`..`CMD-07`:
- Exact receipt texts for `/help` (30s cooldown non-master, allowlist semantics), `/人格`, `/切换人格`, `/new` (group rejected, private busy vs success), `/压缩`, `/meta` (case-insensitive after stripping `[图片 ...]`, no-image receipt), `/开看图`/`/关看图`, unknown `/foo` (master receipt vs non-master silent), friend private whitelist subset.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/domain_commands.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/domain/personas.ts` and `src/domain/commands.ts`**

Pure functions (`<= 300 LOC` each).

- [ ] **Step 4: Run test & `./bin/verify-fast`**

Run: `npx vitest run tests/domain_commands.test.ts && ./bin/verify-fast`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/domain/personas.ts src/domain/commands.ts tests/domain_commands.test.ts
git commit -m "feat(domain): 实现九人格注册表与斜杠指令路由"
```

---

### Task 4: Egress Validation Pipeline & Two-Phase Outbox Policy

**Depends on:** `Task 1`

**Files:**
- Create: `src/domain/egress_policy.ts`
- Create: `src/domain/outbox_policy.ts`
- Test: `tests/domain_egress_outbox.test.ts`

**Interfaces:**
- Produces:
  - `egress_policy.ts`: `MAX_UTTERANCES_PER_ROUND = 6`, `countSegments(text: string) -> number`, `normalizeForDedup(text: string) -> string`, `longestCommonSubstringLen(a: string, b: string) -> number`, `splitGroupBubble(text: string) -> string[]`, `validateEgress(req: EgressRequest, state: EgressRoundState) -> EgressValidationResult`
  - `outbox_policy.ts`: `OUTBOX_PENDING_EXPIRE_MS = 600_000`, `computeInflightGraceMs(pacingSec: number, sectionSpanSec: number) -> number`, `buildIdempotencyKey(...) -> string`, `decideNextOutboxAction(head: OutboxEntry, nowMs: number, pacingState: PacingState) -> OutboxDecision` (`send` | `wait` | `drop_expired` | `drop_interrupted`)

- [ ] **Step 1: Write failing tests in `tests/domain_egress_outbox.test.ts`**

Cover Spec D1–D7 and Vectors `EGR-01`..`EGR-08`, `OUT-01`..`OUT-03`:
- 6-utterance round cap (7th returns `这一轮发得太密了，先停一下`; rejected calls do NOT increment count).
- `say_words` group max 3 messages; single message 2–3 lines `<= 120` codepoints without list prefix auto-splits with reply/`@` only on first bubble.
- Empty, free-round `> 4` segments (URLs, paired quotes, numbers preserved), markdown ban, secret/path ban (`sk-`, `/Users/`, `/home/`, `~/`, `ey...`, `Bearer `), 200-entry dedup, 40-entry `>= 24`-char anti-plagiarism (URLs stripped), 40-entry URL allowlist, `@` validation (`all` banned, max 3, group member fail-closed).
- Outbox two-phase: zero-retry on uncertain/interrupted inflight past grace, pending `> 600s` dropped, pacing slot rollback on send failure, idempotency key dedup.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/domain_egress_outbox.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/domain/egress_policy.ts` and `src/domain/outbox_policy.ts`**

Pure deterministic modules (`<= 300 LOC` each).

- [ ] **Step 4: Run test & `./bin/verify-fast`**

Run: `npx vitest run tests/domain_egress_outbox.test.ts && ./bin/verify-fast`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/domain/egress_policy.ts src/domain/outbox_policy.ts tests/domain_egress_outbox.test.ts
git commit -m "feat(domain): 实现出站发言校验管线与两阶段 Outbox 策略"
```

---

### Task 5: Config Schemas & Circuit-Breaker Model Routing

**Depends on:** `Task 1`

**Files:**
- Create: `src/domain/config_schema.ts`
- Create: `src/domain/circuit_breaker.ts`
- Test: `tests/domain_config_breaker.test.ts`

**Interfaces:**
- Produces:
  - `config_schema.ts`: `DEFAULT_FISH_CONFIG`, `validateFishConfig(raw: unknown) -> { config: FishConfig, warnings: string[] }`, `validateEnv(env: Record<string, string | undefined>) -> { ok: boolean, config?: EnvConfig, errors: string[] }`, `validateModelsConfig(raw: unknown) -> { ok: boolean, config?: ModelsConfig, errors: string[] }`
  - `circuit_breaker.ts`: `classifyModelError(err: ModelErrorInfo) -> "no_switch" | "switch_only" | "hard_trip" | "transient_trip"`, `CircuitBreakerRegistry` (process-shared by `provider/modelId`, 1 hard / 2 consecutive transient -> 180s open, single half-open probe, earliest-expiry fallback when all open), `buildCandidateChain(role, groupId, modelsConfig) -> ModelCandidate[]`

- [ ] **Step 1: Write failing tests in `tests/domain_config_breaker.test.ts`**

Cover Spec E1–E4 and Vectors `CFG-01`..`CFG-02`, `FB-01`..`FB-02`:
- `fish.config.json`: defaults, field bounds, secret-key block rejection (`apiKey`/`token`/`secret` anywhere inside controlled block), `privateWhitelist` invalid item ignored with warning, retired keys warn only, Non-Goals keys ignored safely.
- `models.json`: `vision_fallback` + `fallbacks.vision` mutual exclusion error, `byGroup` rejects `qq:group:123` and rejects `embedding`/`asr`, missing provider error.
- Circuit breaker: 401 -> 1-strike open (180s), 429 -> 1st switch only / 2nd open, cancel/400/context-overflow -> no switch no trip, half-open single probe, all-open tries earliest-expiry.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/domain_config_breaker.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/domain/config_schema.ts` and `src/domain/circuit_breaker.ts`**

Pure deterministic modules (`<= 300 LOC` each).

- [ ] **Step 4: Run test & `./bin/verify-fast`**

Run: `npx vitest run tests/domain_config_breaker.test.ts && ./bin/verify-fast`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/domain/config_schema.ts src/domain/circuit_breaker.ts tests/domain_config_breaker.test.ts
git commit -m "feat(domain): 实现配置校验模型与共享熔断路由策略"
```

---

### Task 6: Compaction Profile Card & Mechanical Fallback (`compaction_policy.ts`)

**Depends on:** `Task 1`

**Files:**
- Create: `src/domain/compaction_policy.ts`
- Test: `tests/domain_compaction.test.ts`

**Interfaces:**
- Produces:
  - `compaction_policy.ts`: `resolveCompactThreshold(provider, model, config) -> number`, `shouldTriggerCompaction(usage, threshold, force) -> boolean`, `parseAndVerifyProfileCard(rawJson: string, pageTexts: readonly string[], prevCard?: ProfileCard) -> { ok: true, card: ProfileCard } | { ok: false, reason: string }`, `renderCompactedPage(card: ProfileCard | null, meta: PageMeta, tailEntries: readonly RawEntry[]) -> string` (enforcing `<= 300`-char card cap with priority drop order done -> threads -> promises -> mood, and 50 tail entries)

- [ ] **Step 1: Write failing tests in `tests/domain_compaction.test.ts`**

Cover Spec F-前段 and Vectors `CMP-01`..`CMP-02`:
- `byModel[provider/model]` > `byModel[provider]` > `compact.maxTokens`; unknown usage never triggers; force triggers regardless.
- Verbatim quote check drops hallucinated quotes; `<= 300`-char truncation order; previous-card merge drops unhit old open threads; mechanical fallback produces time header + last 50 tail entries.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/domain_compaction.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/domain/compaction_policy.ts`**

Pure module (`<= 300 LOC`).

- [ ] **Step 4: Run test & `./bin/verify-fast`**

Run: `npx vitest run tests/domain_compaction.test.ts && ./bin/verify-fast`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/domain/compaction_policy.ts tests/domain_compaction.test.ts
git commit -m "feat(domain): 实现换页压缩剖面卡片与机械降级策略"
```

---

### Task 7: Application Orchestration Layer (`src/app/`)

**Depends on:** `Task 2`, `Task 3`, `Task 4`, `Task 5`, `Task 6`

**Files:**
- Create: `src/app/config_loader.ts`
- Create: `src/app/outbox_dispatcher.ts`
- Create: `src/app/round_orchestrator.ts`
- Create: `src/app/inbound_pipeline.ts`
- Create: `src/app/ops_runner.ts`
- Test: `tests/app_orchestration.test.ts`

**Interfaces:**
- Consumes: all `src/domain/*` modules
- Produces:
  - `config_loader.ts`: `HotConfigManager` (mtime-based reload, retains last good config on invalid JSON, emits `[鱼缸] 配置...` logs)
  - `outbox_dispatcher.ts`: `OutboxDispatcher` (per-session serialized flush, pacing, atomic multi-section enqueue, `flushBeforeShutdown()`)
  - `round_orchestrator.ts`: `RoundOrchestrator` (exposes `say_words`/`say_media`/`say_meme`/`say_voice` tool handlers, enforces zero-leak of plain text/thinking/tool results, single zero-egress retry for `@` mandatory rounds, post-round compaction with 3 card retries -> mechanical fallback)
  - `inbound_pipeline.ts`: `InboundPipeline` (per-session serial queue, routes commands vs coalescer vs free beat, handles `notice` / `meta_event`)
  - `ops_runner.ts`: `runDoctorOps`, `runPingOps`, `runCompactAllOps` (live-fish guard, `--dry-run`, `--force`, `--best-effort`, `--only`)

- [ ] **Step 1: Write failing integration tests in `tests/app_orchestration.test.ts`**

Using pure in-memory fakes (zero network/disk):
- End-to-end `@` mandatory round: model calls `say_words` -> validated -> outbox two-phase -> transport `send_group_msg`; plain text / thinking never sent.
- Zero-egress retry happens ONCE on `@` mandatory round and NEVER on free beat (`[潜水]`).
- Hot config reload retains last good config on corrupted JSON.
- `compact:all` refuses live process without `--force`, supports `--dry-run`, and exits 1 when `failed > 0` without `--best-effort`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/app_orchestration.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement all 5 `src/app/*.ts` modules**

Each `<= 400 LOC`, importing ONLY from `src/domain/` and `src/app/`.

- [ ] **Step 4: Run test & `./bin/verify-fast`**

Run: `npx vitest run tests/app_orchestration.test.ts && ./bin/verify-fast`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/ tests/app_orchestration.test.ts
git commit -m "feat(app): 实现入站编排、回合执行、Outbox 分发与运维用例"
```

---

### Task 8: Adapters, Entrypoints CLI & Full 48-Vector Black-Box Verification Suite

**Depends on:** `Task 7`

**Files:**
- Create: `src/adapters/onebot_ws.ts`
- Create: `src/adapters/file_store.ts`
- Create: `src/adapters/file_media_guard.ts`
- Create: `src/adapters/http_model_client.ts`
- Modify: `src/adapters/system_clock.ts`
- Modify: `src/entrypoints/cli.ts`
- Create: `tests/adapters_onebot.test.ts`
- Create: `tests/slice1_blackbox.test.ts`

**Interfaces:**
- Consumes: `src/domain/*`, `src/app/*`
- Produces:
  - `onebot_ws.ts`: `OneBotWsClient` (access_token URL encoding, 15s initial handshake no-reconnect-on-first-fail, exponential backoff + jitter after first connect, 90s/30s `get_status` 10s heartbeat, `yg<n>` echo matching, 20s call timeout)
  - `file_store.ts`: JSON/SQLite-backed `OutboxStore` & `SessionStore` (atomic write, crash recovery)
  - `file_media_guard.ts`: magic-byte verifier, 32 MiB cap, realpath root containment, `meme-inbox/` ban, PNG `tEXt`/`iTXt` `/meta` extractor (`<= 25 MiB`)
  - `http_model_client.ts`: 4-protocol HTTP client (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`)
  - `cli.ts`: `start` / `doctor` / `ping` / `compact:all` entrypoint

- [ ] **Step 1: Write failing tests in `tests/adapters_onebot.test.ts` and `tests/slice1_blackbox.test.ts`**

- `tests/adapters_onebot.test.ts`: covers Vectors `OB-01`..`OB-03` (first handshake failure does NOT reconnect; post-connect drop uses exponential backoff + jitter; 90s silence triggers `get_status` 10s probe -> disconnect on timeout; `retcode != 0`, 20s timeout, disconnect rejects inflight calls) + `file_media_guard` magic bytes, symlink escape rejection, `meme-inbox/` rejection, PNG `/meta` text chunk extraction.
- `tests/slice1_blackbox.test.ts`: loads `spec/vectors/slice1_blackbox_vectors.json` and executes automated assertions covering ALL **48 black-box vectors** across domains A, B, C, D, E, F, R (asserting vector count === 48, 0 skipped, 0 todo).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/adapters_onebot.test.ts tests/slice1_blackbox.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement adapters & `src/entrypoints/cli.ts`**

Each adapter `<= 250 LOC`, `cli.ts <= 200 LOC`.

- [ ] **Step 4: Run full verification suite (`./bin/verify-fast`, `./bin/verify-gate`, `./bin/verify-harness`, `./bin/doctor`)**

Run: `npx vitest run && ./bin/verify-fast && ./bin/doctor && ./bin/verify-harness`
Expected: All exit 0, 48/48 black-box vectors passing, 0 skipped, 0 todo, `verify-fast` stdout `<= 50` lines and `<= 10s`.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/ src/entrypoints/cli.ts tests/adapters_onebot.test.ts tests/slice1_blackbox.test.ts
git commit -m "feat(adapters): 实现 OneBot 适配器、CLI 入口与48项黑盒向量验收"
```
