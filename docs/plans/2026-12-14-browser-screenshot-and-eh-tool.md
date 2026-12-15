# Browser Screenshot Egress, Wait Timeout Fix & E-Hentai Narrow Tool Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Enable per-group hot-configured sending of `browser/` sidecar screenshots via `say_media`, fix `browser-server` `wait(selector)` ignoring `params.ms`, and add a deterministic `eh_browse` narrow tool (`search` / `gallery` / `page`) that reuses `yugang-browser` login cookies without ever leaking cookies out of the browser sidecar.

**Architecture:**
1. Add `browserScreenshotSend` (`boolean | { default?: boolean; byGroup?: Record<string, boolean> }`) as a hot-reloaded field in `fish.config.json` (synced across all 4 required places per `AGENTS.md`), checked per-chat in `say_media` while preserving `sandbox_import`'s `fencedMediaDirs` anti-laundering fence, and update `browser` tool output hints so the model receives the exact `browser/<runId>/step-NN.png` path when allowed.
2. Fix `case "wait"` in `browser-server/server.mjs` to honor explicit `params.ms` (clamped `[100, 10000]`) while preserving the existing `10000` ms default when `selector` is passed without `ms`, and add static-page guidance to `agents/browser/system.md` & `agents/browser/tools.json`.
3. Add an allowlisted `POST /eh/fetch` endpoint on `browser-server` using `ensurePersonaContext(persona)` + `context.request.get` with `maxRedirects: 0` (manually validating every redirect hop against `validateBrowserUrl` + mode-specific EH host allowlist), returning JSON for `mode: "html"` (bounded 2 MiB) and raw binary bytes + metadata headers for `mode: "image"` (bounded 12 MiB, bypassing Base64 bloat and `MAX_RESPONSE_TEXT_BYTES = 4 MiB`), paired with a new deferred tool package `src/tools/eh_browse/` that skips generic `withSeenLinkHarvest` (explicitly recording only verified EH URLs), has `eh_browse: 90` in `toolTimeoutOverrides`, and writes fetched images to `<MEDIA_ROOT>/eh/` (added to `EXPIRABLE_MEDIA_DIRS` for TTL cleanup) for direct `say_media` delivery.

**Tech Stack:** TypeScript (Node >= 22.13 native type stripping), `node:test` + `node:assert/strict`, Playwright `BrowserContext.request` in `browser-server/server.mjs`, `AGENTS.md` 4-file tool package manifest contract.

**Spec:** User requirements confirmed in session `07d8138a-235f-4c66-9fb5-74231cf3cd7b` (A1: hot per-group `browserScreenshotSend` + `wait(selector)` timeout fix; A2: unified `eh_browse` narrow tool with `search`/`gallery`/`page` reusing `browser` login state; local verification only — do NOT deploy or push).

## Global Constraints

- All runtime/config paths MUST derive from `src/paths.ts` (`REPO_ROOT`, `MEDIA_ROOT`, `BROWSER_MEDIA_ROOT`, etc.); never assemble relative paths ad hoc.
- Every `fish.config.json` controlled field MUST be synced in all 4 places: `src/fish-config.ts`, `src/tools/config/TOOL.md`, `fish.config.example`, and the consumer chain (`src/tools/types.ts`, `src/fish/types.ts`, `src/app/boot.ts`, `src/fish/tool-surface.ts`).
- Unique active egress remains `say_words` / `say_media` / `say_meme` / `say_voice` (`callers: ["model"]`, 3-call round quota). Do NOT add a new `say_*` tool or bypass `validateOutbound`.
- `sandbox_import`'s `fencedMediaDirs` (`browser/`, `meme-inbox/`) MUST remain intact.
- Zero plaintext credential leakage: cookies MUST stay inside `browser-server` profiles and NEVER be returned in `/eh/fetch` responses, tool outputs, error messages, or logs.
- All untrusted external HTML/text parsed by `eh_browse` MUST pass through `sanitizeExternalText` before reaching the model.
- Model-visible copy lives only in `prompt/`, `agents/<name>/`, and `src/tools/<name>/TOOL.md` + `messages.json` (no duplicate message keys across tools or `prompt/messages.md`).
- Local verification only: run `npm test`, `npm run typecheck`, and `npm run prompts` until all green; do NOT push or deploy.

## Review Focus

