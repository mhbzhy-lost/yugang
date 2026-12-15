# yugang-browser 多人格共享公共凭据 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为隔离浏览器 sidecar（`yugang-browser`）增加跨人格共享的公共凭据池（`/profiles/_shared/`），支持一次登录供所有人格（含未来新人格）惰性同步复用，严格保持人格私有凭据优先、零明文落盘与可撤销管理。

**Architecture:** 在 `browser-server/` 新增保留目录 `/profiles/_shared/` 及旁路非敏感元数据 `.yugang-shared-meta.json`（含单调递增 `revision`、`domains`、`revokedDomains`），人格元数据 `.yugang-profile-meta.json` 增补 `privateDomains` 与 `syncedSharedRevision`；每次 `ensurePersonaContext` 启动新人格上下文、安装 SSRF 守卫前，若 `syncedSharedRevision < shared.revision` 则在侧车内部完成离线撤销清理与私有优先增量水合，并推进 `syncedSharedRevision`；CLI 侧扩展 `npm run browser:login` 支持 `--shared`、`--domains`、`--list`、`--revoke`，全部沿用 `stdin` 管道 + 容器内 `BROWSER_SERVER_TOKEN` 鉴权。

**Tech Stack:** Node.js 26 ESM (`.mjs` inside `browser-server/`, `.ts` in `src/` & `scripts/`), Playwright `1.52.0` (`storageState({ indexedDB: true })`), `node:test`, `node:assert/strict`.

**Spec:** 本对话已确认设计（2026-12-14）：
1. **公共凭据池 `/profiles/_shared/`**：通过持久化 Chromium profile 存储共享登录态（不在磁盘保留明文 Cookie/token JSON）；`_shared`（不区分大小写）列入保留名，禁止任何浏览任务或 `--persona` 直接作为运行人格使用，杜绝反向污染。
2. **元数据与版本机制**：
   - `/profiles/_shared/.yugang-shared-meta.json`（`0600`，零凭据明文）：`{ revision, domains, revokedDomains: { [domain]: revokedRev }, cookieCount, originCount, updatedAt }`。
   - `/profiles/<persona>/.yugang-profile-meta.json`（`0600`，零凭据明文）：在原有 `{ updatedAt, domains, cookieCount, originCount }` 基础上增加 `privateDomains: string[]` 与 `syncedSharedRevision: number`。
3. **惰性水合与优先级**：
   - `ensurePersonaContext` 比对 `persona.syncedSharedRevision` 与 `shared.revision`：一致则 0ms 跳过；落后（或新人格首次启动）则离线执行「撤销清理 → 公共增量水合 → 更新元数据」。
   - **私有绝对优先**：凡命中 `persona.privateDomains` 的 Cookie / `localStorage` / `indexedDB` 均不得被公共池覆盖，也不得被公共池撤销误删。
   - **只读单向同步**：人格运行期只读写 `/profiles/<persona>`，绝不回写 `/profiles/_shared/`。
4. **运维 CLI（`npm run browser:login`）**：
   - `--shared`：采集并导入公共池（与 `--persona` 互斥）。
   - `--domains <d1,d2>`：可选域名白名单过滤（支持逗号分隔或重复传入），仅导入命中域名及其子域的数据。
   - `--list`：只读列出公共池与各人格的域名/计数/同步版本摘要（零凭据明文，不拉起本地 Chromium）。
   - `--shared --revoke <domain>`：从公共池移除指定域及其子域，递增 `revision` 并记录 `revokedDomains`，各人格下次启动自动清除（不拉起本地 Chromium）。

**Reviewed by:** `pi-worker heavy` (`zai-coding-cn/glm-5.4`, `thinking: max`, 只读独立计划审查，2026-12-14) — 2 项 Critical、3 项 Suggestion、1 项 Minor 已全部收敛进本计划，无未决或延期项。

## Global Constraints

