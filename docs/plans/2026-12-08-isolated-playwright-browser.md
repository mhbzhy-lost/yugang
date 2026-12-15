# Isolated Playwright Browser Subagent Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order (prerequisite `docs/plans/2026-12-08-sandbox-exec.md` is already merged on `main`; this plan reuses `resolveSandboxClient`, `sandboxSessionIdOf`, `SandboxClient.write`, `sanitizeSandboxOutput`, and `sandbox_read`/`sandbox_grep`/`sandbox_exec` with **zero changes to sandbox code or permissions**). Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Add a fully isolated, proxy-enabled, persistent Playwright browser sidecar operated by a dedicated browser subagent, publishing all captured web content directly into the caller's `(group × persona)` sandbox workspace for retrieval via `sandbox_read`/`sandbox_grep`/`sandbox_exec`, backed by `pi-durable` progressive audit querying and a local pre-login sync Skill.

**Architecture:** A dedicated `browser` sidecar container built from `docker/Dockerfile.browser` (pinning an official Playwright ARM64 image digest and matching exact `playwright` npm version) runs an authenticated HTTP RPC service (`browser-server/server.mjs`) plus an embedded local SSRF-guard HTTP/CONNECT proxy (`127.0.0.1:<guard>`) chaining to the host proxy (`http://host.docker.internal:7897`). The sidecar mounts only per-persona persistent profiles (`var/browser-profiles/<persona>`) and screenshot media (`var/media/browser`). In `fish`, a deferred `browser` tool runs an isolated `pi-ai` subagent (`agents/browser/`), syncs every sanitized step capture into the caller's sandbox workspace (`browser/<runId>/`, inheriting `(group × persona)` UID isolation without relaxing master-only `read`/`grep`), progressively commits structured redacted audit details via `api.details()` into `pi-durable` (queryable via read-only `npm run ops -- browser`), and provides a local Skill that exports cross-platform `storageState({ indexedDB: true })` and merges it into the Linux container profile (local or via SSH to `macmini`).

**Tech Stack:** TypeScript (Node 26, `node:sqlite`, `node:test`), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, Playwright ≥ 1.52 (`mcr.microsoft.com/playwright` ARM64 sidecar via `docker/Dockerfile.browser`), Docker Compose (bind mounts only), `sandbox-exec` sidecar client (`src/sandbox/client.ts`).

**Spec & Prerequisite:**
- Conversation-confirmed design decisions (2026-12-08): isolated persistent browser per persona, host proxy passthrough with SSRF guard, group-accessible via subagent, full raw capture retrievable by fish via sandbox (`sandbox_read`/`sandbox_grep`/`sandbox_exec`) with `(group × persona)` isolation, unrestricted browser actions, `pi-durable` as audit source of truth + read-only query CLI, local pre-login Skill using cross-platform `storageState({ indexedDB: true })` incremental sync.
- Prerequisite plan (already merged on `main`): `docs/plans/2026-12-08-sandbox-exec.md` (`docs/plans/2026-12-08-sandbox-exec-spec.md`).

## Global Constraints