1. **Path traversal on `say_media` with `browser/`**: inputs like `browser/../meme-inbox/x.png` or `inbound/../browser/run/step-01.png` MUST be normalized via `resolve(mediaRoot, ref)` so `inMemeInbox` is always checked first and an unenabled group cannot bypass `browserScreenshotSend` via `..`.
2. **Redirect host escape in `POST /eh/fetch`**: `context.request.get` MUST use `maxRedirects: 0` and manually follow `301/302/303/307/308` up to 5 hops, validating **every hop's** `Location` URL against both `validateBrowserUrl` and the mode-specific EH host allowlist before sending the next request — preventing intermediate non-EH hops from receiving cookies or escaping SSRF/host bounds.
3. **Sad Panda / 509 / non-image / oversized payloads in `eh_browse` `page`**: both `browser-server` (checking `content-length` before reading body and capping buffer at 2 MiB HTML / 12 MiB image) and `eh_browse` MUST reject 509 bandwidth-limit GIFs (by URL or known 509 body/size), 0-byte bodies, HTML error pages, and oversized payloads cleanly without writing corrupted files to `<MEDIA_ROOT>/eh/`.
4. **Sidecar busy contention (`HTTP 409`)**: `/eh/fetch` MUST coordinate with `inFlightRun` / `importInFlight` via a shared busy guard (`ehFetchInFlight`) so concurrent `/session/action` or `/profile/import-storage-state` calls never race on the Playwright persistent context, and MUST release its lock in `finally`.
5. **Group key normalization & seen-links isolation**: `browserScreenshotSend.byGroup` MUST support bare group IDs and platform-qualified keys and fail closed for private chats; `eh_browse` MUST be excluded from generic `withSeenLinkHarvest` in `src/fish/tool-surface.ts` so arbitrary URLs inside untrusted gallery titles/tags are NEVER laundered into the outbound link whitelist (only validated `e-hentai.org` / `exhentai.org` URLs are registered via `recordSeenLinks`).

---

### Task 1: `browserScreenshotSend` Hot Config (4-Place Sync) + `say_media` & `browser` Tool Egress

**Depends on:** `none` *(parallelizable with Task 2)*

**Files:**
- Modify: `src/fish-config.ts` (type, validator, `isBrowserScreenshotSendAllowed`, `FISH_CONFIG_FIELDS`, `DEFAULTS`)
- Modify: `src/tools/config/TOOL.md` (add `browserScreenshotSend` row to hot whitelist table)
- Modify: `fish.config.example` (add `browserScreenshotSend` example & comment under `_browser`)
- Modify: `src/tools/types.ts` (add `browserScreenshotSendAllowed?: (chatKey?: string) => boolean`)
- Modify: `src/fish/types.ts` (add `browserScreenshotSendAllowed?: (chatKey?: string) => boolean`)
- Modify: `src/app/boot.ts` (wire hot lambda reading `fishConfig().config.browserScreenshotSend`)
- Modify: `src/fish/tool-surface.ts` (forward `browserScreenshotSendAllowed`)
- Modify: `src/tools/say_media/tool.ts` (gate `inBrowserMedia` via `deps.browserScreenshotSendAllowed?.(chatKey) === true`)
- Modify: `src/tools/say_media/TOOL.md` & `src/tools/say_media/messages.json` (update `say_media_browser` copy & docs)
- Modify: `src/tools/browser/tool.ts` & `src/tools/browser/TOOL.md` (emit `browser/<runId>/step-NN.png` sendable hint when allowed for chat)
- Test: `test/browser-screenshot-send.test.ts` (create), `test/runtime-hardening.test.ts:283-293` (extend), `test/browser-tool.test.ts` (extend)

**Interfaces:**
- Produces in `src/fish-config.ts`:
  - `export interface BrowserScreenshotSendConfig { default: boolean; byGroup?: Record<string, boolean>; }`
  - `export const BROWSER_SCREENSHOT_SEND_DEFAULTS: BrowserScreenshotSendConfig = { default: false };`
  - `export function isBrowserScreenshotSendAllowed(cfg: BrowserScreenshotSendConfig | undefined, chatKey?: string): boolean`
- Produces in `src/tools/types.ts` & `src/fish/types.ts`:
  - `browserScreenshotSendAllowed?: (chatKey?: string) => boolean;`

- [ ] **Step 1: Write failing tests in `test/browser-screenshot-send.test.ts` and extend `test/runtime-hardening.test.ts` + `test/browser-tool.test.ts`**

Create `test/browser-screenshot-send.test.ts` asserting:
1. Default `fish.config.json` (field omitted) sets `browserScreenshotSend = { default: false }`, and `isBrowserScreenshotSendAllowed` returns `false` for groups, private chats, and `undefined`.
2. Shorthand boolean `browserScreenshotSend: true` normalizes to `{ default: true }` and allows any chat.
3. Object `{ default: false, byGroup: { "659976571": true, "wx:room1": true } }`:
   - `isBrowserScreenshotSendAllowed(cfg, "qq:group:659976571")` → `true`
   - `isBrowserScreenshotSendAllowed(cfg, "qq:group:174408629")` → `false`
   - `isBrowserScreenshotSendAllowed(cfg, "qq:private:2928390812")` → `false` (private chat never matches `byGroup`)
   - `isBrowserScreenshotSendAllowed(cfg, "wechat:group:room1")` with `"wechat:room1": true` → `true`