- **零明文泄露**：API token、Cookie 值、`localStorage` 值、`indexedDB` 记录一律禁止写入命令行参数、终端输出、日志、HTTP 响应元数据或 `.yugang-*-meta.json`；所有元数据文件权限 `0o600`。
- **宿主安全封禁不变**：`var/browser-profiles` 已被 `src/tools/fs-shared.ts` 与 `src/tools/sandbox_import/tool.ts` 整目录封禁，不得放宽任何规则；容器内 `browser-server/` 保持零外部新增 npm 依赖。
- **单飞与独占锁**：`POST /profile/import-storage-state`（含 `shared: true`）与 `POST /profile/shared/revoke` 均须在 `inFlightRun !== null || importInFlight` 时返回 `HTTP 409 { ok: false, error: "busy" }`，执行前关闭当前 `currentContext`；`GET /profile/list` 为纯文件只读、不启动 Chromium、但仍须过 Bearer 鉴权。
- **不改 `package.json` 依赖**：`playwright` 仍仅在开发机按需安装，不得写入 `dependencies`。
- **验收命令**：每任务跑对应 `node --test`；全部完成后跑 `node --test test/browser-*.test.ts`、`npm run typecheck` 与 `npm run prompts`。
- **Git 提交规范**：`type(scope): 中文祈使句`，不含 AI 署名。
- **并行性判断**：Task 1 是共享基础层；Task 2（`browser-server/`）与 Task 3（`src/browser/` + `scripts/`）文件归属完全不相交，可在 Task 1 后并行或顺序执行；考虑到总共仅 4 个轻量任务且 Task 3 需对齐 Task 2 的 HTTP 契约，**推荐 Serial（串行）执行**（若用户选择 Parallel，则 Wave 1 跑 Task 1，Wave 2 并行跑 Task 2 + Task 3，Wave 3 跑 Task 4）。

## Review Focus

1. **大小写保留名绕过（macOS APFS 大小写不敏感）**：`sanitizePersonaDirName` 必须对 `_shared` 做大小写折叠拒绝（如 `_shared`、`_SHARED`、` _Shared ` 全部抛错），确保 `/session/action`、`/session/close`、`/profile/import-storage-state`（非 `shared` 模式）与 `browser-login --persona` 均无法触碰 `/profiles/_shared/`。（验证锚点：Task 1 + Task 2）
2. **活上下文离线水合路由泄漏**：`hydrateOriginsOffline` 与 `clearDomainsOffline` 在 `ensurePersonaContext` 的 live `context` 上运行时，必须在 `installContextGuards` **之前**执行，并在 `try ... finally` 中 `unroute` 离线拦截器且把临时页重置回 `about:blank`，防止后续真实浏览被永久劫持返回空 HTML。（验证锚点：Task 2）
3. **存量旧人格迁移零误伤**：升级前已存在 `.yugang-profile-meta.json`（仅有 `updatedAt`/`domains`/`cookieCount`/`originCount`，缺 `privateDomains` 与 `syncedSharedRevision`）的老人口，读取时必须自动将既有 `domains` 继承为 `privateDomains`、`syncedSharedRevision = 0`，确保公共池同步或撤销同域时绝不覆盖或清空老用户的私有登录态。（验证锚点：Task 2）
4. **撤销后重导与水合半途失败幂等恢复**：撤销某域（rev 2）后再重导同域（rev 3）须从 `revokedDomains` 移除该域，使停留在 rev 1 的人格在启动时拿到 rev 3 新凭据；水合过程中若临时 `_shared` 上下文启动或读取失败，必须同时关闭临时 `_shared` 上下文与刚刚打开的人格 `context`（避免孤儿 Chromium 占用 `SingletonLock`），且**不得推进** `syncedSharedRevision`，以便下次重试。（验证锚点：Task 2）
5. **域名子域边界与 `--domains` 过滤空载荷**：`domainMatches("notgithub.com", "github.com")` 必须为 `false`，`domainMatches(".api.github.com", "github.com")` 为 `true`；`browser-login --shared --domains example.com` 过滤后若 Cookie 与 Origin 均为空，CLI 必须在本地拦截退出，禁止向容器推送空载荷空转 `revision`。（验证锚点：Task 1 + Task 3）

---

### Task 1: 保留名拦截与域名过滤/私有优先合并纯函数层

**Depends on:** `none`

**Files:**
- Modify: `browser-server/ssrf.mjs:250-272`
- Modify: `src/browser/ssrf.ts:1-27`
- Modify: `browser-server/storage-merge.mjs:1-141`
- Modify: `test/browser-ssrf.test.ts`（追加 `_shared` / `_SHARED` 保留名断言）
- Create: `test/browser-shared-credentials.test.ts`（新建共享凭据纯函数单测，Task 2 继续在此文件追加侧车集成测试）

