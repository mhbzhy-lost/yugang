# Sandbox External File Import & Export (`sandbox_import` / `sandbox_export`) Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Add `sandbox_import` (copy external readable files such as inbound images into the current session's isolated sandbox workspace) and `sandbox_export` (copy processed/generated files from the sandbox workspace out to `<mediaRoot>/sandbox/` for `say_media` / `look`), backed by native binary HTTP streaming (`application/octet-stream`) and raised sandbox quotas.

**Architecture:** Extend `src/sandbox/` with two native binary HTTP endpoints — `POST /fs/write-binary` (request body `application/octet-stream`) and `POST /fs/read-binary` (JSON request, response body `application/octet-stream`) — guarded by an `inFlightBinary` concurrency gate and `maxImportBytes` (default 16 MiB, bounded by `maxWorkspaceBytes` raised to 32 MiB), leaving existing UTF-8 text endpoints (`/exec`, `/fs/write`, `/fs/edit`, `/fs/read`, `/fs/grep`) at their tight `maxScriptBytes` / `maxBodyBytes` limits. Add two four-piece tool packages (`src/tools/sandbox_import/` and `src/tools/sandbox_export/`), sharing the `fs` round slot and registered in `src/tools/loader.ts` with 60s host timeout overrides in `src/app/boot.ts`.

**Tech Stack:** TypeScript (Node 26 native strip-types), Node `node:http` / `node:fs` / `node:test`, Docker Compose `sandbox` sidecar.

**Spec:** Confirmed user requirements from this session:
- `sandbox_import`: import arbitrary external readable files (primary case: inbound images like `inbound/xxx.jpg`, plus future general files) into the current session sandbox.
- Security baseline for `sandbox_import`: retain hard block on sensitive credentials and host/cross-group isolation boundaries — `.env*`, `config/auth.json*`, `*.bak` / `*.bak-*`, `.git`, `node_modules`, `.trash`, `.pi`, `var/cliproxyapi`, `var/browser-profiles`, `var/wechat`, pseudo-filesystems (`/proc`, `/sys`, `/dev`, `/run/secrets`), and non-media `DATA_HOME` files (`fish.db*`, `chatlog/`, `workspace/`, `memory-vectors.json`, `usage/`, etc. — only `media/` under `DATA_HOME` is readable) — with case-insensitive matching, symlink/realpath checks, and fd-based `O_NOFOLLOW` bounded reads.
- `sandbox_export`: export a file from the current session sandbox to `<mediaRoot>/sandbox/<ts>-<rand6>-<safeName>` and return the relative path `sandbox/<filename>` so `say_media` and `look` can consume it directly.
- Transport: native binary HTTP (`application/octet-stream`), zero base64 inflation, never enters LLM context.
- Permissions: callable in both group chats and private chats (consistent with existing `sandbox_*` tools; not master-only).
- Quotas: single-file import/export limit 16 MiB (`maxImportBytes: 16777216`), default session workspace quota 32 MiB (`maxWorkspaceBytes: 33554432`), sandbox `/tmp` tmpfs `256m` (holds up to 8 full-quota sessions; `ENOSPC`/`EDQUOT` mapped to `quota_exceeded`).

## Global Constraints

- `src/sandbox/{types,policy,workspace,fs-ops,runner,server}.ts` MUST have zero third-party dependencies and zero cross-directory imports (only `node:*` and `./*`, guarded by `test/sandbox-compose.test.ts`).
- `maxImportBytes` in `config/sandbox/config.json` MUST be optional in `parseSandboxPolicy` (defaulting to `Math.min(maxWorkspaceBytes, 16_777_216)`), and `fs-ops.ts` MUST fallback to `limits.maxImportBytes ?? Math.min(limits.maxWorkspaceBytes, 16_777_216)` so existing production `config/sandbox/config.json` files and test fixtures do not break.
- Both `sandbox_import` and `sandbox_export` MUST follow the four-piece tool package contract (`TOOL.md`, `schema.json`, `messages.json`, `tool.ts`), register in `src/tools/loader.ts` `FACTORIES`, be `deferred: true`, and skip `withSeenLinkHarvest` (automatically satisfied by `tool.name.startsWith("sandbox_")` in `src/fish/tool-surface.ts:152`).
- Every key in `messages.json` MUST be referenced verbatim as `messages["<key>"]` in its `tool.ts` (guarded by `test/prompts.test.ts:343-347`).
- Every commit MUST follow `type(scope): 中文祈使句`, no AI co-author trailers.
- Verification commands: `npm test` and `npm run prompts` MUST both pass with exit code 0.
- Deployment note (`AGENTS.md` §7): after merging, updating `src/sandbox/*` requires `docker compose restart sandbox`, and updating `compose.yaml` tmpfs or `config/sandbox/config.json` limits requires `docker compose up -d --force-recreate sandbox`.