4. Invalid values (e.g. `"yes"`, `{ default: "bad" }`, `{ byGroup: { "659976571": "yes" } }`) are rejected by `FISH_CONFIG_FIELDS.browserScreenshotSend.check` with warnings and fall back to defaults.
5. In `test/runtime-hardening.test.ts`, keep existing tests verifying `say_media` rejects `browser/run/step-01.png` and `inbound/../browser/run/step-01.png` when `browserScreenshotSendAllowed` is omitted or returns `false`; add tests verifying:
   - When `browserScreenshotSendAllowed` returns `true` for the session's `chatKey`, `say_media({ media: "browser/run-1/step-01.png" })` succeeds and enqueues `media: "browser/run-1/step-01.png"`.
   - `say_media({ media: "browser/../meme-inbox/x.png" })` is STILL rejected by `inMemeInbox` even when `browserScreenshotSendAllowed` returns `true`.
   - When `browserScreenshotSendAllowed` returns `false` for another group's `chatKey`, `say_media` still rejects with `say_media_browser`.
6. In `test/browser-tool.test.ts`, assert `browser` tool output prints `browser/<runId>/step-01.png` with `say_media` send hint when `browserScreenshotSendAllowed(chatKey)` is `true`, and archive-only hint when `false`.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/browser-screenshot-send.test.ts test/runtime-hardening.test.ts test/browser-tool.test.ts`
Expected: FAIL (missing `isBrowserScreenshotSendAllowed` export and `say_media` still unconditionally rejects `browser/`).

- [ ] **Step 3: Implement `browserScreenshotSend` across all 4 required config sync points and `say_media` / `browser` tools**

1. `src/fish-config.ts`:
   - Add `BrowserScreenshotSendConfig`, `BROWSER_SCREENSHOT_SEND_DEFAULTS`, `isBrowserScreenshotSendAllowed(cfg, chatKey)` reusing the exact group-key normalization semantics of `engageGroupOverrideKey` (bare group ID and `platform:id`, never matching private chats).
   - Add `checkBrowserScreenshotSend(raw)`: accepts `boolean` (normalizes to `{ default: raw }`) OR plain object `{ default?: boolean, byGroup?: Record<string, boolean> }` (validates each key as non-empty group id / `platform:id` without whitespace and each value as boolean; warns on unknown keys; rejects if completely invalid).
   - Register `browserScreenshotSend: { reload: "hot", check: checkBrowserScreenshotSend }` in `FISH_CONFIG_FIELDS` and default `{ default: false }` in `DEFAULTS`.
2. `src/tools/config/TOOL.md` & `fish.config.example`: document `browserScreenshotSend` (`hot`, default `{ default: false }`, supports boolean or `{ default, byGroup }`).
3. `src/tools/types.ts`, `src/fish/types.ts`, `src/app/boot.ts`, `src/fish/tool-surface.ts`: wire `browserScreenshotSendAllowed?: (chatKey?: string) => boolean` with hot read from `fishConfig().config.browserScreenshotSend`.
4. `src/tools/say_media/tool.ts`: check `inMemeInbox` first (unchanged); then for `inBrowserMedia(limits.mediaRoot, media)`, resolve `const convKey = String(api.conversationId); const chatKey = deps.sessionScopeOf?.(convKey)?.chatKey ?? deps.chatKeyOf?.(convKey);` and allow only if `deps.browserScreenshotSendAllowed?.(chatKey) === true`; otherwise throw `say_media_browser`.
5. `src/tools/say_media/TOOL.md` & `src/tools/say_media/messages.json`: update copy to reflect that `browser/` screenshots require per-chat `browserScreenshotSend` permission.
6. `src/tools/browser/tool.ts` & `src/tools/browser/TOOL.md`: pass `allowScreenshotSend = deps.browserScreenshotSendAllowed?.(chatKey) === true` into `formatBrowserToolOutput`; when true, format screenshot paths with `browser/` prefix (`browser/${s}`) and tell the model it may pass them to `say_media`. Do NOT touch `src/tools/sandbox_import/tool.ts`.

- [ ] **Step 4: Run targeted tests + prompts check**

Run: `node --test test/browser-screenshot-send.test.ts test/runtime-hardening.test.ts test/browser-tool.test.ts test/sandbox-tool.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit Task 1**