**Interfaces:**
- Consumes: 现有 `browser-server/ssrf.mjs` 与 `browser-server/storage-merge.mjs` 的 `mergeStorageStates` / `summarizeStorageStateMeta`。
- Produces:
  - `browser-server/ssrf.mjs` & `src/browser/ssrf.ts`:
    - `export const SHARED_PROFILE_NAME = "_shared";`
    - `export const RESERVED_PERSONA_NAMES: ReadonlySet<string>`（含 `"_shared"`）
    - `export function sanitizePersonaDirName(persona: string): string`（拒绝大小写折叠命中 `RESERVED_PERSONA_NAMES` 的输入）
    - `export function normalizeDomainRule(raw: string): string`（去首尾空白、前导 `.` 与尾随 `.`、转小写；拒绝空串、空白、通配符 `*`、含 `/` / `:` / `?` / `#` 或非法字符，返回合法 hostname）
    - `export function domainMatches(candidate: string, rule: string): boolean`（双方规范化后判断 `c === r || c.endsWith("." + r)`）
  - `browser-server/storage-merge.mjs`:
    - `export function filterStorageStateByDomains(state, allowedDomains: string[])` → `{ cookies, origins }`（仅保留 Cookie `domain` 或 Origin `hostname` 命中任一 `allowedDomains` 的条目，不修改入参）
    - `export function excludeDomainsFromStorageState(state, excludedDomains: string[])` → `{ cookies, origins }`（剔除命中任一 `excludedDomains` 的 Cookie 与 Origin，不修改入参；用于惰性水合前过滤掉 `persona.privateDomains`，同时保留 Cookie 原样字段）
    - `export function findMatchingDomainsInState(state, targetDomains: string[], protectedDomains?: string[])` → `{ cookies: Cookie[], origins: string[] }`（列出命中 `targetDomains` 且**未**命中 `protectedDomains` 的待清除 Cookie 原样条目与 Origin URL 列表）

- [ ] **Step 1: Write failing tests for reserved persona names, domain rules, and shared-merge pure helpers**

在 `test/browser-ssrf.test.ts` 追加 `_shared` 大小写变体测试，并新建 `test/browser-shared-credentials.test.ts` 覆盖：
```ts
test("sanitizePersonaDirName：大小写折叠拒绝保留名 _shared", () => {
  for (const bad of ["_shared", "_SHARED", " _Shared "]) {
    assert.throws(() => sanitizePersonaDirName(bad), /保留|非法/);
  }
  assert.equal(sanitizePersonaDirName("默认"), "默认");
});

test("normalizeDomainRule 与 domainMatches：精确域/子域边界匹配", () => {
  assert.equal(normalizeDomainRule(" .Example.COM. "), "example.com");
  assert.equal(domainMatches(".api.github.com", "github.com"), true);
  assert.equal(domainMatches("github.com", "github.com"), true);
  assert.equal(domainMatches("notgithub.com", "github.com"), false);
  for (const bad of ["", "   ", "https://a.com", "a.com/path", "*.a.com", "a.com:443"]) {
    assert.throws(() => normalizeDomainRule(bad));
  }
});

test("filterStorageStateByDomains / excludeDomainsFromStorageState / findMatchingDomainsInState", () => {
  // 1) filter 仅留命中域名及其子域，不修改入参
  // 2) excludeDomainsFromStorageState：剔除 privateDomains 命中项（含子域），保留非私有公共项原样字段
  // 3) findMatchingDomainsInState：revoking example.com 时跳过 privateDomains 中的 app.example.com，仅返回非私有 Cookie（保留前导点 domain）与 Origin
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/browser-ssrf.test.ts test/browser-shared-credentials.test.ts`
Expected: FAIL（`SHARED_PROFILE_NAME` / `normalizeDomainRule` / `filterStorageStateByDomains` 等未导出，`_shared` 未被拒绝）

- [ ] **Step 3: Implement reserved-name guard and domain helpers in `browser-server/ssrf.mjs` and `src/browser/ssrf.ts`**

