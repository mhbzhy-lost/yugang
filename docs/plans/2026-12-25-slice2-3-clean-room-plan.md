# Yugang Clean-Room Slice 2 + Slice 3 Implementation Plan

> **For agentic workers (Room 2 — Clean Room):** You MUST NEVER read, grep, or open any file in `/home/mhbzhy/yugang`. Design and implement strictly from the sanitized specs and black-box vectors in `/home/mhbzhy/yugang-clean`. Work in TDD order, respect `node-referee` 4-layer DAG & physical LOC limits (`domain <= 299`, `app <= 399`, `adapters <= 249`, `entrypoints <= 199`), zero `any`/`@ts-ignore`/`biome-ignore`/`enum`, `.ts` relative imports.

**Goal:** Complete full migration of all remaining Yugang domains — Slice 2 (`F-后段` 长期记忆, `H` 语音/ASR/入站媒体, `I` 提醒/表情/回溯/看图, `J` 调研/视频, `K` `/coding`, `Q` `/关注`) and Slice 3 (`L` 截图, `M` 画图 ComfyUI/云端/角色卡, `N` 表情包/梗百科, `O` 新闻播报, `P` 浏览器 sidecar & SSRF, `R-后段` 7 服务 Compose 拓扑与全部运维 CLI) — passing all 56 new black-box vectors (104 total) and all `node-referee` gates.

**Architecture:** Extend `yugang-clean`'s 4-layer DAG with zero file overlap across parallel worktrees:
- **Wave 0 (`main` baseline lockstep):** Commit specs, 56 black-box vectors, `compose.yaml` (7-service topology), and extended `package.json` CLI scripts; advance `refs/referee/last-green`.
- **Wave 1 (6-way parallel worktrees, pure `src/domain/`):** Memory, Voice/Remind/React/Recall/Look/Watch, Research/Video/Coding, Screenshot/Browser/SSRF, Draw/Remote/LoRA, Meme/Slang/News/OpsExt.
- **Wave 2 (4-way parallel worktrees, `src/app/` + `src/adapters/`):** Memory & Slice 2 Tools Runner, Coding & Research/Video Runner, Screenshot/Draw/Meme/Slang/News Runner, Browser/OpsExt Runner & Sidecar/ComfyUI HTTP Adapters.
- **Wave 3 (Integration on `main`):** Wire `src/entrypoints/cli_ext.ts` + `src/entrypoints/cli.ts`, add `tests/slice2_blackbox.test.ts` (28 vectors) & `tests/slice3_blackbox.test.ts` (28 vectors) using `"blackbox:<id>"` titles, update `.harness/features.json` to all `"passing"`, verify all gates.

**Specs & Vectors:**
- `/home/mhbzhy/yugang-clean/docs/specs/2026-12-25-slice2-behavioral-spec.md` + `spec/vectors/slice2_blackbox_vectors.json` (28 vectors)
- `/home/mhbzhy/yugang-clean/docs/specs/2026-12-25-slice3-behavioral-spec.md` + `spec/vectors/slice3_blackbox_vectors.json` (28 vectors)

## Global Constraints

- **Clean-Room Isolation:** Zero reads of `/home/mhbzhy/yugang`.
- **Physical LOC Caps:** `src/domain/*.ts <= 299`, `src/app/*.ts <= 399`, `src/adapters/*.ts <= 249`, `src/entrypoints/*.ts <= 199`.
- **Domain Purity:** `src/domain/` imports ONLY `./*.ts`; zero `process`/`Date`/`Math.random`/`fetch`/`performance`/dynamic `import(`.
- **Test Budget (`slot_04 <= 3500ms`):** All tests use injected clocks/transports/in-memory stores or `os.tmpdir()`; zero real network/sleep; black-box test titles MUST use `"blackbox:<id>"` (NEVER `"vector:"`).
- **Non-Goals Enforced:** No WeChat (`NG-05`), no 7-day old global media fallback (`NG-02`), no `bili_video`/`ammo` (`NG-03`), no `weeklyGroupId` (`NG-04`), no global `voiceHotFix` (`NG-06`), no dual-track `drawBackend`/`chatDraw` (`NG-07`/`NG-11`), `/eh`/`/avscan` converged into `dispatch_research(mode="eh")` (`NG-12`), single sandbox root (`NG-13`).

## Review Focus