```bash
git1 add src/fish-config.ts src/tools/config/TOOL.md fish.config.example src/tools/types.ts src/fish/types.ts src/app/boot.ts src/fish/tool-surface.ts src/tools/say_media/ src/tools/browser/ test/browser-screenshot-send.test.ts test/runtime-hardening.test.ts test/browser-tool.test.ts
git1 commit -m "feat(browser): 支持按群热控放开浏览器截屏直发出口"
```

---

### Task 2: Fix `browser-server` `wait(selector)` Timeout Honoring `params.ms`

**Depends on:** `none` *(parallelizable with Task 1)*

**Files:**
- Modify: `browser-server/server.mjs:1072-1081` (`case "wait"`)
- Modify: `agents/browser/tools.json:121-135` (`wait` schema description)
- Modify: `agents/browser/system.md` (add static-page anti-probing hint)
- Test: `test/browser-server-wait.test.ts` (create)

**Interfaces:**
- Behavior in `browser-server/server.mjs` `case "wait"`:
  - When `params.selector` is a non-empty string: `timeoutMs = typeof params.ms === "number" && Number.isFinite(params.ms) ? Math.max(100, Math.min(10_000, params.ms)) : 10_000` passed to `locator(selector).first().waitFor({ timeout: timeoutMs })` (preserves existing 10s default when `ms` is omitted; honors explicit `ms` when supplied).
  - When `params.selector` is omitted/blank: `sleepMs = clamp(params.ms ?? 1_000, 50, 10_000)` passed to `waitForTimeout(sleepMs)`.

- [ ] **Step 1: Write failing test in `test/browser-server-wait.test.ts`**

Using `createBrowserServer` with a stubbed `chromium` (matching existing `test/browser-server*.test.ts` pattern) recording the `{ timeout }` passed to `locator(sel).first().waitFor(opts)`:
1. `wait` with `{ selector: ".missing", ms: 350 }` calls `waitFor({ timeout: 350 })`.
2. `wait` with `{ selector: ".missing" }` (omitted `ms`) preserves `{ timeout: 10000 }`.
3. `wait` with `{ selector: ".missing", ms: 20 }` clamps to `{ timeout: 100 }`; `{ selector: ".missing", ms: 99999 }` clamps to `{ timeout: 10000 }`.
4. `wait` with `{ ms: 400 }` (no selector) calls `waitForTimeout(400)`; `{}` (no selector, no `ms`) calls `waitForTimeout(1000)`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-server-wait.test.ts`
Expected: FAIL (`waitFor` receives hardcoded `10000` instead of `350` / `100`).

- [ ] **Step 3: Implement `wait` timeout fix + update `agents/browser/` docs**

1. Update `case "wait"` in `browser-server/server.mjs:1072-1081` to compute `timeoutMs` from `params.ms` when finite (clamped `[100, 10_000]`), preserving `10_000` when `ms` is omitted, and pass `{ timeout: timeoutMs }` to `waitFor`.
2. Update `agents/browser/tools.json:121-135` descriptions for `wait` and `ms` to document that `ms` controls both sleep duration (default 1000ms) and `selector` wait timeout (default 10000ms, max 10000ms; recommend passing 2000–3000ms when probing optional selectors).
3. Add concise guidance in `agents/browser/system.md`: for static server-rendered pages, inspect the returned ARIA snapshot/text first and avoid using `wait(selector)` to guess unknown CSS selectors.

- [ ] **Step 4: Run tests + prompts check**

Run: `node --test test/browser-server-wait.test.ts test/browser-agent.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit Task 2**

```bash
git1 add browser-server/server.mjs agents/browser/tools.json agents/browser/system.md test/browser-server-wait.test.ts
git1 commit -m "fix(browser): 修复 wait 选择器等待忽略 ms 参数硬编码十秒超时"
```

---

### Task 3: `browser-server` Allowlisted `POST /eh/fetch` Endpoint + `BrowserClient.ehFetch`

**Depends on:** `Task 2` *(both modify `browser-server/server.mjs`)*

**Files:**
- Modify: `browser-server/server.mjs` (add `POST /eh/fetch` route, strict EH host allowlist, `ehFetchInFlight` mutex coordinated with `inFlightRun` / `importInFlight`)
- Modify: `src/browser/client.ts` (add `BrowserEhFetchRequest`, `BrowserEhFetchResult`, `ehFetch` on `BrowserClient`)
- Test: `test/browser-eh-fetch.test.ts` (create)