在 `browser-server/ssrf.mjs` 导出 `SHARED_PROFILE_NAME = "_shared"`、`RESERVED_PERSONA_NAMES = new Set([SHARED_PROFILE_NAME])`，在 `sanitizePersonaDirName` 校验 `RESERVED_PERSONA_NAMES.has(trimmed.toLowerCase())` 抛 `Error("保留目录名不可作为人格使用：_shared")`；新增 `normalizeDomainRule(raw)`（校验 `^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$` 或单标签域名，长度 ≤253）与 `domainMatches(candidate, rule)`；在 `src/browser/ssrf.ts` 补齐带类型再导出。

- [ ] **Step 4: Implement pure filtering, exclusion, and private-first merge helpers in `browser-server/storage-merge.mjs`**

基于 `domainMatches` 实现 `filterStorageStateByDomains`、`excludeDomainsFromStorageState`、`findMatchingDomainsInState`；确保所有函数均不修改入参、保留 Cookie 原样 `domain` 与 `path`、且过滤掉非法 origin URL（不抛错）。

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test test/browser-ssrf.test.ts test/browser-shared-credentials.test.ts && npm run typecheck`
Expected: PASS，typecheck 0 错误

- [ ] **Step 6: Commit**

```bash
git add browser-server/ssrf.mjs src/browser/ssrf.ts browser-server/storage-merge.mjs test/browser-ssrf.test.ts test/browser-shared-credentials.test.ts
git commit -m "feat(browser): 增加公共凭据保留名守卫与域名优先合并纯函数"
```

---

### Task 2: 侧车 `/profiles/_shared/` 元数据、惰性水合、撤销与列表接口

**Depends on:** `Task 1`

**Files:**
- Create: `browser-server/profile-meta.mjs`
- Modify: `browser-server/server.mjs:319-549,565-684,900-1140`
- Modify: `test/browser-shared-credentials.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `SHARED_PROFILE_NAME`、`sanitizePersonaDirName`、`normalizeDomainRule`、`domainMatches`、`excludeDomainsFromStorageState`、`findMatchingDomainsInState`、`mergeStorageStates`、`summarizeStorageStateMeta`。
- Produces:
  - `browser-server/profile-meta.mjs`:
    - `export const SHARED_META_FILENAME = ".yugang-shared-meta.json";`
    - `export const PERSONA_META_FILENAME = ".yugang-profile-meta.json";`
    - `export function readSharedMeta(profilesRoot: string): { exists: boolean; revision: number; domains: string[]; revokedDomains: Record<string, number>; cookieCount: number; originCount: number; updatedAt: string | null }`
    - `export function writeSharedMeta(profilesRoot: string, meta): void`（确保 `_shared` 目录存在，原子写或 `mode: 0o600`）
    - `export function readPersonaMeta(profileDir: string): { exists: boolean; domains: string[]; privateDomains: string[]; syncedSharedRevision: number; cookieCount: number; originCount: number; updatedAt: string | null }`（**旧版迁移规则**：当文件存在且缺 `privateDomains` 字段时，自动以既有 `domains` 作为 `privateDomains`，`syncedSharedRevision = 0`）
    - `export function writePersonaMeta(profileDir: string, meta): void`（`mode: 0o600`）
    - `export function listProfileMetas(profilesRoot: string): { shared: SharedMeta; personas: Array<PersonaMeta & { persona: string }> }`（跳过 `_shared` 与以 `.` 开头目录，按 `persona` 排序，绝不读取任何凭据内容）
  - `browser-server/server.mjs` HTTP 协议契约（供 Task 3 消费）：
    - `POST /profile/import-storage-state`（Bearer + 409 busy 锁）：
      - 私有导入：`{ persona: string, storageState }` → `200 { ok: true, persona, domains, privateDomains, syncedSharedRevision, cookieCount, originCount }`
      - 公共导入：`{ shared: true, storageState }`（不可同时传 `persona`，否则 400）→ `200 { ok: true, shared: true, revision, domains, revokedDomains, cookieCount, originCount }`
    - `POST /profile/shared/revoke`（Bearer + 409 busy 锁）：
      - 请求：`{ domain: string }` → `200 { ok: true, shared: true, revoked: string, revision, domains, revokedDomains, cookieCount, originCount }`
      - 非法 `domain` → `400 { ok: false, error: ... }`
    - `GET /profile/list`（Bearer 鉴权，只读不占 busy 锁）：
      - 响应：`200 { ok: true, shared: SharedMeta, personas: Array<PersonaMeta & { persona: string }> }`