## Review Focus

1. **Pseudo-FS & credential bypasses (`/proc/self/environ`, `.env.bak*`, `config/auth.json.bak-*`, case variants, symlinks)**: Importing `/proc/self/environ`, `.ENV`, `CONFIG/AUTH.JSON`, `config/auth.json.bak-20261114`, or a symlink (leaf or intermediate directory) pointing to `.env` / `config/auth.json` / `DATA_HOME/cliproxyapi` MUST be blocked before any file read. (Pinned in Task 2)
2. **Cross-group isolation under `DATA_HOME`**: Importing `fish.db`, `chatlog/...`, or `workspace/...` (via relative or absolute path under `DATA_HOME`) MUST be blocked so group chats cannot leak other groups' conversations or private memories, while `DATA_HOME/media/...` (`MEDIA_ROOT`) remains allowed. (Pinned in Task 2)
3. **TOCTOU, unbounded reads & non-regular files**: `sandbox_import` MUST open the resolved path with `O_RDONLY | O_NOFOLLOW`, verify `fstatSync(fd).isFile()`, and read with a bounded `readSync` loop capped at `MAX_SANDBOX_IMPORT_BYTES + 1` (wrapping `EACCES`/OS errors into `messages[...]` without leaking host paths). (Pinned in Task 2)
4. **Backward compatibility, concurrency cap & `ENOSPC` mapping**: Omitting `maxImportBytes` in policy JSON defaults to `Math.min(maxWorkspaceBytes, 16_777_216)`; concurrent binary transfers above `maxConcurrent` return `429 sandbox_busy`; `ENOSPC`/`EDQUOT` on tmpfs maps to `400 quota_exceeded` instead of `500`. (Pinned in Task 1)
5. **Text write & exec limits remain tight + safe export filenames**: `/exec`, `/fs/write`, `/fs/edit`, `/fs/read`, `/fs/grep` keep `maxScriptBytes` / `maxBodyBytes`; `sandbox_export` rejects path traversal or hidden filenames in `name`, writes atomically under `<mediaRoot>/sandbox/`, and returns `sandbox/<filename>` directly usable by `say_media` / `look`. (Pinned in Task 1 & Task 3)

---

### Task 1: Sandbox Sidecar Native Binary Transfer & Raised Quotas

**Depends on:** `none`

**Files:**
- Modify: `src/sandbox/types.ts:8-20`, `src/sandbox/types.ts:71-81`
- Modify: `src/sandbox/policy.ts:80-97`
- Modify: `src/sandbox/fs-ops.ts:105-138`, `src/sandbox/fs-ops.ts:203-220`, `src/sandbox/fs-ops.ts:258`
- Modify: `src/sandbox/server.ts:141-196`, `src/sandbox/server.ts:248-260`, `src/sandbox/server.ts:327-347`
- Modify: `src/sandbox/client.ts:8-53`, `src/sandbox/client.ts:229-264`
- Modify: `config/sandbox/config.example.json:18-30`
- Modify: `compose.yaml:115-150`
- Modify: `docker/Dockerfile.sandbox:17-21`
- Test: `test/sandbox-policy.test.ts:17-28`
- Test: `test/sandbox-fs.test.ts:16-28`
- Test: `test/sandbox-client.test.ts`
- Test: `test/sandbox-runner.test.ts`
- Test: `test/sandbox-compose.test.ts:36`