**Interfaces:**
- Produces in `browser-server/server.mjs`:
  - `POST /eh/fetch` (Bearer auth):
    - Request: `{ persona: string, url: string, mode: "html" | "image", timeoutMs?: number }`
    - Redirect handling: calls `context.request.get(hopUrl, { timeout, maxRedirects: 0 })` in a manual loop (max 5 redirects). On `301/302/303/307/308` with `Location`, resolves relative to `hopUrl` and validates EVERY hop against both `validateBrowserUrl` AND `isAllowedEhHost(hostname, mode)` before fetching it (fails closed with `400 eh_redirect_host_not_allowed` or `400 eh_too_many_redirects`).
    - Size pre-check: rejects immediately with `413 response_too_large` if upstream `content-length` header exceeds limit (`2 MiB` for `html`, `12 MiB` for `image`), and also verifies `buf.byteLength <= limit` after reading `response.body()`.
    - Response (`mode: "html"`): `200 application/json` `{ ok: true, status: number, finalUrl: string, contentType: string, bodyText: string }`.
    - Response (`mode: "image"`): `200 <image-content-type>` **raw binary body** (zero Base64 bloat, avoids `BrowserClient` 4 MiB JSON text cap!) with metadata headers `x-eh-status`, `x-eh-final-url`, `x-eh-content-type`, `x-eh-byte-length`. Requires upstream `content-type` starting with `image/` (otherwise `422 non_image_response`) and `byteLength > 0` (otherwise `422 empty_image_response`).
    - Errors (JSON): `400 eh_host_not_allowed` / `400 eh_redirect_host_not_allowed` / `400 invalid_url` / `409 busy` / `413 response_too_large` / `422 non_image_response`
    - Security: NEVER returns `cookies` or `set-cookie` headers; validates every hop against `validateBrowserUrl` AND mode-specific host allowlist:
      - `html`: `e-hentai.org`, `exhentai.org` (exact or subdomain)
      - `image`: `e-hentai.org`, `exhentai.org`, `ehgt.org`, `hath.network` (exact or subdomain)
- Produces in `src/browser/client.ts`:
  - `export interface BrowserEhFetchRequest { readonly persona: string; readonly url: string; readonly mode: "html" | "image"; readonly timeoutMs?: number; }`
  - `export interface BrowserEhFetchResult { readonly ok: boolean; readonly status?: number; readonly finalUrl?: string; readonly contentType?: string; readonly bodyText?: string; readonly bodyBytes?: Buffer; readonly byteLength?: number; readonly error?: string; }`
  - `BrowserClient.ehFetch?: (req: BrowserEhFetchRequest, signal?: AbortSignal) => Promise<BrowserEhFetchResult>` *(optional on interface so existing test stubs remain type-compatible; always implemented on `createHttpBrowserClient`, using bounded binary reader up to 12 MiB for `mode: "image"` and existing JSON reader for `mode: "html"` / error responses)*

- [ ] **Step 1: Write failing tests in `test/browser-eh-fetch.test.ts`**