- [ ] **Step 1: Write failing server & metadata tests in `test/browser-shared-credentials.test.ts`**

利用现有 `test/browser-ssrf.test.ts` 的 `playwright` stub 模式（注入内存 `launchPersistentContext` mock，记录每个 `userDataDir` 的 cookies/origins、route/unroute 成对调用、page.goto 与 evaluate 清理），覆盖以下 8 个场景：
1. **保留名拦截**：`/session/action`、`POST /profile/import-storage-state` 传 `persona: "_shared"` 或 `"_SHARED"` 返回 `400`；`shared: true` 与 `persona` 同传返回 `400`。
2. **公共导入 + 惰性水合 + 0ms 跳过**：`POST /profile/import-storage-state { shared: true, storageState }` 写入 `_shared` 并置 `revision = 1`；首次对人格 `A` 调 `/session/action` 触发一次水合，写入公共 Cookie/Origin 并置 `syncedSharedRevision = 1`；第二次对人格 `A` 调 `/session/action`（含关上下文重开）不再启动 `_shared` 临时上下文（水合次数仍为 1）；新人格 `B` 首次启动自动获得 rev 1 公共凭据。
3. **离线路由零泄漏（Review Focus #2）**：水合结束后断言离线 `route` 已被 `unroute`，且随后 `navigate` 走真实守卫链路而非返回空 HTML。
4. **私有绝对优先（含老旧人格迁移 Review Focus #3）**：
   - 先为人格 `A` 写入旧格式 `.yugang-profile-meta.json`（仅 `{ updatedAt, domains: ["private.com"], cookieCount: 1, originCount: 1 }`，无 `privateDomains`）；
   - 再向 `_shared` 导入 `private.com` + `public.com`；
   - 人格 `A` 启动后保留原有 `private.com` 私有值、仅新增 `public.com`，且 `privateDomains` 保持 `["private.com"]`。
5. **撤销生效 + 保护私有同域**：
   - `POST /profile/shared/revoke { domain: "public.com" }` 使 `_shared` 清空 `public.com`、`revision = 2`、`revokedDomains["public.com"] = 2`；
   - 人格 `A`（未私有导入 `public.com`）下次启动自动清除 `public.com` 的 Cookie（断言 `clearCookies` 收到含原样 `domain` / `name` 的精确过滤器、非无参全清）、`localStorage` 与 `indexedDB`；
   - 人格 `C`（通过 `--persona C` 私有导入过 `app.public.com`）下次启动保留 `app.public.com` 不被误删。