**Interfaces:**
- Consumes: existing `WorkspaceManager.assertWriteQuota`, `resolveWorkspacePath`, `SandboxFsError`.
- Produces:
  - `SandboxLimits.maxImportBytes: number`
  - `SandboxWriteBinaryRequest { sessionId: string; path: string; data: Buffer }`
  - `SandboxReadBinaryRequest { sessionId: string; path: string }`
  - `SandboxReadBinaryResult { path: string; data: Buffer; bytes: number }`
  - `sandboxWriteBinaryFile(ws, req: { path: string; data: Buffer }, limits, manager): SandboxWriteResult`
  - `sandboxReadBinaryFile(wsDir, req: { path: string }, limits): SandboxReadBinaryResult`
  - Sidecar endpoints:
    - `POST /fs/write-binary?sessionId=<id>&path=<encoded>` (`Content-Type: application/octet-stream`, raw body ≤ `maxImportBytes`, returns `200` JSON `SandboxWriteResult`)
    - `POST /fs/read-binary` (JSON `{ sessionId, path }`, returns `200` `application/octet-stream` raw body + headers `x-sandbox-path`, `x-sandbox-bytes`)
  - `SandboxClient.writeBinary(req: SandboxWriteBinaryRequest, signal?: AbortSignal): Promise<SandboxWriteResult>`
  - `SandboxClient.readBinary(req: SandboxReadBinaryRequest, signal?: AbortSignal): Promise<SandboxReadBinaryResult>`

- [ ] **Step 1: Write failing tests for policy `maxImportBytes`, binary fs-ops, HTTP round-trip, and compose tmpfs**

1. `test/sandbox-policy.test.ts`:
   - Update existing `config.example.json` assertion: `maxWorkspaceBytes === 33_554_432`, add `maxImportBytes === 16_777_216`.
   - Add test: policy omitting `maxImportBytes` defaults to `Math.min(maxWorkspaceBytes, 16_777_216)`; explicit `maxImportBytes` in `1024..maxWorkspaceBytes` succeeds; `maxImportBytes > maxWorkspaceBytes` throws.
2. `test/sandbox-fs.test.ts`:
   - Add `maxImportBytes: 262_144` (or `limits.maxWorkspaceBytes`) to `TEST_LIMITS`.
   - Add tests for `sandboxWriteBinaryFile` and `sandboxReadBinaryFile`:
     - writes and reads back exact binary PNG bytes (including `0x00` NUL bytes) larger than `maxScriptBytes` (e.g. 64 KiB) up to `maxImportBytes`;
     - rejects write exceeding `maxImportBytes` or `maxWorkspaceBytes` with `quota_exceeded`;
     - rejects reading missing file (`not_found`), directory (`is_directory`), symlink (`symlink_blocked`), or file exceeding `maxImportBytes` (`quota_exceeded`);
     - `sandboxWriteFile` (UTF-8 text) still enforces `maxScriptBytes`.
3. `test/sandbox-client.test.ts`:
   - Add fake-fetch tests for `client.writeBinary` (sends `POST /fs/write-binary?sessionId=...&path=...` with `application/octet-stream` and raw `Buffer` body, parses `{ path, bytes }`) and `client.readBinary` (sends `POST /fs/read-binary` JSON, returns `{ path, data, bytes }` from binary response and `x-sandbox-path` header, maps 413/429/400 to `SandboxClientError`).
4. `test/sandbox-runner.test.ts`:
   - Add real-server HTTP round-trip tests: `client.writeBinary` with a 64 KiB binary buffer (larger than 32 KiB `maxScriptBytes`) succeeds, `client.readBinary` returns byte-identical `Buffer`, oversized binary body returns 413 (`payload_too_large`), and `/exec` still rejects oversized body with 413.
5. `test/sandbox-compose.test.ts:36`:
   - Update assertion to `/\/tmp:rw,noexec,nosuid,nodev,size=256m/`.
   - Add assertions verifying `docker/Dockerfile.sandbox` installs and self-checks `pillow` (`PIL`) and `matplotlib`.

- [ ] **Step 2: Run targeted sandbox tests to verify they fail**

Run: `node --test test/sandbox-policy.test.ts test/sandbox-fs.test.ts test/sandbox-client.test.ts test/sandbox-runner.test.ts test/sandbox-compose.test.ts`
Expected: FAIL (new binary methods/endpoints and updated quotas not yet implemented).

- [ ] **Step 3: Implement binary transfer, quotas, concurrency cap, and `ENOSPC` mapping**

1. `src/sandbox/types.ts`:
   - Add `readonly maxImportBytes: number;` to `SandboxLimits`.
   - Add `SandboxWriteBinaryRequest`, `SandboxReadBinaryRequest`, `SandboxReadBinaryResult`.