Using `createBrowserServer` with stubbed `chromium` whose `context.request.get` returns mock Playwright `APIResponse` objects:
1. `mode: "html"` on `https://exhentai.org/` succeeds, triggers `ensurePersonaContext` (syncing `_shared`), returns `bodyText` & `finalUrl`, and response JSON contains zero cookie/header fields.
2. `mode: "html"` rejects `https://example.com/` and `https://127.0.0.1/` with `400` (`eh_host_not_allowed` / `ssrf_blocked`).
3. `mode: "image"` allows `https://abcd.hath.network:12345/h/xyz` and `https://s.ehgt.org/t/1.jpg`, returns raw binary bytes matching original buffer (including >4 MiB payload such as 5 MiB binary round-tripping cleanly through `createHttpBrowserClient.ehFetch`!), rejects `https://evil.com/x.jpg`, rejects `content-type: text/html` (`422`), rejects 0-byte image (`422`), rejects `content-length` > 12 MiB (`413`) before buffering, and rejects body > 12 MiB (`413`).
4. **Intermediate redirect hop escape**: `https://exhentai.org/a` → `302 Location: https://evil.com/bounce` → `https://exhentai.org/b` MUST fail immediately at hop 1 with `400 eh_redirect_host_not_allowed` WITHOUT ever calling `context.request.get("https://evil.com/bounce")`; legitimate `https://exhentai.org/` → `302 Location: https://e-hentai.org/bounce` → `200` succeeds.
5. Concurrency lock: while `/eh/fetch`, `/session/action`, or `/profile/import-storage-state` is in flight, a second request returns `409 busy`; after completion or thrown error, lock releases cleanly.
6. `createHttpBrowserClient(...).ehFetch(...)` round-trips both `html` and `image` against the live test server with Bearer auth and redacts token in errors.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-eh-fetch.test.ts`
Expected: FAIL (`404 not_found` on `/eh/fetch` and `ehFetch` not defined on `BrowserClient`).

- [ ] **Step 3: Implement `POST /eh/fetch` in `browser-server/server.mjs` and `ehFetch` in `src/browser/client.ts`**

1. In `browser-server/server.mjs`:
   - Define `EH_HTML_ALLOWED_DOMAINS = ["e-hentai.org", "exhentai.org"]` and `EH_IMAGE_ALLOWED_DOMAINS = ["e-hentai.org", "exhentai.org", "ehgt.org", "hath.network"]`, with helper `isAllowedEhHost(hostname, mode)` using `domainMatches`.
   - Track `let ehFetchInFlight = false;` and include `ehFetchInFlight` in all busy checks (`/session/action`, `/session/close`, `/profile/import-storage-state`, `/profile/shared/revoke`, and `/eh/fetch`).
   - Implement `POST /eh/fetch`: validate `persona`, `mode` (`"html" | "image"`), `url` (`validateBrowserUrl` + `isAllowedEhHost`), `timeoutMs` (clamp `[2_000, 30_000]`, default `15_000`); acquire `ehFetchInFlight = true` + `clearIdleTimer()` inside `try / finally { ehFetchInFlight = false; armIdleTimer(); }`; call `ensurePersonaContext(safePersona, "eh-fetch-session")`; execute manual redirect loop (`maxRedirects: 0`, up to 5 hops) validating every `Location` hop against `validateBrowserUrl` + `isAllowedEhHost`; pre-check `content-length` header against byte cap (`2 MiB` HTML / `12 MiB` image) before `await response.body()`; verify `buf.byteLength <= limit`; for `mode === "image"`, verify `content-type` starts with `image/` and `buf.byteLength > 0`, and write raw binary `res.writeHead(200, { "content-type": contentType, "content-length": String(buf.byteLength), "x-eh-status": String(status), "x-eh-final-url": finalUrl, "x-eh-content-type": contentType, "x-eh-byte-length": String(buf.byteLength) })` + `res.end(buf)`; for `mode === "html"`, return JSON `{ ok: true, status, finalUrl, contentType, bodyText }` with zero cookie/header values.
2. In `src/browser/client.ts`:
   - Export `BrowserEhFetchRequest` and `BrowserEhFetchResult`, add optional `ehFetch?` to `BrowserClient`, and implement `ehFetch` in `createHttpBrowserClient` (default timeout 35s; for `mode: "image"` when `res.ok && contentType.startsWith("image/")`, read bounded binary stream up to `12 * 1024 * 1024` bytes into `bodyBytes` and parse `x-eh-*` metadata headers; for JSON responses/errors, use existing bounded text parser and redact token).

- [ ] **Step 4: Run targeted tests**

Run: `node --test test/browser-eh-fetch.test.ts test/browser-tool.test.ts test/browser-shared-credentials.test.ts`
Expected: PASS

- [ ] **Step 5: Commit Task 3**

```bash
git1 add browser-server/server.mjs src/browser/client.ts test/browser-eh-fetch.test.ts
git1 commit -m "feat(browser): 新增受控白名单 /eh/fetch 侧车抓取接口"
```

---

### Task 4: Deterministic `eh_browse` Narrow Tool Package (`search` / `gallery` / `page`)

**Depends on:** `Task 3`

**Files:**
- Create: `src/tools/eh_browse/parser.ts` (pure HTML parsers + URL validators + magic-byte image validator)
- Create: `src/tools/eh_browse/TOOL.md` (frontmatter + usage guide)
- Create: `src/tools/eh_browse/schema.json` (strict JSON schema)
- Create: `src/tools/eh_browse/messages.json` (`eh_browse_*` error/status keys, unique across repo)
- Create: `src/tools/eh_browse/tool.ts` (`createEhBrowseTool` implementation writing images to `<MEDIA_ROOT>/eh/` + explicit `recordSeenLinks` for verified EH URLs only)
- Modify: `src/tools/loader.ts` (register `eh_browse: createEhBrowseTool` in `FACTORIES`)
- Modify: `src/fish/tool-surface.ts:164` (exclude `eh_browse` from generic `withSeenLinkHarvest` to prevent link laundering from untrusted gallery titles/tags)
- Modify: `src/app/boot.ts:170-179` (add `eh_browse: 90` to `toolTimeoutOverrides` so 3-step `page` downloads are not cut off at 30s)
- Modify: `src/app/runtime-helpers.ts` (add `"eh"` to `EXPIRABLE_MEDIA_DIRS` so `<MEDIA_ROOT>/eh/` files participate in TTL cleanup)
- Modify: `test/tools.test.ts:73` (include `"eh_browse"` in sorted deferred tools assertion)
- Test: `test/eh-browse.test.ts` (create)

**Interfaces:**
- Consumes: `BrowserClient.ehFetch` from `src/browser/client.ts`, `sanitizeExternalText` from `src/external/sanitize.ts`, `MEDIA_ROOT` from `src/paths.ts`, `deps.browserEnabled`, `deps.browserClient` / `deps.browserServerUrl` / `deps.browserServerToken`, `deps.sessionScopeOf`, `deps.mediaRoot`.
- Produces in `src/tools/eh_browse/parser.ts`:
  - `export function buildEhSearchUrl(site: "exhentai" | "e-hentai", query?: string): string`
  - `export function parseEhGalleryUrl(rawUrl: string): { site: "exhentai" | "e-hentai"; gid: string; token: string; canonicalUrl: string } | null`
  - `export function parseEhReaderUrl(rawUrl: string): { site: "exhentai" | "e-hentai"; ptoken: string; gid: string; page: number; canonicalUrl: string } | null`
  - `export function parseEhSearchHtml(html: string, limit?: number): EhSearchResult`
  - `export function parseEhGalleryHtml(html: string, galleryUrl: string): EhGalleryResult`
  - `export function parseEhReaderHtml(html: string): EhReaderResult`
  - `export function detectImageExtFromBytes(buf: Buffer): "jpg" | "png" | "webp" | "gif" | null`
- Produces tool `eh_browse` (deferred) registered in `src/tools/loader.ts`.

- [ ] **Step 1: Write failing tests in `test/eh-browse.test.ts`**

Cover:
1. Parser tests on realistic E-Hentai / ExHentai HTML fixtures:
   - `parseEhSearchHtml`: extracts total results count (`Found 2,475,519 results.`), gallery title, `/g/<gid>/<token>/` URL, category, page count, tags, uploader from Compact/Extended markup; detects empty/Sad Panda/IP ban responses cleanly.
   - `parseEhGalleryHtml`: extracts `title`, `titleJpn`, `category`, `pages`, `rating`, grouped `tags`, `coverUrl`, and reader page links (`/s/<ptoken>/<gid>-<page>`).
   - `parseEhReaderHtml`: extracts `<img id="img" src="https://...hath.network.../img.jpg">`, current page / total pages, `nextUrl`, and detects 509 bandwidth limit image (`509.gif`).
   - `detectImageExtFromBytes`: verifies JPEG (`FF D8 FF`), PNG (`89 50 4E 47`), WebP (`RIFF....WEBP`), GIF (`GIF8`), and returns `null` for HTML/garbage bytes.
2. Tool integration tests with stub `BrowserClient.ehFetch` and temp `mediaRoot`:
   - `action: "search"` returns sanitized gallery list (prompt-injection text in gallery titles neutralized by `sanitizeExternalText`).
   - `action: "gallery"` with `downloadCover: true` writes cover to `<mediaRoot>/eh/<ts>-<rand>.jpg` and returns `eh/...` path suitable for `say_media`.
   - `action: "page"` given a gallery URL `/g/4404649/5a3d4b93de/` + `page: 1`: fetches gallery HTML → reader HTML → image bytes, writes `<mediaRoot>/eh/<ts>-<rand>.jpg` (assert file exists and bytes match), and returns `eh/...` path.
   - `action: "page"` given a direct reader URL `/s/abc123def0/4404649-3`: skips gallery fetch and downloads page 3 directly.
   - `action: "page"` rejects 509 error GIF (`509.gif`), Sad Panda GIF placeholder, 0-byte body, or non-image bytes without writing any file into `<mediaRoot>/eh/`.
   - Seen-links safety: a gallery title containing `https://evil.example/phish` is NOT registered in `seen-links`, while the verified `https://exhentai.org/g/...` gallery URL IS explicitly registered via `recordSeenLinks`.
   - Rejects when `browserEnabled()` returns `false` (`eh_browse_disabled`).
   - Rejects non-EH URLs (`https://example.com/g/1/abc/`).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/eh-browse.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `src/tools/eh_browse/{parser.ts, TOOL.md, schema.json, messages.json, tool.ts}` and register in `src/tools/loader.ts`**