6. **撤销后重新导入（Review Focus #4a）**：rev 2 撤销 `public.com` 后再 rev 3 重新导入 `public.com` 新值，停留在 rev 1 的人格启动后获得 rev 3 新凭据且 `revokedDomains` 不再含 `public.com`。
7. **水合失败回收双上下文且不推进版本（Review Focus #4b）**：模拟打开 `_shared` 临时上下文抛错时，断言刚刚启动的**人格 `context.close()`** 与临时资源均被回收、`currentContext` 不泄露、`syncedSharedRevision` 保持旧值，下一次调用恢复正常水合。
8. **`GET /profile/list` 与 `409 busy`**：无 Bearer token 返回 `401`；带 token 返回公共池与各人格摘要且 JSON 全文不含任何 Cookie value / localStorage value；`inFlightRun` 活跃时 `shared: true` 导入与 `shared/revoke` 返回 `409 busy`。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/browser-shared-credentials.test.ts`
Expected: FAIL（`profile-meta.mjs` 不存在，新增路由返回 `404`）

- [ ] **Step 3: Create `browser-server/profile-meta.mjs`**

实现 `readSharedMeta`、`writeSharedMeta`、`readPersonaMeta`（含旧格式 `privateDomains` 继承迁移）、`writePersonaMeta`、`listProfileMetas`。写入采用同目录临时文件 + `renameSync`（mode `0o600`）防半写损坏，仅保存非敏感摘要字段。

- [ ] **Step 4: Update `browser-server/server.mjs`**

1. 修复 `hydrateOriginsOffline(context, origins)`（`server.mjs:319-549`）：将离线拦截器函数抽出并在覆盖整个函数体的 `try { await context.route?.("**/*", offlineHandler); ... } finally { await context.unroute?.("**/*", offlineHandler); }` 中成对卸载，结束后若 `page` 停在非 `about:blank` 则导航回 `about:blank`。
2. 新增 `clearDomainsOffline(context, existingState, targetDomains, privateDomains)`：
   - 调用 `findMatchingDomainsInState(existingState, targetDomains, privateDomains)` 得到待清除 `cookies` 与 `origins`；
   - Cookie 通过 `context.clearCookies?.(filter)` 精确删除：原样透传 `c.domain`（保留前导 `.`）与 `c.name`，仅在 `typeof c.path === "string" && c.path.length > 0` 时附带 `path`（绝不传 `path: undefined` 或无参全清）；
   - Origin 在成对 `route`/`unroute` 离线桩内逐个打开，执行 `window.localStorage.clear()` 及删除所有 `indexedDB` 数据库（兼顾 `indexedDB.databases()` 与 `existingState` 里已知的库名），最后切回 `about:blank`。
3. 新增 `syncSharedIntoPersonaContext(safePersona, profileDir, context)` 并在 `ensurePersonaContext` 启动新持久化上下文后、`installContextGuards(context)` **之前**调用；整个启动初始化段（`syncSharedIntoPersonaContext` + `installContextGuards` + `newPage`）须包裹在 `try { ... } catch (err) { await context.close().catch(() => {}); throw err; }` 中，保证任何水合或守卫异常都立即关闭人格 `context`，绝不遗留孤儿 Chromium 进程占用 `SingletonLock`：
   - 读 `sharedMeta = readSharedMeta(profilesRoot)`；若 `!sharedMeta.exists || sharedMeta.revision <= 0` 直接 return；
   - 读 `personaMeta = readPersonaMeta(profileDir)`；若 `personaMeta.syncedSharedRevision >= sharedMeta.revision` 直接 return；
   - 收集 `pendingRevokes = Object.entries(sharedMeta.revokedDomains).filter(([, rev]) => rev > personaMeta.syncedSharedRevision).map(([d]) => d)`；
   - 读取人格当前 `personaState = await context.storageState?.({ indexedDB: true })`；
   - 若 `pendingRevokes.length > 0`，先执行 `clearDomainsOffline(context, personaState, pendingRevokes, personaMeta.privateDomains)` 并刷新 `personaState`；
   - 若 `sharedMeta.domains.length > 0`，以独立 `try ... finally { await sharedCtx.close(); }` 临时打开 `/profiles/_shared/`（清理其残留锁），读取 `sharedState`，用 `excludeDomainsFromStorageState(sharedState, personaMeta.privateDomains)` 剔除私有域并仅对过滤后的非私有公共条目做增量写入（`addCookies` + `hydrateOriginsOffline`），绝不覆写或触碰私有域已有 Cookie / `localStorage` / `indexedDB`；
   - 全部成功后重读人格摘要并写回 `.yugang-profile-meta.json`（保留 `privateDomains`，更新 `syncedSharedRevision: sharedMeta.revision`）。若中途抛错，不更新 `syncedSharedRevision` 且确保关闭 `sharedCtx`。
4. 扩展 `POST /profile/import-storage-state` 支持 `shared: true`（写 `/profiles/_shared/`，递增 `revision`，从 `revokedDomains` 移除本次新导入命中的域，调 `closeCurrentContext()`）；私有导入保持原路径，额外把本次 `incoming` 的去重域名并入 `privateDomains` 并保留已有 `syncedSharedRevision`。
5. 新增 `POST /profile/shared/revoke`（409 锁 + `closeCurrentContext()`，打开 `/profiles/_shared/` 清除目标域并递增 `revision`、写入 `revokedDomains[normDomain] = nextRev`）；在 `server.mjs:900-906` 的 Bearer 鉴权**之后**、`req.method !== "POST"` 门禁**之前**挂载 `GET /profile/list`（非 GET 返回 `405`，直接返回 `listProfileMetas(profilesRoot)`）。

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test test/browser-shared-credentials.test.ts test/browser-ssrf.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add browser-server/profile-meta.mjs browser-server/server.mjs test/browser-shared-credentials.test.ts
git commit -m "feat(browser): 实现侧车公共凭据池惰性水合、撤销与列表接口"
```