2. `src/sandbox/policy.ts`:
   - Parse `maxWorkspaceBytes` first, then `maxImportBytes = lim["maxImportBytes"] === undefined ? Math.min(maxWorkspaceBytes, 16_777_216) : readIntInRange(lim, "maxImportBytes", 1024, maxWorkspaceBytes)`.
3. `src/sandbox/fs-ops.ts`:
   - Change `atomicWriteFile(ws: SessionWorkspace, absPath: string, data: Buffer, manager: WorkspaceManager): number` to write `data` directly (update `sandboxWriteFile` and `sandboxEditFile` to pass `Buffer.from(..., "utf8")`). Catch `ENOSPC` / `EDQUOT` and throw `new SandboxFsError("quota_exceeded", "沙盒临时存储空间不足")`.
   - Export `resolveMaxImportBytes(limits: SandboxLimits): number` returning `limits.maxImportBytes ?? Math.min(limits.maxWorkspaceBytes, 16_777_216)`.
   - Export `sandboxWriteBinaryFile(ws, req: { path: string; data: Buffer }, limits, manager): SandboxWriteResult`: validate `Buffer.isBuffer(req.data)`, check `req.data.byteLength <= resolveMaxImportBytes(limits)`, `resolveWorkspacePath(..., { allowMissing: true, allowDir: false })`, `manager.assertWriteQuota(ws.dir, absPath, req.data.byteLength)`, `atomicWriteFile`.
   - Export `sandboxReadBinaryFile(wsDir, req: { path: string }, limits): SandboxReadBinaryResult`: `resolveWorkspacePath(..., { allowMissing: false, allowDir: false })`, check `lstatSync(absPath).size <= maxImport`, read raw `Buffer` via `readFileSync(absPath)` (re-checking `buf.byteLength <= maxImport`), return `{ path: relPath, data: buf, bytes: buf.byteLength }`.
4. `src/sandbox/server.ts`:
   - Add `readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer>` with early `content-length` check (`> maxBytes` → `BodyTooLargeError`) and chunk accumulation cap.
   - Add `let inFlightBinary = 0;` concurrency gate (capped at `policy.limits.maxConcurrent`; return `429 { error: "sandbox_busy" }` when full).
   - Add `/fs/write-binary` and `/fs/read-binary` to the `req.method !== "POST"` 405 check.
   - Implement `POST /fs/write-binary`: read `sessionId` and `path` from `url.searchParams`, validate `sessionId` and non-empty `path`, enforce `inFlightBinary` slot in `try/finally`, call `readBinaryBody(req, policy.limits.maxImportBytes)` and `sandboxWriteBinaryFile`, return `200` JSON `SandboxWriteResult`.
   - Implement `POST /fs/read-binary`: read JSON body via small `maxBodyBytes`, validate `sessionId` and `path`, enforce `inFlightBinary` slot in `try/finally`, call `sandboxReadBinaryFile`, send `200` with `content-type: application/octet-stream`, `content-length: result.bytes`, `x-sandbox-path: encodeURIComponent(result.path)`, `x-sandbox-bytes: String(result.bytes)` and raw `Buffer` body.
5. `src/sandbox/client.ts`:
   - Add `writeBinary` and `readBinary` to `SandboxClient` and `createSandboxClient` (HTTP timeout 45_000 ms, below the 60 s host tool timeout).
   - `writeBinary`: `POST /fs/write-binary?sessionId=...&path=...` with `content-type: application/octet-stream`, body `new Uint8Array(req.data)`, parses JSON `{ path, bytes }` (reusing error status mapping: 429 → `busy`, 400/413 → `bad_request`, 5xx → `http_error`).
   - `readBinary`: `POST /fs/read-binary` with JSON `{ sessionId, path }`; on non-OK parse JSON error body; on 200 read `arrayBuffer()` → `Buffer.from(...)`, verify `buf.byteLength <= maxResponseBytes` (16 MiB + margin or header), decode `x-sandbox-path` (fallback `req.path`), return `{ path, data: buf, bytes: buf.byteLength }`.
6. `config/sandbox/config.example.json`:
   - Set `"maxWorkspaceBytes": 33554432` and `"maxImportBytes": 16777216`.
7. `compose.yaml`:
   - Update sandbox comment to include `sandbox_import` / `sandbox_export` and raise `/tmp` tmpfs to `size=256m`.