1. `parser.ts`: pure deterministic HTML parsers, URL parsers/builders, HTML entity decoder, and magic-byte detector (rejects `509.gif` URLs and non-image payloads).
2. `TOOL.md`: concise frontmatter + usage guide explaining when to prefer `eh_browse` over generic `browser` for `e-hentai.org` / `exhentai.org`, and telling the model to pass returned `eh/<filename>` directly to `say_media`.
3. `schema.json`: strict JSON schema (`additionalProperties: false`, `required: ["action"]`) with `action` (`"search" | "gallery" | "page"`), `site` (`"exhentai" | "e-hentai"`), `query`, `url`, `page` (`1..2000`), `limit` (`1..20`), `downloadCover`.
4. `messages.json`: unique `eh_browse_*` keys (zero collisions with `prompt/messages.md` or other tools).
5. `tool.ts`:
   - Uses `deps.mediaRoot ?? MEDIA_ROOT`, writes downloaded images to `join(mediaRoot, "eh", filename)` with `mkdirSync(..., { recursive: true })` and `writeFileSync(..., { flag: "wx" })` (filename format `${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`).
   - Sanitizes all external text fields via `sanitizeExternalText`.
   - Resolves `persona` via `deps.sessionScopeOf?.(String(api.conversationId))?.persona ?? DEFAULT_PERSONA`.
   - For `page > 40` on a gallery URL, computes `?p=${Math.floor((page - 1) / perPage)}` based on observed links per gallery page and fetches the target gallery slice.
   - Enforces `browserEnabled?.() !== false` gate.