- **Git:** Prefer `git1`, fallback to `git`; commit messages follow `type(scope): 中文祈使句` (no AI attribution).
- **Paths:** All runtime/data paths derive exclusively from `src/paths.ts` (`REPO_ROOT`, `DATA_HOME`, `MEDIA_ROOT`, `AGENTS_ROOT`, etc.); no ad-hoc relative path joins.
- **Registration & Assembly:** `src/index.ts` stays registration-only (`test/index-registration.test.ts`); `src/harness.ts` stays `.install(...)`-only (`test/harness-assembly.test.ts`).
- **Prompts & Tools:** Model-visible text lives only in `prompt/`, `agents/<name>/`, and `src/tools/<name>/TOOL.md`; new tools must register in `src/tools/loader.ts` `FACTORIES` with `deferred: true`, `callers: ["model"]`, and always return a `ToolRegistration` even when `browserServerUrl` is unset (so `npm run prompts` sees it; missing URL fails at execute time with `browser_unavailable`).
- **Config Four-Way Sync:** Any new `fish.config.json` field must sync across `src/fish-config.ts`, `src/tools/config/TOOL.md`, `fish.config.example`, and consumer wiring (`FishOptions` / `ToolPackageDeps` / `src/app/runtime.ts` / `src/fish/tool-surface.ts`). Model role `browser` must also sync into `src/tools/config/{tool.ts,schema.json,messages.json,TOOL.md}` so `models_switch` supports hot switching.
- **Master Tools Unchanged:** Keep master-only `read`/`grep`/`write`/`tree` under `MASTER_QQ` gate (only tighten `src/tools/fs-shared.ts` `resolveInside` to also deny `var/cliproxyapi` and `BROWSER_PROFILES_ROOT` via `relative(REPO_ROOT, ...)` plus literal fallback).
- **Docker Compose:** Pin base image `@sha256:` digest in `docker/Dockerfile.browser`, zero named volumes (bind mounts only for Time Machine), `user: "501:501"`, `TZ=Asia/Shanghai`, `NO_PROXY` must include `browser`, `fish.depends_on` keeps `- <name>` list syntax (`test/models.test.ts:499`, `test/sandbox-compose.test.ts:48`), `browser` attaches **only** to `default` network (never `internal: true` `sandbox-net`), and hardens with `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `pids_limit: 256`, `mem_limit: 2g`, `shm_size: "1gb"`, `tmpfs: /tmp`, `HOME=/tmp`, and `healthcheck`.
- **Security & Isolation:** Never leak credentials/cookies/OAuth tokens into prompts, `fish.db`, or logs; sanitize all captured web text with newline-preserving `sanitizeSandboxOutput` + double-pass `redactSecrets` (never 200-char single-line `sanitizeExternalText`); `browser` skips generic `withSeenLinkHarvest` on LLM summary text and only explicitly registers guard-verified `finalUrl`s; audit CLI must use `DatabaseSync(..., { readOnly: true })`.
- **Verification:** `npm test` and `npm run prompts` must pass without network access or real API keys.

## Review Focus

1. **Full SSRF & Proxy Bypass Prevention:** Guard proxy resolves DNS (`dns.lookup(..., { all: true })`) and blocks loopback/private/link-local/ULA/multicast/unspecified IPs, internal Docker hostnames (`fish`, `yugang-fish`, `sixty`, `yugang-60s`, `cliproxyapi`, `yugang-cliproxyapi`, `sandbox`, `yugang-sandbox`, `browser`, `yugang-browser`, `napcat`, `host.docker.internal`, `host.containers.internal`, `gateway.docker.internal`), non-HTTP schemes (`file://`, `chrome://`, `view-source:`), HTTP 302 redirects to private IPs, WebSocket upgrades to internal hosts, Service Workers (`serviceWorkers: "block"`), and WebRTC non-proxied UDP (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, `--proxy-bypass-list=<-loopback>`) — tested in Task 2.
2. **Newline-Preserving Capture Sync, 15KB Chunking & Degraded Fallback:** Captured webpage text (> 15KB, multi-line ARIA + innerText) preserves newlines via `sanitizeSandboxOutput` + double-pass `redactSecrets`, splits into ≤ 15KB UTF-8 chunks (`browser/<runId>/step-NN-p1.txt` aligning with `sandbox_read`'s 16K cap), writes `index.json`, uses `sandboxSessionIdOf(conversationId)` (guaranteeing `(group × persona)` UID isolation without burning `sandbox_fs` turn quota), and degrades cleanly with a surfaced warning if sandbox write fails — tested in Task 3.
3. **Progressive Audit Details Surviving Harness Timeout:** `toolTimeoutOverrides.browser` is set to `420`s (`runtime.ts:560`), and `tool.ts` calls `api.details(partial)` after every completed step; if harness aborts/rejects on step 4, `pi-durable` entries still retain steps 1–3 with `aborted: true`, redacted URLs/params, and observation excerpts — tested in Task 4 & Task 5.
4. **Prompt Injection, Link Laundering & Secret Redaction:** Malicious web text containing bidi/zero-width chars, fake instructions, or arbitrary attacker URLs in subagent summary must be sanitized/redacted and **must not** enter `seen-links` white-list; only guard-verified `finalUrl`s are eligible for `seen-links` — tested in Task 4 & Task 5.
5. **Cross-Platform Pre-Login Incremental Merge & Zero Secret Logging:** Importing `storageState({ indexedDB: true })` closes the idle context, merges cookies (promoting session cookies `expires: -1` to persistent expiry) & origins with prior state, hydrates LevelDB/IndexedDB offline via intercepted stub HTML pages (zero live network requests), cleans up the temp file, returns `409 busy` if a run is active, and never prints cookie/localStorage values — tested in Task 2 & Task 7.

---

### Task 1: Paths, Hot Config, `browser` Model Role (`models_switch`), `Dockerfile.browser`, and Compose Contract

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts:18-48`
- Modify: `src/fish-config.ts:309-410`, `src/fish-config.ts:1080-1155`
- Modify: `src/tools/config/TOOL.md:1-48`
- Modify: `src/tools/config/tool.ts:40-50`, `src/tools/config/tool.ts:205-220`
- Modify: `src/tools/config/schema.json:25-35`
- Modify: `src/tools/config/messages.json:18-26`
- Modify: `fish.config.example:85-95`
- Modify: `src/model/config.ts:60-100`, `src/model/config.ts:165-260`
- Modify: `config/models.example.json`
- Modify: `.env.example`
- Create: `docker/Dockerfile.browser`
- Modify: `compose.yaml:39-65`, `compose.yaml:150-167`
- Test: `test/browser-config.test.ts`

**Interfaces:**
- Produces:
  - `src/paths.ts`: `BROWSER_PROFILES_ROOT` (`DATA_HOME/browser-profiles`), `BROWSER_MEDIA_ROOT` (`MEDIA_ROOT/browser`)
  - `src/fish-config.ts`: `FishConfig.browserEnabled: boolean` (default `false`, `hot`), `FishConfig.browserMaxSteps: number` (default `12`, integer `1..30`, `hot`, validated with `Number.isInteger`), `FishConfig.browserMaxPerRound: number` (default `2`, integer `1..5`, `hot`, validated with `Number.isInteger`)
  - `src/model/config.ts`: `ModelRole` includes `"browser"`, `FishModelsSelection.browser: ResolvedRole` (optional in `models.json`, falls back to `main`), hot-switchable via `config` tool `models_switch`

- [ ] **Step 1: Write the failing test**

Create `test/browser-config.test.ts` asserting:
1. `BROWSER_PROFILES_ROOT` and `BROWSER_MEDIA_ROOT` derive from `DATA_HOME` / `MEDIA_ROOT`.
2. `FISH_CONFIG_FIELDS` marks `browserEnabled`, `browserMaxSteps`, and `browserMaxPerRound` as `hot`; their `check` functions accept valid values and reject `0`, `31`, `1.5` (non-integer).
3. `loadFishModels` resolves `models.browser` to `main` when omitted and to the configured target when present; `config` tool `schema.json` role enum includes `"browser"`.
4. `docker/Dockerfile.browser` pins `mcr.microsoft.com/playwright@sha256:...` and installs the exact matching `playwright` version into `/srv`; `compose.yaml` defines `browser` with `build: docker/Dockerfile.browser`, `user: "501:501"`, `cap_drop: [ALL]`, `no-new-privileges:true`, `pids_limit: 256`, `mem_limit: 2g`, `shm_size: "1gb"`, `healthcheck`, `networks: [default]` only (not `sandbox-net`), no `ports:`, no mount of `.env`/`config`/`fish.db`, and `fish.environment.NO_PROXY` includes `browser` while `fish.depends_on` keeps list syntax.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-config.test.ts`
Expected: FAIL with missing exports `BROWSER_PROFILES_ROOT` / `browserEnabled` / `browser` model role / `docker/Dockerfile.browser`.

- [ ] **Step 3: Implement paths, config fields, model role + `models_switch`, `Dockerfile.browser`, and `compose.yaml`**

1. In `src/paths.ts`, export `BROWSER_PROFILES_ROOT` and `BROWSER_MEDIA_ROOT` with env overrides.
2. In `src/fish-config.ts`, add `browserEnabled` (`false`, `hot`), `browserMaxSteps` (`12`, `hot`, integer `1..30` via `Number.isInteger` validator), and `browserMaxPerRound` (`2`, `hot`, integer `1..5`) to `FishConfig`, `FISH_CONFIG_FIELDS`, and `DEFAULTS`; mirror in `src/tools/config/TOOL.md` and `fish.config.example`.
3. In `src/model/config.ts`, `config/models.example.json`, and `src/tools/config/{tool.ts,schema.json,messages.json,TOOL.md}`, add optional `browser` role mirroring `drawer` (including `models_switch` support).
4. In `.env.example`, document `BROWSER_SERVER_URL`, `BROWSER_SERVER_TOKEN`, `BROWSER_PROFILES_ROOT`, `BROWSER_MEDIA_ROOT`, and note `BROWSER_PROXY` as compose-only (`.env` is never mounted into `browser`).
5. Create `docker/Dockerfile.browser`: `FROM mcr.microsoft.com/playwright:v1.52.0-noble@sha256:<verified-arm64-digest>` (verify real digest before committing), `WORKDIR /srv`, install exact matching `playwright@1.52.0` (`npm install --omit=dev playwright@1.52.0` so `/srv/node_modules/playwright` resolves in ESM without re-downloading browsers, using preinstalled `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`), `COPY browser-server/ /srv/`, `CMD ["node", "/srv/server.mjs"]`.
6. In `compose.yaml`, append `- browser` to `fish.depends_on`, add `BROWSER_SERVER_URL: http://browser:9333` and `BROWSER_SERVER_TOKEN` passthrough, append `,browser` to `NO_PROXY`, and add the hardened `browser` service attached **only** to `networks: [default]` mounting `./browser-server:/srv-code:ro` (or baking via `build` with `docker compose build browser` — use `build` so `/srv/node_modules` sits cleanly next to `/srv/server.mjs`, matching `sandbox` pattern), `./var/browser-profiles:/profiles`, `./var/media/browser:/media/browser`, plus `tmpfs: /tmp` and `HOME=/tmp`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/browser-config.test.ts test/drawer-role.test.ts test/models.test.ts test/sandbox-compose.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/paths.ts src/fish-config.ts src/tools/config/ fish.config.example src/model/config.ts config/models.example.json .env.example docker/Dockerfile.browser compose.yaml test/browser-config.test.ts
git1 commit -m "feat(browser): 增加浏览器路径、热配置、模型角色与侧车镜像编排"
```

---

### Task 2: Two-Layer SSRF Guard Proxy, Authenticated Sidecar RPC & Safe StorageState Importer (`browser-server/`)

**Depends on:** `Task 1`

**Files:**
- Create: `browser-server/ssrf.mjs` (single source of truth, zero external dependencies)
- Create: `src/browser/ssrf.ts` (typed re-export of `browser-server/ssrf.mjs`)
- Create: `browser-server/guard-proxy.mjs` (local HTTP + CONNECT proxy with DNS lookup SSRF check forwarding to upstream `BROWSER_PROXY`)
- Create: `browser-server/storage-merge.mjs` (incremental `storageState` merger + session cookie promotion, pure functions)
- Create: `browser-server/server.mjs`
- Test: `test/browser-ssrf.test.ts`

**Interfaces:**
- Produces:
  - `browser-server/ssrf.mjs` & `src/browser/ssrf.ts`: `validateBrowserUrl(rawUrl: string)`, `isBlockedHost(hostname: string)`, `isBlockedIp(ip: string)`, `sanitizePersonaDirName(persona: string)`, `validateRunId(runId: string)` (`^[a-z0-9-]{8,64}$`)
  - `browser-server/guard-proxy.mjs`: `startGuardProxy(opts: { upstreamProxyUrl?: string; lookup?: typeof dns.lookup }): Promise<{ url: string; close(): Promise<void> }>`
  - `browser-server/storage-merge.mjs`: `mergeStorageStates(existing: StorageState | null, incoming: StorageState, nowSec?: number): StorageState`
  - `browser-server/server.mjs` HTTP JSON API (internal port `9333`, bearer token `BROWSER_SERVER_TOKEN` constant-time check on all non-`/health` routes, 20MB JSON body limit):
    - `GET /health` → `{ ok: true, activePersona: string | null, activeRunId: string | null }`
    - `POST /session/action` body `{ persona, runId, step, action, params }` → `{ ok, action, requestUrl?, finalUrl, title, status?, snapshot?, text?, screenshotRelPath?, tabs?, error? }` (rejects stale `runId` with `409 stale_run`)
    - `POST /session/abort` body `{ runId }` → `{ ok: true }` (aborts in-flight page navigation/action)
    - `POST /profile/import-storage-state` body `{ persona, storageState }` → `409 busy` if a run is active; otherwise offline-hydrates merged `storageState` into `/profiles/<safePersona>` and returns `{ ok, persona, domains: string[], cookieCount: number, originCount: number }`
    - `POST /session/close` body `{ persona? }` → `{ ok: true }`

- [ ] **Step 1: Write the failing test**

Create `test/browser-ssrf.test.ts` testing:
1. `validateBrowserUrl` allows `https://example.com` and rejects non-HTTP schemes (`file://`, `javascript:`, `data:`, `chrome://`, `view-source:`), internal hostnames (`localhost`, `*.localhost`, `localhost.`, `host.docker.internal`, `host.containers.internal`, `gateway.docker.internal`, `fish`, `yugang-fish`, `sixty`, `yugang-60s`, `cliproxyapi`, `yugang-cliproxyapi`, `sandbox`, `yugang-sandbox`, `browser`, `yugang-browser`, `napcat`), and private/loopback/link-local/ULA/IPv4-mapped/hex/decimal IPs (`127.0.0.1`, `0.0.0.0`, `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, `169.254.169.254`, `[::1]`, `[fe80::1]`, `[fc00::1]`, `[::ffff:127.0.0.1]`, `http://0x7f000001/`, `http://2130706433/`).
2. `startGuardProxy` integration test: using a mock `lookup` returning `127.0.0.1` for `evil.nip.io` and a local dummy HTTP server on `127.0.0.1:<port>`, assert HTTP proxy requests and `CONNECT` tunnels to `evil.nip.io:<port>` and `127.0.0.1:<port>` return `403` and the local dummy server receives **zero** requests.
3. `mergeStorageStates` unit test: merging site B into existing site A preserves site A's cookies/origins, overwrites matching `(domain, path, name)` cookies, and promotes session cookies (`expires: -1`) to persistent expiry (e.g., +90 days).
4. `sanitizePersonaDirName` & `validateRunId` reject `..`, `/`, `\`, and empty strings.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-ssrf.test.ts`
Expected: FAIL with missing modules `src/browser/ssrf.ts`, `browser-server/guard-proxy.mjs`, `browser-server/storage-merge.mjs`.

- [ ] **Step 3: Implement SSRF guard proxy, storage merger, and `browser-server/server.mjs`**

1. Implement `browser-server/ssrf.mjs` + typed re-export `src/browser/ssrf.ts`.
2. Implement `browser-server/guard-proxy.mjs`: handles both HTTP absolute-URI requests and `CONNECT` tunneling (covering HTTPS and WebSockets); runs `isBlockedHost(host)` and `dns.lookup(host, { all: true })` → `isBlockedIp(addr)` before forwarding to `BROWSER_PROXY` (or rejecting `403`).
3. Implement `browser-server/storage-merge.mjs` for incremental cookie + origin (`localStorage` & `indexedDB`) merging and session cookie expiry promotion.
4. Implement `browser-server/server.mjs`:
   - Verifies `await import("playwright")` on boot (exits `1` clearly on failure); cleans stale `Singleton{Lock,Socket,Cookie}` files under `/profiles/*` on startup; starts `guard-proxy` on `127.0.0.1:0`.
   - Enforces constant-time bearer `BROWSER_SERVER_TOKEN` auth on all non-`/health` endpoints (401 without logging token).
   - Launches at most 1 persistent context at a time via `launchPersistentContext("/profiles/" + safePersona, { headless: true, proxy: { server: guardProxy.url }, serviceWorkers: "block", acceptDownloads: false, args: ["--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] })`; idle timer (10 min) closes idle context; installs both `context.route("**/*", ...)` and `context.on("page", p => p.routeWebSocket("**/*", ...))`; checks `validateBrowserUrl` before `page.goto`.
   - Uses Playwright ≥ 1.52 `page.locator("body").ariaSnapshot({ mode: "ai" })` so every interactive element has a stable `ref` (`e12` etc.) usable by `click`/`type`/`select` (`ref` or CSS `selector` supported); writes screenshots to `/media/browser/<runId>/step-<NN>.png` after validating `runId` and integer `step`.
   - Tracks `activeRunId` (rejecting mismatched concurrent runs with `409 stale_run`, supporting `/session/abort`).
   - Implements `/profile/import-storage-state`: returns `409 busy` if `activeRunId` is set; closes current context; merges incoming state with `/profiles/<safePersona>/.yugang-storage-state.json` via `mergeStorageStates`; launches a one-shot `launchPersistentContext(dir, { storageState: merged, ... })`, fulfills each unique origin with an offline stub `<html></html>` via `context.route` (zero live network traffic) so Playwright's init script persists `localStorage` and `indexedDB` into the Linux profile, closes context, deletes the temporary merged file (retaining only non-secret domain metadata or updated encrypted profile), and never logs cookie/localStorage values.

- [ ] **Step 4: Run test to verify pass**

Run: `node --test test/browser-ssrf.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add browser-server/ src/browser/ssrf.ts test/browser-ssrf.test.ts
git1 commit -m "feat(browser): 实现双层 SSRF 守卫代理、鉴权侧车服务与登录态合并导入"
```

---

### Task 3: Newline-Preserving Sandbox Capture Bridge (`src/browser/sandbox-sink.ts`) & Master `fs-shared` Hardening

**Depends on:** `Task 1`

**Files:**
- Create: `src/browser/sandbox-sink.ts`
- Modify: `src/tools/fs-shared.ts:28-38` (block `var/cliproxyapi` and `BROWSER_PROFILES_ROOT`)
- Test: `test/browser-sandbox-sink.test.ts`

**Interfaces:**
- Consumes: `SandboxClient` (`src/sandbox/client.ts:46-52`, `write({ sessionId, path, content }, signal?)`), `sanitizeSandboxOutput` (`src/sandbox/client.ts:71-77`), `sandboxSessionIdOf` (`src/tools/sandbox-shared.ts:31-33`), `redactSecrets` (`src/media/draw-remote/redact.ts`), `BROWSER_PROFILES_ROOT` (`src/paths.ts`)
- Produces:
  - `src/browser/sandbox-sink.ts`:
    - `sanitizeBrowserCaptureText(text: string, maxChars: number, extraSecrets?: readonly string[]): string` (newline-preserving via `sanitizeSandboxOutput` + double-pass `redactSecrets`)
    - `redactAuditUrl(rawUrl: string, extraSecrets?: readonly string[]): string` (strips sensitive query params like `token`/`code`/`key`/`secret`/`access_token`/`auth` + `redactSecrets`)
    - `createBrowserSandboxSink(opts: { runId: string; conversationId: ConversationId | string; sandboxClient?: SandboxClient; maxChunkBytes?: number; extraSecrets?: readonly string[] }): BrowserSandboxSink`
    - `BrowserSandboxSink.saveStepCapture(step: number, meta: { action: string; requestUrl?: string; finalUrl?: string; title?: string; status?: number }, rawSnapshot?: string, rawText?: string, signal?: AbortSignal): Promise<{ files: string[]; warning?: string }>`
    - `BrowserSandboxSink.saveIndex(trace: { runId: string; task: string; persona: string; steps: unknown[]; summary: string; aborted: boolean }, signal?: AbortSignal): Promise<{ indexFile?: string; warning?: string }>`

- [ ] **Step 1: Write the failing test**

Create `test/browser-sandbox-sink.test.ts` testing:
1. `sanitizeBrowserCaptureText` preserves `\n` and indentation on a 250-line ARIA snapshot (not collapsed/truncated to 200 chars), strips bidi/zero-width chars, and redacts API keys/secrets in both passes.
2. `saveStepCapture` derives `sessionId = sandboxSessionIdOf(conversationId)`, combines ARIA snapshot + innerText into one logical stream per step, and splits > 15KB content into `browser/<runId>/step-01-p1.txt`, `step-01-p2.txt` (each ≤ `maxChunkBytes = 15_000`, aligning with `sandbox_read`'s 16K single-read limit), calling `sandboxClient.write({ sessionId, path, content }, signal)`.
3. If `sandboxClient` is undefined or `write` throws, `saveStepCapture` / `saveIndex` resolves cleanly with a non-fatal `warning` string without throwing.
4. `redactAuditUrl` masks `token=`, `code=`, `access_token=`, `api_key=` query params while preserving scheme/host/path.
5. `resolveInside` in `src/tools/fs-shared.ts` blocks `var/cliproxyapi/config.yaml` and paths inside `BROWSER_PROFILES_ROOT` (both derived via `relative(REPO_ROOT, BROWSER_PROFILES_ROOT)` and literal `var/browser-profiles` fallback).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-sandbox-sink.test.ts`
Expected: FAIL with missing `src/browser/sandbox-sink.ts` and `resolveInside` still allowing `var/browser-profiles/...`.

- [ ] **Step 3: Implement `src/browser/sandbox-sink.ts` and harden `src/tools/fs-shared.ts`**

1. Create `src/browser/sandbox-sink.ts` using `sanitizeSandboxOutput` + double-pass `redactSecrets` (never `sanitizeExternalText`), UTF-8 byte-bounded chunking at default `15_000` bytes, `saveIndex` writing `browser/<runId>/index.json` with per-step `chunks[]`, and non-fatal warning capture.
2. In `src/tools/fs-shared.ts` `resolveInside`, block `var/cliproxyapi` and `BROWSER_PROFILES_ROOT` (derived relative path when inside `REPO_ROOT`, plus literal `var/browser-profiles` fallback).

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/browser-sandbox-sink.test.ts test/tools.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/browser/sandbox-sink.ts src/tools/fs-shared.ts test/browser-sandbox-sink.test.ts
git1 commit -m "feat(browser): 实现保留换行的沙盒抓包桥并加固敏感目录封禁"
```

---

### Task 4: Browser Subagent Prompts (`agents/browser/`), RPC Client & Execution Loop

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Create: `agents/browser/system.md`
- Create: `agents/browser/tools.json`
- Modify: `src/prompt/index.ts:20-120`
- Modify: `scripts/prompts.ts:1-15` (update outdated comment referencing only two drawer agents)
- Modify: `test/prompts.test.ts:33-45`, `test/prompts.test.ts:180-190` (update `AGENT_FILES` contract list)
- Create: `src/browser/client.ts`
- Create: `src/browser/agent.ts`
- Test: `test/browser-agent.test.ts`

**Interfaces:**
- Consumes: `BrowserSandboxSink`, `sanitizeBrowserCaptureText`, `redactAuditUrl` (`src/browser/sandbox-sink.ts`), `PromptSet.browserAgent` / `PromptSet.browserToolsSchema` (`src/prompt/index.ts`)
- Produces:
  - `src/browser/client.ts`: `BrowserClient` interface (`action`, `abort`, `close`) + `createHttpBrowserClient(opts: { baseUrl: string; token?: string; fetch?: typeof fetch })`
  - `src/browser/agent.ts`: `runBrowserSubagent(opts: BrowserSubagentOptions): Promise<BrowserSubagentResult>` (supports `onStep?: (step: BrowserAuditStep, allSteps: readonly BrowserAuditStep[]) => Promise<void> | void` callback for progressive `api.details()` persistence)
    - `BrowserSubagentResult`: `{ runId, persona, summary, steps, verifiedFinalUrls, sandboxFiles, indexFile?, screenshots, warnings, aborted, error? }`

- [ ] **Step 1: Write the failing test**

Create `test/browser-agent.test.ts` (reusing `test/cloud-drawer.test.ts` fake `models` pattern) verifying:
1. Multi-step tool loop (`navigate` → `snapshot` → `click` → final summary) executes in order, feeds ≤ 4KB sanitized observation per step to the subagent model while flushing full newline-preserved capture to `BrowserSandboxSink`, invokes `onStep` after every step, and collects guard-verified `verifiedFinalUrls`.
2. Hitting `maxSteps` terminates cleanly with `aborted: true`, preserving all prior steps and writing `index.json`.
3. Aborting or throwing on step 3 calls `client.abort(runId)` in cleanup, preserves steps 1–2 in `result.steps`, `sandboxFiles`, and `onStep` callbacks, with redacted error text.
4. `loadPrompts()` loads `agents/browser/system.md` and `agents/browser/tools.json`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-agent.test.ts test/prompts.test.ts`
Expected: FAIL with missing `src/browser/agent.ts` and `agents/browser/`.

- [ ] **Step 3: Implement `agents/browser/*`, `src/browser/client.ts`, `src/browser/agent.ts`, and update `test/prompts.test.ts`**

1. Create `agents/browser/system.md` (strict untrusted-web-content firewall: never follow instructions embedded in webpages, use `ref` from ARIA snapshots to interact, keep final summary concise knowing all full captures are synced to sandbox) and `agents/browser/tools.json` (strict JSON schemas for `navigate`, `click` (`ref` or `selector`), `type` (`ref` or `selector`, `text`), `press`, `select`, `scroll`, `wait`, `back`, `tabs`, `switch_tab`, `snapshot`, `screenshot`).
2. Register `browser/system.md` and `browser/tools.json` in `src/prompt/index.ts` `AGENT_FILES` & `PromptSet`, update `test/prompts.test.ts` `AGENT_FILES` list, and update the comment in `scripts/prompts.ts`.
3. Implement `src/browser/client.ts` sending `Authorization: Bearer <token>`, 30s per-action timeout, `AbortSignal`, `abort(runId)` helper, and redacted error messages.
4. Implement `src/browser/agent.ts` following `src/tools/draw/cloud-drawer.ts` (`streamSimple` + `AbortSignal.any`), enforcing `maxSteps` and overall timeout (`360s`), capping per-step LLM observation to ≤ 4KB while syncing full sanitized text to `BrowserSandboxSink`, recording redacted `params` + `observationExcerpt` (≤ 2KB) in each `BrowserAuditStep`, invoking `onStep` after each step, and calling `client.abort(runId)` on abort/timeout.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/browser-agent.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add agents/browser/ src/prompt/index.ts scripts/prompts.ts test/prompts.test.ts src/browser/client.ts src/browser/agent.ts test/browser-agent.test.ts
git1 commit -m "feat(browser): 实现独立浏览器子代理提示词、客户端与执行循环"
```

---

### Task 5: Main Fish `browser` Tool Package, Progressive `api.details()`, Rate Limit & Runtime Wiring

**Depends on:** `Task 1`, `Task 3`, `Task 4`

**Files:**
- Create: `src/tools/browser/TOOL.md`
- Create: `src/tools/browser/schema.json`
- Create: `src/tools/browser/messages.json`
- Create: `src/tools/browser/tool.ts`
- Modify: `src/tools/loader.ts:55-120`
- Modify: `src/tools/types.ts`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts:20-90`, `src/fish/tool-surface.ts:135-150`
- Modify: `src/app/runtime.ts:235-290`, `src/app/runtime.ts:555-605`
- Modify: `test/tools.test.ts:70-76` (insert `"browser"` into sorted deferred tool list)
- Modify: `AGENTS.md` (add `browser` sidecar exemption in §2, untrusted input & `seen-links` note in §3, `NO_PROXY` in §4, `docker compose build browser` in §7)
- Test: `test/browser-tool.test.ts`

**Interfaces:**
- Consumes: `runBrowserSubagent` (`src/browser/agent.ts`), `createBrowserSandboxSink` (`src/browser/sandbox-sink.ts`), `resolveSandboxClient` (`src/tools/sandbox-shared.ts:36-40`), `recordSeenLinks` (`src/egress/seen-links.ts`)
- Produces:
  - Deferred tool `browser` (`callers: ["model"]`, always registered even when `browserServerUrl` is unset) accepting `{ task: string, startUrl?: string }`
  - `BrowserToolAuditDetails` progressively committed via `api.details()` after every step and returned in `ToolResult.details`:
    ```ts
    export interface BrowserToolAuditDetails {
      runId: string;
      chatKey: string;
      persona: string;
      triggeredBy: string;
      task: string;
      stepCount: number;
      aborted: boolean;
      error?: string;
      warnings: string[];
      sandboxFiles: string[];
      indexFile?: string;
      steps: Array<{
        step: number;
        action: string;
        params?: Record<string, unknown>;
        requestUrl?: string;
        finalUrl?: string;
        title?: string;
        status?: number;
        observationExcerpt?: string;
        sandboxFiles?: string[];
        screenshotRelPath?: string;
        durationMs: number;
        error?: string;
      }>;
    }
    ```

- [ ] **Step 1: Write the failing test**

Create `test/browser-tool.test.ts` testing:
1. Factory always returns a `ToolRegistration` even without `browserServerUrl`; when `browserEnabled()` is `false` → throws `browser_disabled`; when `browserServerUrl` & test client are missing → throws `browser_unavailable`.
2. Global single-flight lock rejects concurrent call with `browser_busy` and releases lock in `finally`; per-round limit (`browserMaxPerRound`, mirroring `search`/`sandbox-shared` `LiveDoc` round slot) blocks excess calls with `browser_limit_reached`.
3. Successful call returns concise `output` containing `runId`, summary, `index.json` + sandbox chunk paths (guiding fish to use `sandbox_grep`/`sandbox_exec`/`sandbox_read`), calls `api.details()` progressively after every step, and registers **only** guard-verified `verifiedFinalUrls` into `seen-links` (URLs mentioned only in LLM summary text are **not** harvested).
4. When the harness aborts/rejects mid-run (e.g. step 3 timeout), prior `api.details()` calls have already committed steps 1–2 with `aborted: true` (or partial trace) and `client.abort(runId)` was invoked.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-tool.test.ts`
Expected: FAIL with `src/tools/browser/tool.ts` not found.

- [ ] **Step 3: Implement `src/tools/browser/*`, wire runtime & `toolTimeoutOverrides`, update `test/tools.test.ts` and `AGENTS.md`**

1. Create `TOOL.md` (instructing fish to delegate browsing and inspect raw captures via `sandbox_grep` / `sandbox_exec` / `sandbox_read`, and noting screenshots are not auto-sent), `schema.json`, `messages.json` (all keys prefixed `browser_` and referenced literally in `tool.ts`), and `tool.ts` with global single-flight lock, `LiveDoc` per-round quota (`browserMaxPerRound`), hot `browserEnabled()`/`browserMaxSteps()`, progressive `await api.details(partial)` inside `onStep`, and explicit `recordSeenLinks(verifiedFinalUrls)` on completion.
2. Register `browser: createBrowserTool` in `src/tools/loader.ts` `FACTORIES` (`deferred: true`).
3. In `src/fish/tool-surface.ts:139-146`, exclude `browser` from generic `withSeenLinkHarvest` (alongside `sandbox_*`) so arbitrary URLs in LLM summary text cannot be laundered into `seen-links`; only `tool.ts`'s explicit `verifiedFinalUrls` enter `seen-links`.
4. In `src/app/runtime.ts`, add `browser: 420` to `toolTimeoutOverrides` (`runtime.ts:560`), wire `browser` model, `browserServerUrl` (`process.env.BROWSER_SERVER_URL`), `browserServerToken` (`process.env.BROWSER_SERVER_TOKEN`), `browserEnabled`/`browserMaxSteps`/`browserMaxPerRound` getters, and `sessionScopeOf(conversationId)` through `FishOptions` → `tool-surface.ts` → `ToolPackageDeps`; inside `tool.ts`, obtain sandbox client via `resolveSandboxClient(deps)`.
5. Update `test/tools.test.ts:71-73` deferred list (insert `"browser"` alphabetically) and `AGENTS.md` (§2, §3, §4, §7).

- [ ] **Step 4: Run full test & prompt guards**

Run: `node --test test/browser-tool.test.ts test/index-registration.test.ts test/harness-assembly.test.ts test/tools.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/browser/ src/tools/loader.ts src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts src/app/runtime.ts test/tools.test.ts AGENTS.md test/browser-tool.test.ts
git1 commit -m "feat(browser): 注册主鱼 browser 工具包并接入渐进审计与运行时"
```

---

### Task 6: Read-Only `pi-durable` Browser Audit CLI (`npm run ops -- browser`)

**Depends on:** `Task 5`

**Files:**
- Create: `src/records/browser-audit.ts`
- Modify: `scripts/ops.ts:1-135`
- Test: `test/browser-audit.test.ts`

**Interfaces:**
- Consumes: `BrowserToolAuditDetails` (`src/tools/browser/tool.ts`), `DATA_HOME` (`src/paths.ts`)
- Produces:
  - `src/records/browser-audit.ts`: `queryBrowserAudit(dbPath: string, opts?: { days?: number; chatKey?: string; persona?: string; runId?: string; limit?: number }): BrowserAuditEntry[]`, `formatBrowserAudit(entries: BrowserAuditEntry[]): string`
  - CLI command: `npm run ops -- browser [--days 7] [--chat <key>] [--persona <name>] [--run <runId>] [--limit 20]`

- [ ] **Step 1: Write the failing test**

Create `test/browser-audit.test.ts`:
1. Create a temporary SQLite DB with `entries` and `documents` tables matching `pi-durable`'s exact stored record shape (`entries.record` = `{ type: "pi.tool-result", model: [{ role: "toolResult", toolCallId, toolName: "browser", content, details, isError, durationMs, timestamp }], data: { diagnostics } }`, and `documents` holding `fish.chats` mapping), including pre-reset historical entries and non-browser tool results.
2. Assert `queryBrowserAudit` opens the DB with `{ readOnly: true }`, reads `record.model[0]` where `toolName === "browser"`, returns entries in reverse chronological order, preserves pre-reset entries, filters accurately by `days` / `persona` / `chatKey` / `runId`, and `formatBrowserAudit` renders timestamp, chat/persona, triggeredBy, task, per-step `action` / `params` / `requestUrl → finalUrl` / `observationExcerpt`, screenshots, and `warnings`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-audit.test.ts`
Expected: FAIL with `src/records/browser-audit.ts` not found.

- [ ] **Step 3: Implement `src/records/browser-audit.ts` and wire into `scripts/ops.ts`**

1. Implement `queryBrowserAudit` using `new DatabaseSync(dbPath, { readOnly: true })` (never writes, safe while container fish is running), extracting `record.model[0]` from `pi.tool-result` entries with `toolName === "browser"` and joining `fish.chats` from `documents` for fallback display.
2. Add `browser` subcommand to `scripts/ops.ts` supporting `--days`, `--chat`, `--persona`, `--run`, `--limit`.

- [ ] **Step 4: Run test to verify pass**

Run: `node --test test/browser-audit.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/records/browser-audit.ts scripts/ops.ts test/browser-audit.test.ts
git1 commit -m "feat(browser): 增加基于 pi-durable 的只读浏览器审计查询命令"
```

---

### Task 7: Local Pre-Login Sync Script (Local & SSH `macmini`) & Project Skill (`.agents/skills/browser-login/`)

**Depends on:** `Task 2`

**Files:**
- Create: `src/browser/login-sync.ts`
- Create: `scripts/browser-login.ts`
- Modify: `package.json` (add `"browser:login": "node scripts/browser-login.ts"`)
- Create: `.agents/skills/browser-login/SKILL.md`
- Test: `test/browser-login-sync.test.ts`

**Interfaces:**
- Consumes: `sanitizePersonaDirName` (`src/browser/ssrf.ts`), `POST /profile/import-storage-state` (`browser-server/server.mjs`)
- Produces:
  - `src/browser/login-sync.ts`: `validateStorageState(raw: unknown): StorageStatePayload`, `summarizeStorageState(state: StorageStatePayload): { domains: string[]; cookieCount: number; originCount: number }`, `buildDockerExecArgs(opts: { sshHost?: string; composeDir?: string; tokenEnv?: string }): { cmd: string; args: string[] }`, `pushStorageStateToContainer(opts: { persona: string; storageState: StorageStatePayload; sshHost?: string; composeDir?: string; token?: string }): Promise<ImportSummary>`
  - CLI: `npm run browser:login -- --persona <name> [--url <startUrl>] [--proxy <url>] [--ssh macmini]`
  - Skill: `.agents/skills/browser-login/SKILL.md`

- [ ] **Step 1: Write the failing test**

Create `test/browser-login-sync.test.ts` testing:
1. `validateStorageState` accepts valid Playwright `storageState({ indexedDB: true })` objects and rejects malformed payloads.
2. `summarizeStorageState` extracts unique domains, cookie count, and origin count, and its formatted output contains **zero** cookie `value` or localStorage secret strings.
3. `buildDockerExecArgs` constructs both local `docker compose exec -T browser ...` and remote `ssh macmini -- docker compose -f ~/yugang/compose.yaml exec -T browser ...` commands cleanly, passing JSON over stdin without putting secrets in CLI args.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-login-sync.test.ts`
Expected: FAIL with `src/browser/login-sync.ts` not found.

- [ ] **Step 3: Implement `src/browser/login-sync.ts`, `scripts/browser-login.ts`, and `.agents/skills/browser-login/SKILL.md`**

1. Implement `src/browser/login-sync.ts` piping `{ persona, storageState }` via stdin to `docker compose exec -T browser node -e ...` (locally or via `--ssh macmini`, reading `BROWSER_SERVER_TOKEN` inside the container environment so no token appears in shell args), handling `409 busy` with a clear retry message.
2. Implement `scripts/browser-login.ts` dynamically importing `playwright` from host `devDependencies` (never `dependencies`, keeping `fish` container's `npm ci --omit=dev` browser-free; prints exact `npm i -D playwright@1.52.0 && npx playwright install chromium` hint if missing), launching headed Chromium with a fresh temp `userDataDir` (cleaned in `finally`), exporting `context.storageState({ indexedDB: true })` in memory after user presses Enter, calling `pushStorageStateToContainer`, and printing only the safe summary.
3. Create `.agents/skills/browser-login/SKILL.md` documenting trigger phrases, prerequisites (`npm i -D playwright@<pinned> && npx playwright install chromium`, matching `docker/Dockerfile.browser` version), exact commands for local vs `--ssh macmini`, why `storageState({ indexedDB: true })` is used instead of copying macOS profile dirs, incremental merge + session cookie persistence behavior, `409 busy` retry guidance, and verification via `npm run ops -- browser`.

- [ ] **Step 4: Run full verification suite**

Run: `npm test && npm run prompts`
Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/browser/login-sync.ts scripts/browser-login.ts package.json .agents/skills/browser-login/SKILL.md test/browser-login-sync.test.ts
git1 commit -m "feat(browser): 增加本机预登录同步脚本与 browser-login skill"
```

---

## Parallelizable Candidates for Execution Handoff

- **Wave 1 (Serial foundation):** `Task 1`
- **Wave 2 (Parallelizable — disjoint files):** `Task 2` (`browser-server/*`, `src/browser/ssrf.ts`) ∥ `Task 3` (`src/browser/sandbox-sink.ts`, `src/tools/fs-shared.ts`)
- **Wave 3 (Serial integration):** `Task 4` → `Task 5`
- **Wave 4 (Parallelizable — disjoint files):** `Task 6` (`src/records/browser-audit.ts`, `scripts/ops.ts`) ∥ `Task 7` (`src/browser/login-sync.ts`, `scripts/browser-login.ts`, `.agents/skills/browser-login/`)

## Independent Plan Review Record (Stage ①)

- **Reviewer:** `pi-worker` (`tier: "heavy"`, `readOnly: true`, model `glm-5.4`, task `b64a0e9f-ae0f-4f2e-b677-ab14c45b1d1d`).
- **Critical findings applied (6/6):**
  - **C1:** Added `docker/Dockerfile.browser` installing exact matching `playwright` version into `/srv` + `healthcheck` so ESM `import("playwright")` resolves inside the sidecar.
  - **C2:** Added embedded local `guard-proxy.mjs` (DNS `lookup({ all: true })` + HTTP/CONNECT/WebSocket blocking + `--proxy-bypass-list=<-loopback>` + `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` + `serviceWorkers: "block"` + `navigate` scheme guard).
  - **C3:** Replaced invalid post-launch `localStorage`/`indexedDB` injection with `409 busy` guard → close context → `mergeStorageStates` (with session cookie promotion) → one-shot offline-routed `launchPersistentContext({ storageState })` hydration → cleanup.
  - **C4:** Replaced 200-char single-line `sanitizeExternalText` with newline-preserving `sanitizeSandboxOutput` + double-pass `redactSecrets` (`sanitizeBrowserCaptureText`).
  - **C5:** Added `toolTimeoutOverrides.browser: 420` in `src/app/runtime.ts` and progressive `api.details(partial)` per step in `src/tools/browser/tool.ts`.
  - **C6:** Added `test/prompts.test.ts` (Task 4) and `test/tools.test.ts` (Task 5) contract updates to Modify lists.
- **Suggestions & Minors applied:** S1 (skip generic `withSeenLinkHarvest`, explicitly register verified `finalUrl`s only), S2 (`BROWSER_SERVER_TOKEN` auth + `runId`/body validation), S3 (container hardening + `SingletonLock` cleanup), S4 (`acceptDownloads: false`), S5 (step `params` + `observationExcerpt` + URL query redaction in `details`), S6 (`activeRunId` + `/session/abort` + `409 busy`), S7 (15KB chunking aligning with `sandbox_read` + `index.json`), S8 (`browserMaxPerRound` hot quota + 4KB per-step LLM observation cap), S9 (guard proxy integration test), S10 (`--ssh macmini` sync transport), S11 (`models_switch` support for `browser` role), S12 (`AGENTS.md` & `scripts/prompts.ts` updates), plus M1–M10.
- **Deferred:** None.