8. `docker/Dockerfile.sandbox`:
   - Install `pillow` and `matplotlib` alongside `sympy` and `numpy` in `/opt/sandbox-venv` and extend the build-time self-check to `import sympy, numpy, PIL, matplotlib` (keeping `import sympy, numpy` prefix intact for regex compatibility).

- [ ] **Step 4: Run targeted sandbox tests to verify they pass**

Run: `node --test test/sandbox-policy.test.ts test/sandbox-fs.test.ts test/sandbox-client.test.ts test/sandbox-runner.test.ts test/sandbox-compose.test.ts`
Expected: PASS (all tests green).

- [ ] **Step 5: Commit**

```bash
git add src/sandbox/types.ts src/sandbox/policy.ts src/sandbox/fs-ops.ts src/sandbox/server.ts src/sandbox/client.ts config/sandbox/config.example.json compose.yaml docker/Dockerfile.sandbox test/sandbox-policy.test.ts test/sandbox-fs.test.ts test/sandbox-client.test.ts test/sandbox-runner.test.ts test/sandbox-compose.test.ts
git commit -m "feat(sandbox): 支持原生二进制流读写、图像依赖并放宽配额"
```

---

### Task 2: Add `sandbox_import` Tool Package

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/sandbox_import/TOOL.md`
- Create: `src/tools/sandbox_import/schema.json`
- Create: `src/tools/sandbox_import/messages.json`
- Create: `src/tools/sandbox_import/tool.ts`
- Modify: `src/tools/loader.ts:54-60`, `src/tools/loader.ts:74-101`
- Modify: `src/app/boot.ts:138`
- Test: `test/tools.test.ts:71-74`
- Test: `test/sandbox-tool.test.ts`

**Interfaces:**
- Consumes: `SandboxClient.writeBinary` (Task 1), `acquireSandboxRoundSlot`, `resolveSandboxClient`, `sandboxSessionIdOf` (`src/tools/sandbox-shared.ts`), `isBlockedRepoPath` (`src/tools/fs-shared.ts`), `AUTH_PATH`, `BROWSER_PROFILES_ROOT`, `DATA_HOME`, `MEDIA_ROOT`, `REPO_ROOT`, `WECHAT_STATE_DIR` (`src/paths.ts`).
- Produces: `createSandboxImportTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration`, `isBlockedImportPath(fullPath: string, mediaRoot?: string): boolean`, `normalizeImportSource(raw: string): string`.

- [ ] **Step 1: Write failing tests for `sandbox_import`**

1. `test/tools.test.ts:71-74`: add `"sandbox_import"` to `agent.deferred` expected list (alphabetical).
2. `test/sandbox-tool.test.ts`:
   - Update `makeStubClient` to include `writeBinary` and `readBinary` stubs; update existing tool count / list assertions (`length === 6` here, updated to `7` in Task 3).
   - Add `sandbox_import` tests:
     - Group chat (non-master `triggerUserId: 99999`) imports `inbound/cat.png` (and `[图片 inbound/cat.png]`, `[图片#1 inbound/cat.png]`) with omitted `dest` → `client.writeBinary` receives `path: "cat.png"` and exact PNG `Buffer`; explicit `dest: "images/input.png"` → `path: "images/input.png"`.
     - Arbitrary external file via absolute path (temp file in `tmpdir()`) succeeds.
     - Hard-blocks sensitive paths & bypasses (never invokes `client.writeBinary`, returns `sandbox_import_blocked`):
       - `.env`, `.ENV`, `.env.bak`, `config/auth.json`, `CONFIG/AUTH.JSON`, `config/auth.json.bak-20261114`, `var/cliproxyapi/config.yaml`, `var/browser-profiles/p/cookies`, `var/wechat/state.json`;
       - pseudo-FS paths: `/proc/self/environ`, `/sys/kernel/notes`, `/dev/null`, `/run/secrets/token`;
       - cross-group `DATA_HOME` files: `fish.db`, `chatlog/2026-12-09.jsonl`, `workspace/other/file.txt` (via both relative and absolute paths);
       - symlinks (leaf symlink AND intermediate directory symlink) pointing to `.env` or `config/auth.json` or `DATA_HOME/cliproxyapi`.
     - Rejects missing file (`sandbox_import_missing`), directory (`sandbox_import_not_file`), oversized file > 16 MiB (`sandbox_import_too_big`), and unavailable sandbox (`sandbox_import_unavailable`).
     - Shares `fs` round slot with other sandbox fs tools.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/tools.test.ts test/sandbox-tool.test.ts`
Expected: FAIL (`sandbox_import` not yet implemented).

- [ ] **Step 3: Implement `src/tools/sandbox_import/` four-piece set and wire into `loader.ts` + `boot.ts`**

1. `src/tools/sandbox_import/TOOL.md`:
   - Frontmatter: `name: sandbox_import`, concise description explaining it copies an external file (inbound image `inbound/xxx.jpg`, generated media, or other readable file) into the current session sandbox workspace as raw bytes (not into LLM context).
   - Body: document `source` resolution (`mediaRoot` relative like `inbound/xxx.jpg` → `REPO_ROOT` relative, or absolute path), optional `dest` (relative path in sandbox, defaults to source basename), binary support (capped by sandbox `maxImportBytes`, default 16 MiB), hard block on credentials / pseudo-FS / cross-group data files, and mention that images imported into sandbox can be processed with Python (`PIL`/Pillow, `numpy`, `matplotlib`) and exported back via `sandbox_export`.
2. `src/tools/sandbox_import/schema.json`:
   - Strict JSON object schema: `source` (string, required), `dest` (string, optional).
3. `src/tools/sandbox_import/messages.json`:
   - 10 keys, each referenced verbatim as `messages["<key>"]` in `tool.ts`:
     `sandbox_import_unavailable`, `sandbox_import_source`, `sandbox_import_dest`, `sandbox_import_blocked`, `sandbox_import_missing`, `sandbox_import_not_file`, `sandbox_import_too_big`, `sandbox_import_round_missing`, `sandbox_import_used`, `sandbox_import_failed`.
4. `src/tools/sandbox_import/tool.ts`:
   - `MAX_SANDBOX_IMPORT_BYTES = 16 * 1024 * 1024`.
   - `normalizeImportSource(raw: string): string`: trims input, strips optional `[...]` wrapper and optional leading `图片(?:#\d+)?\s+` prefix (matching `[图片 inbound/xxx.jpg]` and `[图片#1 inbound/xxx.jpg]`).
   - `isBlockedImportPath(fullPath: string, mediaRoot?: string): boolean`:
     - Case-folded (`toLowerCase()`) exact & prefix checks on BOTH `resolve(fullPath)` and `realpathSync(fullPath)` (if resolvable):
       1. Pseudo-FS prefixes: `/proc`, `/sys`, `/dev`, `/run/secrets`.
       2. Reuse `isBlockedRepoPath(REPO_ROOT, candidate)` (covers `.env`, `config/auth.json`, `.git`, `node_modules`, `.trash`, `.pi`, `var/cliproxyapi`, `var/browser-profiles`, `var/wechat`, `BROWSER_PROFILES_ROOT`, `WECHAT_STATE_DIR`).
       3. Case-folded credential & backup patterns: basename starting with `.env`, path under `config/` with basename matching `auth.json*` or `.auth.*.tmp`, or path under `REPO_ROOT`/`DATA_HOME` with basename matching `/\.bak(?:-|$)/i`.
       4. Cross-group `DATA_HOME` isolation: if path (lexical or realpath) falls inside `DATA_HOME` (or `resolve(REPO_ROOT, "var")`), block unless it is inside the allowed media root (`resolve(mediaRoot ?? MEDIA_ROOT)` and its realpath).
   - Bounded fd read helper `readBoundedRegularFile(realPath: string, maxBytes: number)`:
     - `openSync(realPath, constants.O_RDONLY | constants.O_NOFOLLOW)` → `fstatSync(fd)` → if `!st.isFile()` throw `not_file` → if `st.size > maxBytes` throw `too_big` → loop `readSync` up to `maxBytes + 1` bytes (in 64 KiB chunks) → if total `> maxBytes` throw `too_big` → `closeSync(fd)` in `finally`. Wrap OS errors (`EACCES`/`ENOENT`/`ELOOP`) into `sandbox_import_missing` / `sandbox_import_failed` without leaking host paths.
   - Candidate resolution: if `isAbsolute(source)` → `[resolve(source)]`; else `[resolve(deps.mediaRoot, source), resolve(REPO_ROOT, source)]` (deduped; note `DATA_HOME` non-media is blocked anyway and `mediaRoot` covers `inbound/`, `gen/`, `memes/`, etc.). Check `isBlockedImportPath` on each candidate before `lstatSync`; pick first existing; resolve `realpathSync` and re-check `isBlockedImportPath(realPath, deps.mediaRoot)`.
   - `dest` validation: if provided, trim and reject empty or `.` prefix (`startsWith(".")`); if omitted, use `basename(picked)` and reject empty / `.` / `..` / `startsWith(".")`.
   - Acquire `fs` round slot, call `client.writeBinary({ sessionId: sandboxSessionIdOf(api.conversationId), path: dest, data: buf }, context?.abortSignal)`, settle slot, return `{ output: [{ type: "text", text: `已将外部文件导入沙盒：${res.path}（${res.bytes} 字节）` }] }`.
5. `src/tools/loader.ts`: import & register `sandbox_import: createSandboxImportTool`.
6. `src/app/boot.ts:138`: add `sandbox_import: 60` to `toolTimeoutOverrides`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/tools.test.ts test/sandbox-tool.test.ts test/prompts.test.ts`
Expected: PASS (all tests green).

- [ ] **Step 5: Commit**

```bash
git add src/tools/sandbox_import src/tools/loader.ts src/app/boot.ts test/tools.test.ts test/sandbox-tool.test.ts
git commit -m "feat(sandbox): 新增外部文件导入沙盒工具 sandbox_import"
```

---

### Task 3: Add `sandbox_export` Tool Package & Sync Docs

**Depends on:** `Task 2`

**Files:**
- Create: `src/tools/sandbox_export/TOOL.md`
- Create: `src/tools/sandbox_export/schema.json`
- Create: `src/tools/sandbox_export/messages.json`
- Create: `src/tools/sandbox_export/tool.ts`
- Modify: `src/tools/loader.ts:54-62`, `src/tools/loader.ts:74-102`
- Modify: `src/app/boot.ts:138`
- Modify: `AGENTS.md` (Section 2 sandbox tool list & Section 7 sandbox deploy note)
- Test: `test/tools.test.ts:71-74`
- Test: `test/sandbox-tool.test.ts`

**Interfaces:**
- Consumes: `SandboxClient.readBinary` (Task 1), `acquireSandboxRoundSlot`, `resolveSandboxClient`, `sandboxSessionIdOf` (`src/tools/sandbox-shared.ts`).
- Produces: `createSandboxExportTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration`.

- [ ] **Step 1: Write failing tests for `sandbox_export`**

1. `test/tools.test.ts:71-74`: add `"sandbox_export"` to `agent.deferred` expected list (alphabetical, between `"sandbox_exec"` and `"sandbox_grep"`).
2. `test/sandbox-tool.test.ts`:
   - Update sandbox tool count / list assertions to 7 tools (`sandbox_edit`, `sandbox_exec`, `sandbox_export`, `sandbox_grep`, `sandbox_import`, `sandbox_read`, `sandbox_write`).
   - Add `sandbox_export` tests:
     - Exports `charts/plot.png` from sandbox → calls `client.readBinary({ sessionId, path: "charts/plot.png" })`, writes bytes atomically to `<mediaRoot>/sandbox/<ts>-<rand6>-plot.png`, returns text containing `sandbox/<filename>` and byte count, and file on disk is byte-identical.
     - Explicit `name: "result.png"` uses `result.png` suffix; invalid `name` (containing `/`, `..`, `.hidden`, or control chars) rejects with `sandbox_export_name` before calling `client.readBinary`.
     - Empty/missing `path` rejects with `sandbox_export_path`; unavailable sandbox rejects with `sandbox_export_unavailable`; sidecar `not_found` / `quota_exceeded` surfaces via `sandbox_export_failed`.
     - Exported PNG path (`sandbox/<filename>`) passes `say_media` validation without being blocked as `meme-inbox/` or `browser/`.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/tools.test.ts test/sandbox-tool.test.ts`
Expected: FAIL (`sandbox_export` not yet implemented).

- [ ] **Step 3: Implement `src/tools/sandbox_export/` four-piece set, register in `loader.ts` + `boot.ts`, update `AGENTS.md`**

1. `src/tools/sandbox_export/TOOL.md`:
   - Frontmatter: `name: sandbox_export`, concise description explaining it exports a file generated or processed inside the current session sandbox to the media directory (`sandbox/<filename>`) so `say_media` or `look` can consume it.
   - Body: document `path` (sandbox-relative file path), optional `name` (single-segment safe output filename, defaults to `basename(path)`), binary support up to sandbox `maxImportBytes`, and that the returned relative path `sandbox/<filename>` can be passed directly to `say_media` or `look`.
2. `src/tools/sandbox_export/schema.json`:
   - Strict JSON object schema: `path` (string, required), `name` (string, optional).
3. `src/tools/sandbox_export/messages.json`:
   - 7 keys, each referenced verbatim as `messages["<key>"]` in `tool.ts`:
     `sandbox_export_unavailable`, `sandbox_export_path`, `sandbox_export_name`, `sandbox_export_round_missing`, `sandbox_export_used`, `sandbox_export_too_big`, `sandbox_export_failed`.
4. `src/tools/sandbox_export/tool.ts`:
   - Validate `path` (non-empty string) and safe single-segment filename `SAFE_EXPORT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/` (derived from `args.name` if provided, else `basename(path)`).
   - Acquire `fs` round slot, call `client.readBinary({ sessionId: sandboxSessionIdOf(api.conversationId), path }, context?.abortSignal)`.
   - Verify `res.data.byteLength <= MAX_SANDBOX_IMPORT_BYTES`, create `<mediaRoot>/sandbox` (`mkdirSync(..., { recursive: true })`), generate collision-proof filename `${Date.now()}-${randomBytes(3).toString("hex")}-${safeName}`, write atomically via temp file + `renameSync` (cleanup temp on failure).
   - Settle slot and return `{ output: [{ type: "text", text: `已将沙盒文件导出至媒体目录：sandbox/${outName}（${res.bytes} 字节），可供 say_media 或 look 使用` }] }`.
5. `src/tools/loader.ts`: import & register `sandbox_export: createSandboxExportTool` (update comment count to 41).
6. `src/app/boot.ts:138`: add `sandbox_export: 60` to `toolTimeoutOverrides`.
7. `AGENTS.md`: update Section 2 sandbox tool list to include `sandbox_import` / `sandbox_export`, and note in Section 7 that `src/sandbox/*` changes use `docker compose restart sandbox` while tmpfs/limits changes use `docker compose up -d --force-recreate sandbox`.

- [ ] **Step 4: Run full test suite and prompt audit**

Run: `npm test && npm run prompts`
Expected: PASS (all tests green, prompt audit 0 errors).

- [ ] **Step 5: Commit**

```bash
git add src/tools/sandbox_export src/tools/loader.ts src/app/boot.ts AGENTS.md test/tools.test.ts test/sandbox-tool.test.ts
git commit -m "feat(sandbox): 新增沙盒文件导出工具 sandbox_export"
```

---

## Plan Review Record

- **Reviewer:** `pi-worker heavy` (`glm-5.4`, read-only, task `e1dced6c-134e-4f20-a297-131f069c161c`).
- **Resolved Findings:**
  - **C1** (`/proc/self/environ` bypass): blocked `/proc`, `/sys`, `/dev`, `/run/secrets` + `O_NOFOLLOW` bounded fd read.
  - **C2** (`.env.bak*`, `config/auth.json.bak-*`, `.git`, etc.): reused `isBlockedRepoPath` baseline + `.env*` / `config/auth.json*` / `*.bak*` rules.
  - **C3** (case-insensitive FS bypass on macOS/OrbStack): case-folded (`toLowerCase()`) path comparisons on both lexical & realpath sides.
  - **C4** (cross-group leak via `DATA_HOME/fish.db`, `chatlog/`, `workspace/`): blocked all of `DATA_HOME` except `MEDIA_ROOT`.
  - **C5** (`test/sandbox-policy.test.ts:25` guard): added to Task 1 Files and test commands.
  - **S1–S6, S8–S9, M1–M7**: switched to native binary HTTP (`application/octet-stream`), added `inFlightBinary` concurrency cap, `ENOSPC` → `quota_exceeded`, `TEST_LIMITS` & fallback, runner vs client test placement, `boot.ts` 60s timeout overrides, `[图片#N ...]` prefix stripping, and `AGENTS.md` §7 deploy note.
  - **S7** (`pillow` / `matplotlib` in `Dockerfile.sandbox`): user requested adding commonly useful libraries; added `pillow` and `matplotlib` to `docker/Dockerfile.sandbox` in Task 1 (requires `docker compose build sandbox && docker compose up -d` on deploy).