6. `src/tools/loader.ts`: import `createEhBrowseTool` and add `eh_browse: createEhBrowseTool` to `FACTORIES` (remains deferred by default).
7. `src/fish/tool-surface.ts:164`: add `|| tool.name === "eh_browse"` to the `withSeenLinkHarvest` bypass guard (so untrusted gallery titles/tags cannot launder arbitrary links; `eh_browse/tool.ts` explicitly calls `recordSeenLinks(round, verifiedEhUrls)` only on validated `e-hentai.org` / `exhentai.org` URLs).
8. `src/app/boot.ts:170-179`: add `eh_browse: 90` to `toolTimeoutOverrides`.
9. `src/app/runtime-helpers.ts`: add `"eh"` to `EXPIRABLE_MEDIA_DIRS` so downloaded images expire cleanly alongside `inbound/` / `gen/` / `sandbox/`.
10. `test/tools.test.ts:73`: update sorted deferred tool list assertion to include `"eh_browse"`.

- [ ] **Step 4: Run full local verification suite**

Run: `npm test && npm run typecheck && npm run prompts`
Expected: All unit tests PASS, TypeScript typecheck PASS (0 errors), `npm run prompts` PASS (0 orphans / key collisions).

- [ ] **Step 5: Commit Task 4**

```bash
git1 add src/tools/eh_browse/ src/tools/loader.ts src/fish/tool-surface.ts src/app/boot.ts src/app/runtime-helpers.ts test/tools.test.ts test/eh-browse.test.ts
git1 commit -m "feat(tools): 新增 E-Hentai 确定性窄工具 eh_browse"
```

---

## Independent Plan Review Record

- **Reviewer:** `pi-worker heavy` (`Kimi-K3.1-Pro`, read-only, task `a78b0842-4418-49b5-8d0c-13454ceb27c5`)
- **Critical findings resolved in this revision:**
  1. `mode: "image"` switched from Base64 JSON (which exceeded `BrowserClient` `MAX_RESPONSE_TEXT_BYTES = 4 MiB`) to raw binary response + `x-eh-*` metadata headers with `content-length` pre-check + 12 MiB cap.
  2. Added `eh_browse: 90` to `toolTimeoutOverrides` (`src/app/boot.ts:170-179`) so multi-hop `page` fetches are not cut off at the 30s default.
  3. Switched `/eh/fetch` redirects to `maxRedirects: 0` with per-hop `Location` validation against both `validateBrowserUrl` and `isAllowedEhHost`.
  4. Excluded `eh_browse` from generic `withSeenLinkHarvest` (`src/fish/tool-surface.ts:164`) and pinned explicit `recordSeenLinks` to verified EH URLs only.
  5. Preserved `10_000` ms default for `wait(selector)` when `ms` is omitted (only overriding when `params.ms` is explicitly supplied).
  6. Made `BrowserClient.ehFetch` optional on the interface (preserving existing mock compatibility), added `"eh_browse"` update to `test/tools.test.ts:73`, and added `"eh"` to `EXPIRABLE_MEDIA_DIRS` in `src/app/runtime-helpers.ts`.
- **Deferred (not needed in unit tests):** live network tests against real `hath.network` TLS/high-port endpoints (network-free `npm test` constraint in `AGENTS.md`).