---

### Task 3: 同步桥接客户端与 `browser-login` CLI（`--shared` / `--list` / `--revoke` / `--domains`）

**Depends on:** `Task 1`, `Task 2`（文件归属与 Task 2 不相交，接口依赖 Task 2 的 HTTP 契约）

**Files:**
- Modify: `src/browser/login-sync.ts:48-100,220-454`
- Modify: `scripts/browser-login.ts:1-242`
- Modify: `test/browser-login-sync.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `normalizeDomainRule`、`domainMatches`、`filterStorageStateByDomains`（`src/browser/login-sync.ts` 比照 `src/browser/ssrf.ts` 直接 `import` 并带类型再导出 `../../browser-server/storage-merge.mjs` 的 `filterStorageStateByDomains`，禁止手写第二份实现），以及 Task 2 的 3 个 `/profile/*` HTTP 端点契约。
- Produces:
  - `src/browser/login-sync.ts`:
    - `export type BrowserProfileEndpoint = "/profile/import-storage-state" | "/profile/shared/revoke" | "/profile/list";`
    - `export interface BuildDockerExecArgsOptions { readonly sshHost?: string; readonly composeDir?: string; readonly tokenEnv?: string; readonly method?: "GET" | "POST"; readonly endpoint?: BrowserProfileEndpoint; }`
    - `export function filterStorageStateByDomains(state: StorageStatePayload, domains: readonly string[]): StorageStatePayload`
    - `export interface ImportSummary extends StorageStateSummary { ok: true; persona: string; shared?: boolean; revision?: number; }`（兼容现有调用方读取 `persona`：公共池导入时 `persona` 设为 `SHARED_PROFILE_NAME` 且 `shared: true`、`revision: number`）
    - `export function pushStorageStateToContainer(opts: PushStorageStateOptions): Promise<ImportSummary>`（`PushStorageStateOptions` 将 `persona` 改为可选并新增 `shared?: boolean`，二者必须且只能填其一；`shared: true` 时发 `{ shared: true, storageState }`）
    - `export function revokeSharedDomainInContainer(opts: RevokeSharedDomainOptions): Promise<RevokeSummary>`
    - `export function listProfilesInContainer(opts: ListProfilesOptions): Promise<ProfileListResult>`
    - `export function formatProfileListSummary(list: ProfileListResult): string`（人类可读的公共池 + 各人格非敏感摘要表格/列表）
  - `scripts/browser-login.ts`:
    - `parseBrowserLoginArgs(argv)` 支持：
      - `--persona <name>`（仍拒绝 `_shared` / `_SHARED`）
      - `--shared`（与 `--persona` 互斥）
      - `--domains <d1,d2>`（支持逗号分隔与多次重复传参，每项经 `normalizeDomainRule` 规范化去重；不可与 `--list` / `--revoke` 合用）
      - `--list`（只读查询，不可与 `--persona` / `--shared` / `--revoke` / `--url` / `--proxy` / `--domains` 合用）
      - `--revoke <domain>`（必须配合 `--shared`，经 `normalizeDomainRule` 校验，不可与 `--persona` / `--url` / `--proxy` / `--domains` / `--list` 合用）
    - `main()`：
      - `--list` 分支：直接调 `listProfilesInContainer` 并打印 `formatProfileListSummary`，**不加载/不拉起 Playwright**；
      - `--shared --revoke <domain>` 分支：直接调 `revokeSharedDomainInContainer` 并打印撤销后摘要，**不加载/不拉起 Playwright**；
      - `--shared` / `--persona` 登录分支：若指定 `--domains`，导出后先调用 `filterStorageStateByDomains`；过滤后若 `cookieCount === 0 && originCount === 0` 则打印明确提示并直接退出（**不推送空载荷**）。

- [ ] **Step 1: Write failing tests in `test/browser-login-sync.test.ts`**

追加单测覆盖：
1. `parseBrowserLoginArgs`：
   - `--shared --url https://example.com --domains example.com,sub.foo.com --domains Bar.com` 解析出 `shared: true`、`domains: ["bar.com", "example.com", "sub.foo.com"]`（去重排序）；
   - `--list --ssh macmini` 解析出 `list: true`；
   - `--shared --revoke Example.com --ssh macmini` 解析出 `shared: true, revoke: "example.com"`；
   - 互斥/非法组合全部抛错：`--shared --persona 默认`、`--persona _shared`、`--revoke example.com`（缺 `--shared`）、`--list --shared`、`--domains "*.bad.com"`。
2. `buildDockerExecArgs`：
   - 支持 `GET /profile/list`、`POST /profile/shared/revoke`、`POST /profile/import-storage-state`；拒绝白名单外 endpoint；生成的命令与桥接脚本不含任何明文凭据。
3. `pushStorageStateToContainer({ shared: true, ... })`：stdin 载荷为 `{ shared: true, storageState }`（不含 `persona`），解析 `revision` / `domains` / 计数，409/401 报错文案准确。
4. `revokeSharedDomainInContainer` 与 `listProfilesInContainer` + `formatProfileListSummary`：正确路由、校验响应、格式化输出零凭据明文。
5. `filterStorageStateByDomains` 过滤后空集场景：当没有任何 Cookie/Origin 命中 `--domains` 时返回 `{ cookies: [], origins: [] }`（由 CLI 拦截不推送）。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/browser-login-sync.test.ts`
Expected: FAIL（新函数与新 CLI 参数尚未实现）

- [ ] **Step 3: Extend `src/browser/login-sync.ts`**

泛化 `buildContainerBridgeScript` 与 `buildDockerExecArgs` 支持只读/写入白名单端点（`GET` 不传 `body`）；导出 `filterStorageStateByDomains`、`revokeSharedDomainInContainer`、`listProfilesInContainer`、`formatProfileListSummary`；扩展 `pushStorageStateToContainer` 支持 `{ shared: true }` 并抽取共享容器桥接调用 helper 消除重复响应解析逻辑。

- [ ] **Step 4: Update `scripts/browser-login.ts`**

更新 `USAGE_TEXT`、`BrowserLoginCliOptions`、`parseBrowserLoginArgs` 与 `main()` 的 `--list` / `--shared --revoke` / `--shared` / `--domains` 分支；确保 `--list` 与 `--revoke` 路径不加载 Playwright，且 `--domains` 过滤为空时不发起推送。

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test test/browser-login-sync.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/browser/login-sync.ts scripts/browser-login.ts test/browser-login-sync.test.ts
git commit -m "feat(browser): 为 browser-login 增加公共池导入、域名过滤、列表与撤销命令"
```

---

### Task 4: 更新 `browser-login` 运维文档与全量回归验证

**Depends on:** `Task 3`

**Files:**
- Modify: `.agents/skills/browser-login/SKILL.md`

**Interfaces:**
- Consumes: Task 1–3 完成的全部实现与 CLI 用法。
- Produces: 更新后的 `.agents/skills/browser-login/SKILL.md`（覆盖公共凭据导入、域名白名单、状态查看、撤销与单点刷新 Token 站点注意事项）。

- [ ] **Step 1: Update `.agents/skills/browser-login/SKILL.md`**

在「标准命令」增补：
- `npm run browser:login -- --shared --url <起始网址> [--domains d1,d2] [--proxy http://127.0.0.1:7897] [--ssh macmini]`
- `npm run browser:login -- --list [--ssh macmini]`
- `npm run browser:login -- --shared --revoke <domain> [--ssh macmini]`
在「设计原理与关键行为」增补：
- 公共池 `/profiles/_shared/` + 惰性水合机制与 `privateDomains` 私有优先规则（及老旧人格兼容）；
- 强单端登录 / 一次性轮换 Refresh Token 站点仍建议走 `--persona` 独立账号的提示；
- 容器部署提示：`browser-server/` 由 `docker/Dockerfile.browser`（`COPY browser-server/ /srv/`）打包进镜像而非 bind mount，升级侧车代码后须执行 `docker compose build browser && docker compose up -d`。

- [ ] **Step 2: Run full browser test suite, typecheck, and prompt audit**

Run:
```bash
node --test test/browser-*.test.ts
npm run typecheck
npm run prompts
```
Expected: 全部测试通过，`tsc --noEmit` 0 错误，`npm run prompts` 退出码 0。

- [ ] **Step 3: Commit**

```bash
git add .agents/skills/browser-login/SKILL.md
git commit -m "docs(browser): 补充公共凭据导入、查看与撤销操作文档"
```