- **Memory Optimistic Lock & Public Sanitization Fail-Closed (F1–F4):** Approving `公共` must fail-closed if AI sanitization fails; fingerprint mismatch must abort without mutation; `EXPIRE`/`SUPERSEDE` missing target rolls back entire batch; header snapshot `<= 2500` chars (people only) & dynamic recall `<= 600` chars with 4-round cooldown.
- **SSRF Guard & Renderer/ComfyUI HTTP Security (L4, M3, P3):** Reject loopback/private/metadata/internal hostnames/single-label/hex-octal-decimal IPv4/IPv6-mapped IPv4; `COMFYUI_URL` strictly `http://127.0.0.1[:port]`; renderer/browser disable redirects, enforce body caps & PNG magic bytes; `creds`/`quota`/`browser:login` never leak plaintext secrets/cookies.
- **Sync Prechecks & Single-Flight Locks (K1, L1, M4, N1, P1):** `draw_remote` validates all 6 prechecks before locking/submitting (`submitted=false` vs `submitted=true`); `/截图` & `screenshot_messages` share group single-flight & 30s cooldown (master exempt); `say_meme` double-checks 8-min cooldown; `remind` enforces 8/group across sessions.
- **Protected Globs & Baseline Lockstep (Wave 0):** `compose.yaml`, `spec/vectors/slice{2,3}_blackbox_vectors.json`, and `package.json` scripts must be committed & locked into `refs/referee/last-green` in Wave 0 before any Wave 1 worktrees branch off.
- **Vitest 3.5s Budget & Zero Skips:** Adding 56 black-box vectors + 10 unit/app/adapter test suites must stay `< 1500ms` total in Vitest (`slot_04 <= 3500ms`) with `0` skipped and `0` todo.

---

## Wave Breakdown

### Wave 0: Baseline Lockstep (`main`)
- Files: `compose.yaml`, `package.json`, `docs/specs/2026-12-25-slice{2,3}-behavioral-spec.md`, `docs/plans/2026-12-25-slice2-3-clean-room-plan.md`, `spec/vectors/slice{2,3}_blackbox_vectors.json`.
- Add CLI scripts in `package.json`: `memory`, `memes`, `slang`, `smoke:news`, `browser:login`, `creds`, `quota`, `tts` (keeping `verify:fast`/`verify:gate`/`doctor:harness` intact).
- Commit on `main`, run `NODE_REFEREE_ALLOW_PROTECTED_EDIT=1 ./bin/verify-gate`, `git update-ref refs/referee/last-green HEAD`, verify `./bin/verify-gate` passes without override.

### Wave 1: 6-Way Parallel Domain Worktrees (Disjoint Files)
- **T1 (`feat/s2-memory`)**: `src/domain/memory_policy.ts`, `src/domain/memory_render.ts`, `tests/domain_memory.test.ts`
- **T2 (`feat/s2-voice-tools`)**: `src/domain/voice_asr_policy.ts`, `src/domain/remind_react_policy.ts`, `src/domain/recall_look_watch_policy.ts`, `tests/domain_slice2_tools.test.ts`
- **T3 (`feat/s2-research-coding`)**: `src/domain/research_video_policy.ts`, `src/domain/coding_policy.ts`, `tests/domain_research_coding.test.ts`
- **T4 (`feat/s3-screen-browser`)**: `src/domain/screenshot_policy.ts`, `src/domain/browser_policy.ts`, `src/domain/ssrf_guard.ts`, `tests/domain_screenshot_browser.test.ts`
- **T5 (`feat/s3-draw`)**: `src/domain/draw_policy.ts`, `src/domain/draw_remote_policy.ts`, `tests/domain_draw.test.ts`
- **T6 (`feat/s3-meme-news-ops`)**: `src/domain/meme_slang_policy.ts`, `src/domain/news_policy.ts`, `src/domain/ops_ext_policy.ts`, `tests/domain_meme_news_ops.test.ts`

### Wave 2: 4-Way Parallel App & Adapters Worktrees (Disjoint Files)
- **T7 (`feat/app-s2-core`)**: `src/app/memory_manager.ts`, `src/app/slice2_tools_runner.ts`, `tests/app_slice2.test.ts`
- **T8 (`feat/app-s2-coding`)**: `src/app/coding_runner.ts`, `src/app/research_video_runner.ts`, `tests/app_coding_research.test.ts`
- **T9 (`feat/app-s3-media`)**: `src/app/screenshot_runner.ts`, `src/app/draw_runner.ts`, `src/app/meme_slang_news_runner.ts`, `tests/app_slice3_media.test.ts`
- **T10 (`feat/adapters-s23`)**: `src/app/browser_runner.ts`, `src/app/ops_ext_runner.ts`, `src/adapters/sidecar_http.ts`, `src/adapters/comfyui_client.ts`, `tests/adapters_sidecars.test.ts`

### Wave 3: Integration, CLI Wiring & 56-Vector Black-Box Suites (`main`)
- Files: `src/entrypoints/cli_ext.ts` (`<= 199 LOC`), `src/entrypoints/cli.ts` (`<= 199 LOC`), `tests/slice2_blackbox.test.ts` (28 `blackbox:<id>`), `tests/slice3_blackbox.test.ts` (28 `blackbox:<id>`), `.harness/features.json` (all domains A–R `"passing"`).
- Full gate verification: `npx vitest run && ./bin/verify-fast && ./bin/verify-gate && ./bin/doctor && ./bin/verify-harness`.
