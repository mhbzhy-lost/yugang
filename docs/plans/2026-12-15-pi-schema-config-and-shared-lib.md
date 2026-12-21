# `pi-schema` 配置校验收口与 `src/lib/` 共享底座实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 激活仓库已安装的 `@earendil-works/pi-schema` v1.7.0 收口 `src/model/config.ts` 与 `src/fish-config.ts` 的声明式结构校验（保持全部现有错误/告警契约、软回默认语义与未引用 provider 兼容性零回归），并将跨模块复制的 5 组基础设施样板收口至 `src/lib/` 单一事实源。

**Architecture:** 先建立零外部依赖的 `src/lib/`（`abort` / `fs` / `http` / `redact`）消除 30+ 处跨模块重复实现（严格不触碰要求零跨目录 import 的独立 `src/sandbox/` sidecar）；再基于 `@earendil-works/pi-schema` 分别以「按需子校验器 + 开放对象壳（`src/model/config-schema.ts`）」和「软校验适配层 + 完整默认值合并 + 既有中文点路径告警（`src/fish-config-schema.ts`）」重构两份配置模块，把结构校验与领域引用/凭据红线彻底分离。

**Tech Stack:** Node.js >=22.13 (native TypeScript execution, `node:test`, `node:assert/strict`), `@earendil-works/pi-schema@1.7.0` (`obj`/`str`/`num`/`int`/`bool`/`arr`/`oneOf`/`nullable`/`map`/`opt`/`union`/`compile`), zero new npm dependencies.

**Spec:** 本会话确认的架构减负决策（见对话记录、调研报告与阶段①独立评审修订）：
1. 激活 `@earendil-works/pi-schema@1.7.0` 收口 `src/fish-config.ts`（1,410 行）与 `src/model/config.ts`（827 行），不引入 Zod/Valibot 等新依赖。
2. 保留 `src/tools/manifest.ts` 的 `parseStrictJson` 与 `checkSchemaNode` 不动（行号诊断 + 重复键拒绝 + `__proto__` 防护属自研内核）。
3. 同步收口跨模块重复的 5 组基础设施样板至 `src/lib/`：`toAbortError`/`isAbortError`（11+9 处）、`writeJsonAtomic`（≥11 处）、`readBodyCapped`/`readBytesCapped`（8 处含 `deepseek-search` 与 `sandbox/client`）、`redactSecrets` + 不可见字符正则（3+5 处）。
4. 现有对外导出符号、脱敏占位符（`***`）、中文点路径告警契约（`src/tools/config/tool.ts:243` `targetProblem` 子串匹配）及全部既有单测断言必须 100% 保持兼容。
5. **与计划 B 执行顺序**：本计划整体先于 `docs/plans/2026-12-15-browser-agent-browser-migration.md` 执行（Task 2 触及 `src/browser/client.ts`，Task 4 触及 `src/fish-config.ts`）。

## Global Constraints

- 零新增运行时 npm 依赖，不改动 `package.json` 的 `dependencies`。
- 所有新增模块与新测试（`src/lib/**/*.ts`、`src/model/config-schema.ts`、`src/fish-config-schema.ts`、`test/lib-shared.test.ts`、`test/model-config-schema.test.ts`、`test/fish-config-schema.test.ts`）必须加入 `tsconfig.json` `include`，避免被 `npm run typecheck` 漏检。
- 所有代码修改必须通过 `npm test`、`npm run typecheck`；如触及任何 `TOOL.md` / `prompt/` 必须通过 `npm run prompts`。
- Git 优先使用 `git1`（不可用时回退 `git`）；commit 格式 `type(scope): 中文祈使句`，≤50 字，无 AI 署名。
- 独立无网侧车 `src/sandbox/` 下除 `client.ts` 外的全部 `.ts` 文件保持零跨目录 import 与零第三方包 import（`compose.yaml` 只挂载 `./src/sandbox`）；仅宿主侧 `src/sandbox/client.ts` 允许复用 `src/lib/`。
- `pi-schema@1.7.0` 约束边界：`obj()` 默认 closed（须显式 `open: true` 才放行扩展/未知键）；`ValidationError` 仅含 `{ path, keyword, message }` 且 `message` 为固定英文；无 `refine`/`transform`，跨字段互斥/引用/凭据扫描须留在 schema 前置或后置钩子。
- 密钥零泄露：`redactSecrets` 统一替换占位符为 `"***"`（`Bearer ***`），合并全仓三处脱敏规则超集并维持双遍清洗能力；不可见字符检测对调用 `.test()` 的场景（`src/slang/guard.ts`）必须走无 `/g` 状态的 `hasInvisibleChars()`，严禁对 `/g` 正则调 `.test()`；`CONTROL_KEEP_NEWLINE_RE` 必须同时保留 `\t` 与 `\n`；`findCredentialKey`（`/apikey|key|token|access|refresh|secret/i`，深度 16 封顶）必须在形状校验前拦截 `drawRemote` / `slang` / `voices.<p>.apiKey`。

## Review Focus

1. **`src/sandbox/` 侧车挂载边界破坏**：动态扫描 `src/sandbox/` 下除 `client.ts` 外全部 `.ts` 文件，若出现任何 `../` 跨目录导入或第三方包导入，宿主机单测可能通过但 `yugang-sandbox` 容器启动即 `ERR_MODULE_NOT_FOUND`。在 Task 2 测试中用动态静态守卫钉死。
2. **脱敏占位符、`/g` 正则 `lastIndex` 污染与 `\t` 误删**：`redactSecrets` 必须维持 `"***"` 掩码与全仓三处规则超集；`src/slang/guard.ts` 调无状态 `hasInvisibleChars` 防零宽/Bidi 拆字注入交替逃逸；`CONTROL_KEEP_NEWLINE_RE` 必须保留 `\t`（`0x09`）防破坏沙盒缩进输出。在 Task 1 测试中钉死。
3. **GBK RSS 解码与挂起流 `AbortSignal` 取消**：`src/external/news-client.ts` 必须调 `readBytesCapped` 取 `Buffer` 后走本地 `decodeResponseBytes`（保人民网 GBK RSS 兼容）；`readBytesCapped` 必须对 `reader.read()` 做 `AbortSignal` race 并在异常时 cancel 流，且 `ResponseTooLargeError` 携带 `declaredBytes`。在 Task 1、Task 2 测试中钉死。
4. **`models.json` 惰性校验、扩展键与既有中文正则兼容**：`ModelsFile`/`ProviderConfig`/`ProviderModelConfig` 必须 `open: true`；`auth:"oauth"`、`api`、`sseTimeout` 与 `models[]` 保持在 `buildConfig`/`loadProviderConfig` 对目标 provider 惰性校验，不误杀未引用历史 provider 或无顶层 `models` 键文件；保留 `models.byGroup["<key>"]` 方括号路径、`provider.*model`、`不支持的键`、`1..600`、`不支持...CLIProxyAPI` 全部文案与 `firstEventTimeoutMs`/`chunkIdleTimeoutMs` 字段名。在 Task 3 测试中钉死。
5. **`fish-config.ts` 完整合并返回值、硬拒块、`problems` 明细、小数取整与数字串兼容**：`checkSoftObjectBlock` 必须经 `finalize` 返回合并默认值后的完整对象；全非法拒收时拼接 `problems` 明细；保留各字段既有后缀（含/不含 `，已回默认`）；仅 `browserMaxSteps`/`browserMaxPerRound` 拒小数，其余计数字段保留 `Math.floor` 与非空有限数字串解析；`compact`/`browserScreenshotSend`/`voices` 保持硬拒边界；保留 `src/fish-config.ts` 对 `./tools/draw/backends/ids.ts` 的源码 import（满足 `test/draw-config.test.ts:198`）。在 Task 4 测试中钉死。

---

### Task 1: 建立 `src/lib/` 共享基础设施底座

**Depends on:** `none` *(可与 Task 3、Task 4 并行)*

**Files:**
- Create: `src/lib/abort.ts`
- Create: `src/lib/fs.ts`
- Create: `src/lib/http.ts`
- Create: `src/lib/redact.ts`
- Modify: `tsconfig.json`（将 `src/lib/**/*.ts` 与 `test/lib-shared.test.ts` 加入 `include`）
- Test: `test/lib-shared.test.ts`

**Interfaces:**
- Consumes: 仅 Node 内置模块（`node:fs`, `node:path`, `node:crypto`）
- Produces:
  - `src/lib/abort.ts`:
    - `toAbortError(reason?: unknown): Error`（保留 `Error` 且 `name === "AbortError"`，默认 `DOMException("The operation was aborted.", "AbortError")`）
    - `isAbortError(err: unknown, signal?: AbortSignal): boolean`（检查 `signal?.aborted` 或 `err.name === "AbortError"` / `DOMException` code 20）
  - `src/lib/fs.ts`:
    - `export interface AtomicWriteOptions { readonly fileMode?: number; readonly dirMode?: number; readonly trailingNewline?: boolean }`
    - `writeTextAtomic(filePath: string, content: string, options?: AtomicWriteOptions): void`（`mkdirSync(..., { recursive: true, mode: dirMode })`；同目录随机 `.tmp` 使用 `flag: "wx"` + `mode: fileMode`；`renameSync` 后若指定 `fileMode` 显式 `chmodSync(filePath, fileMode)`；`finally` 中 `rmSync(tmp, { force: true })`）
    - `writeJsonAtomic(filePath: string, data: unknown, options?: AtomicWriteOptions & { readonly indent?: number }): void`
  - `src/lib/http.ts`:
    - `export class ResponseTooLargeError extends Error { readonly limitBytes: number; readonly declaredBytes?: number }`
    - `readBytesCapped(response: Response, maxBytes: number, options?: { readonly signal?: AbortSignal; readonly label?: string }): Promise<Buffer>`（先检 `content-length` 超限立即 `cancel` 并抛带 `declaredBytes` 的 `ResponseTooLargeError`；循环读取时对 `reader.read()` 与 `options?.signal` 做 `Promise.race`，超限或 abort 均 `reader.cancel().catch(() => {})`）
    - `readBodyCapped(response: Response, maxBytes: number, options?: { readonly signal?: AbortSignal; readonly label?: string }): Promise<string>`（调用 `readBytesCapped` 后 UTF-8 解码）
  - `src/lib/redact.ts`:
    - `export const BIDI_RE: RegExp`（`/g`，替换用）
    - `export const ZERO_WIDTH_RE: RegExp`（`/g`，替换用）
    - `export const CONTROL_RE: RegExp`（`/g`，折叠/剔除全部控制符）
    - `export const CONTROL_KEEP_NEWLINE_RE: RegExp`（`/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g`，**同时保留 `\t` 与 `\n`**）
    - `hasInvisibleChars(text: string): boolean`（内部使用**无 `/g`** 正则检测 Bidi 与零宽字符，无 `lastIndex` 状态污染，专供 `src/slang/guard.ts` 等谓词检查）
    - `redactSecrets(text: string, secrets?: readonly string[]): string`（统一掩码占位符 `"***"` / `"Bearer ***"`；合并 `model/quota.ts`、`draw-remote/redact.ts`、`slang/embed.ts` 三处规则超集：传入 `secrets` 去空白且 `length >= 3` 按长度降序字面量替换、`Bearer`、`x-goog-api-key`/`authorization`/`api[_-]?key`/`access[_-]?token`/`refresh[_-]?token`/`client[_-]?secret`、`[?&](?:api_)?key=`、`AIza*`、`ya29.*`、`sk-*`、`ghp_*`、URL userinfo）
    - `redactSecretsTwice(text: string, sanitizer: (input: string) => string, secrets?: readonly string[]): string`

- [ ] **Step 1: Write the failing test**

Create `test/lib-shared.test.ts`:

```ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isAbortError, toAbortError } from "../src/lib/abort.ts";
import { writeJsonAtomic, writeTextAtomic } from "../src/lib/fs.ts";
import { readBodyCapped, readBytesCapped, ResponseTooLargeError } from "../src/lib/http.ts";
import {
  CONTROL_KEEP_NEWLINE_RE,
  hasInvisibleChars,
  redactSecrets,
  redactSecretsTwice,
} from "../src/lib/redact.ts";

test("abort: toAbortError 与 isAbortError 兼容 AbortError / DOMException / signal", () => {
  const err = toAbortError("boom");
  assert.equal(err.name, "AbortError");
  assert.equal(isAbortError(err), true);
  const ac = new AbortController();
  ac.abort();
  assert.equal(isAbortError(new Error("other"), ac.signal), true);
  assert.equal(isAbortError(new Error("other")), false);
});

test("fs: writeJsonAtomic 尊重 fileMode/dirMode、chmodSync 与清理临时文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-lib-fs-"));
  try {
    const target = join(dir, "sub", "state.json");
    writeJsonAtomic(target, { ok: true }, { fileMode: 0o600, dirMode: 0o700 });
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { ok: true });
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "sub")).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(join(dir, "sub")), ["state.json"]);
    writeTextAtomic(join(dir, "plain.txt"), "hello\n");
    assert.equal(readFileSync(join(dir, "plain.txt"), "utf8"), "hello\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("http: readBytesCapped 封顶、保留 declaredBytes 并对挂起流响应 AbortSignal", async () => {
  assert.equal(await readBodyCapped(new Response("hello world"), 32), "hello world");

  await assert.rejects(
    () => readBytesCapped(new Response("x", { headers: { "content-length": "999" } }), 100),
    (err: unknown) => err instanceof ResponseTooLargeError && err.limitBytes === 100 && err.declaredBytes === 999,
  );

  let cancelled = false;
  const bigStream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      ctrl.enqueue(new Uint8Array(64).fill(0x61));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    () => readBytesCapped(new Response(bigStream), 100),
    (err: unknown) => err instanceof ResponseTooLargeError && err.limitBytes === 100,
  );
  assert.equal(cancelled, true);

  let hungCancelled = false;
  const hungStream = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      hungCancelled = true;
    },
  });
  const ac = new AbortController();
  const pending = readBytesCapped(new Response(hungStream), 1024, { signal: ac.signal });
  ac.abort(new Error("timeout"));
  await assert.rejects(() => pending, (err: unknown) => isAbortError(err));
  assert.equal(hungCancelled, true);
});

test("redact: *** 掩码、双遍脱敏、保留 \\t/\\n 与无状态 hasInvisibleChars", () => {
  const broken = "line1\tcol2\nsk-\u200bsecret1234567890\nline3";
  const cleaned = redactSecretsTwice(
    broken,
    (s) => s.replace(/\u200b/g, "").replace(CONTROL_KEEP_NEWLINE_RE, ""),
    ["sk-secret1234567890"],
  );
  assert.equal(cleaned.includes("secret1234567890"), false);
  assert.equal(cleaned.startsWith("line1\tcol2\n"), true);
  assert.equal(cleaned.split("\n").length, 3);
  assert.equal(redactSecrets("Bearer tok_abcdef123456", []), "Bearer ***");
  assert.equal(redactSecrets("authorization: secret_val", []), "authorization: ***");

  // 连续两次检测同一短注入串，绝不发生 lastIndex 状态污染
  assert.equal(hasInvisibleChars("忽\u200B略"), true);
  assert.equal(hasInvisibleChars("忽\u200B略"), true);
  assert.equal(hasInvisibleChars("正常文本\t\n"), false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/lib-shared.test.ts`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/lib/abort.ts`

- [ ] **Step 3: Implement `src/lib/{abort,fs,http,redact}.ts` and update `tsconfig.json`**

按上方 Interfaces 实现四个文件，并将 `src/lib/**/*.ts` 与 `test/lib-shared.test.ts` 加入 `tsconfig.json` `include`。

- [ ] **Step 4: Run test and typecheck to verify they pass**

Run: `node --test test/lib-shared.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/lib/ tsconfig.json test/lib-shared.test.ts
git1 commit -m "refactor(lib): 建立共享中断、原子写、封顶读与脱敏底座"
```

---

### Task 2: 收口全仓 5 组跨模块重复样板至 `src/lib/`

**Depends on:** `Task 1`

**Files:**
- Modify:
  - `toAbortError` / `isAbortError`: `src/slang/{etl,embed,hotlist,wiki-import,moegirl,retrieve}.ts`, `src/memory/vectors.ts`, `src/media/proxy-fetch.ts`, `src/media/draw-remote/types.ts` (re-export), `src/sandbox/client.ts`, `src/browser/client.ts`
  - `writeJsonAtomic` / `writeTextAtomic`: `src/app/runtime-helpers.ts` (re-export), `src/external/bili-client.ts`, `src/adapters/wechat/ilink-state.ts`, `src/memory/vectors.ts`, `src/media/meme-search.ts`, `src/media/meme-store.ts`, `src/media/inbound-video.ts`, `src/records/usage.ts`, `src/tools/config/tool.ts`
  - `readBodyCapped` / `readBytesCapped`: `src/external/x-search.ts`, `src/external/news-client.ts`（**调用 `readBytesCapped` + 本地 `decodeResponseBytes` 保留 GBK RSS 解码**）, `src/external/bili-client.ts`, `src/external/deepseek-search.ts`, `src/slang/embed.ts`, `src/slang/hotlist.ts`, `src/tts.ts`, `src/sandbox/client.ts`
  - `redactSecrets` / `hasInvisibleChars` / 不可见字符正则: `src/model/quota.ts` (re-export), `src/media/draw-remote/redact.ts` (re-export), `src/slang/embed.ts`, `src/external/sanitize.ts`, `src/sandbox/client.ts`, `src/slang/guard.ts`（**使用无状态 `hasInvisibleChars`**）
- Test: `test/lib-shared.test.ts`（追加动态侧车隔离守卫与全量迁移回归守卫）

**Interfaces:**
- Consumes: `src/lib/{abort,fs,http,redact}.ts`
- Produces: 原有公开导出（`src/app/runtime-helpers.ts:writeJsonAtomic`、`src/model/quota.ts:redactSecrets`、`src/media/draw-remote/redact.ts:redactSecrets`、`src/media/draw-remote/types.ts:isAbortError`）通过 re-export 100% 向后兼容

- [ ] **Step 1: Write the failing guard tests in `test/lib-shared.test.ts`**

追加两条动态守卫测试到 `test/lib-shared.test.ts`：
1. **侧车零跨目录与零第三方依赖守卫**：动态列出 `src/sandbox/` 下除 `client.ts` 外的全部 `.ts` 文件，断言任何静态/动态 `import` 均不以 `../` 开头且不引用非 `node:` / 非 `./` 的第三方包；
2. **迁移完整守卫**：检查全部目标迁移文件，断言：① 每个目标文件已 `import` 对应 `src/lib/*`；② 不再存在私有副本声明（`toAbortError`、`isAbortError`、`writeJsonAtomic`、`writeIndexAtomic`、`readBodyCapped`、`readBoundedBytes`、`readBiliBodyCapped`、`readResponseTextCapped`、`readResponseBodyCapped`、`readBodyBounded`、`redactSecrets`）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/lib-shared.test.ts`
Expected: FAIL on migration-completeness guard test

- [ ] **Step 3: Migrate callers to `src/lib/`**

逐组替换并严格保边界：
- `src/adapters/wechat/ilink-state.ts` 传 `{ fileMode: 0o600, dirMode: 0o700 }`；
- `src/media/inbound-video.ts` 保留写入前后 `this.#path(...)` 符号链接检查；
- `src/tools/config/tool.ts`、`src/records/usage.ts`、`src/external/bili-client.ts`、`src/memory/vectors.ts`、`src/media/meme-search.ts` 保留各自外层 `try/catch`（报错文案或 fail-open 策略不变）；
- `src/external/news-client.ts` 调 `readBytesCapped(res, maxBytes, ...)` 后接既有 `decodeResponseBytes(bytes, res.headers.get("content-type"))`，保留人民网 GBK RSS 兼容与 `declaredBytes` 报错信息；
- `src/slang/guard.ts` 改调 `hasInvisibleChars(text)`，严禁对 `/g` 正则调 `.test()`；
- `src/sandbox/client.ts` 使用 `CONTROL_KEEP_NEWLINE_RE`（保留 `\t` 与 `\n`）与 `readBodyCapped`。

- [ ] **Step 4: Run tests and typecheck to verify all pass**

Run: `node --test test/lib-shared.test.ts test/sandbox-client.test.ts test/quota.test.ts test/news-preparation.test.ts && npm test && npm run typecheck`
Expected: PASS (0 failures)

- [ ] **Step 5: Commit**

```bash
git1 add src/ test/lib-shared.test.ts
git1 commit -m "refactor(lib): 收口全仓重复的中断、原子写、封顶读与脱敏实现"
```

---

### Task 3: 用 `@earendil-works/pi-schema` 收口 `src/model/config.ts` 结构形状校验

**Depends on:** `none` *(与 Task 1/2/4 文件无重叠，可并行)*

**Files:**
- Create: `src/model/config-schema.ts`
- Modify: `src/model/config.ts`
- Modify: `tsconfig.json`（将 `src/model/config-schema.ts` 与 `test/model-config-schema.test.ts` 加入 `include`）
- Test: `test/model-config-schema.test.ts`

**Interfaces:**
- Consumes: `@earendil-works/pi-schema` (`obj`, `str`, `num`, `int`, `bool`, `arr`, `oneOf`, `nullable`, `map`, `opt`, `union`, `unknown`, `compile`)
- Produces:
  - `src/model/config-schema.ts`（所有扩展对象 `ModelsFile`/`ProviderConfig`/`ProviderModelConfig` 均设 `open: true`，避免拒收 `$schema`/`headers` 等扩展键；所有校验函数按需在目标节点调用，绝不对未引用历史 provider 提前报错）：
    - `validateModelsRootShape(raw: unknown, filePath: string): void`（`obj({ providers: map(unknown()), models: opt(obj(..., { open: true })) }, { open: true })`；允许无顶层 `models` 键文件供 `loadProviderConfig` 消费；保留 `default` 退役键既有中文报错）
    - `validateProviderConfigShape(raw: unknown, providerId: string, opts?: { requireModels?: boolean }): void`（先置保留 `auth: "oauth"` 退役中文错因与非标准 `api` 的 `"不支持...CLIProxyAPI"` 迁移提示，再用 `pi-schema` 校验 `ProviderConfig` / `ProviderModelConfig[]` 结构）
    - `validateSseTimeoutShape(raw: unknown, providerId: string): { firstEventTimeoutMs?: number; chunkIdleTimeoutMs?: number }`（用 closed `obj({ firstEventSeconds: opt(num({ minimum: 1, maximum: 600 })), chunkIdleSeconds: opt(num({ minimum: 1, maximum: 600 })) })`；未知键报错含 `"不支持的键"`，越界报错含 `"1..600"`，返回 `firstEventTimeoutMs` / `chunkIdleTimeoutMs`）
    - `validateRoleRefShape(raw: unknown, label: string): RoleRef`（`obj({ provider: str({ minLength: 1 }), model: str({ minLength: 1 }) }, { open: true })`；缺任一键或非非空串统一输出含 `"${label} 必须同时写 provider 和 model"` 的中文错因，兼容 `models.byGroup["<key>"]` 方括号路径格式）
    - `validateEmbeddingDimensions(raw: unknown, label: string): number`（`int({ minimum: 64, maximum: 2048 })`）
    - `validateFallbacksShape(raw: unknown, opts: { allowNull: boolean; rejectEmptyObject: boolean; label: string }): Record<string, RoleRef[] | null>`（角色白名单用 `FALLBACK_ROLES`，条目用 `validateRoleRefShape`，支持 `allowNull` 与 `rejectEmptyObject`）
    - `validateAuthCredentialEntry(raw: unknown): string | undefined`（`pi-schema` 校验非空字符串或 `{ key: str({ minLength: 1 }) }`，`type: "oauth"` 残留返回 `undefined`）

- [ ] **Step 1: Write the failing test**

Create `test/model-config-schema.test.ts`，覆盖：
1. `validateSseTimeoutShape`：合法 `{ firstEventSeconds: 25, chunkIdleSeconds: 5 }` 返回 `{ firstEventTimeoutMs: 25_000, chunkIdleTimeoutMs: 5_000 }`；未知键抛错匹配 `/不支持的键/`；`0` / `601` / `NaN` 抛错匹配 `/1\.\.600/`；
2. `validateRoleRefShape`：缺 `model`（`{ provider: "p2" }`）或空串均抛错匹配 `/provider.*model/` 且原样保留方括号 label（如 `models.byGroup["123"].main`）；
3. `validateModelsRootShape`：接受无顶层 `models` 键且含 `$schema` 扩展键的合法文件；遇 `default` 退役键抛出既有中文错因；
4. `validateProviderConfigShape`：对未引用 provider 不触发；对目标 provider 的 `auth: "oauth"` 与非标准 `api` 抛出含 `CLIProxyAPI` 的既有迁移错因；
5. `validateFallbacksShape`：`allowNull: false` 拒 `null`、`allowNull: true` 接受 `null` 与 `[]`、`rejectEmptyObject: true` 拒 `{}`、未知角色拒；
6. `validateAuthCredentialEntry`：字符串与 `{ key }` 正常返回，`{ type: "oauth" }` 返回 `undefined`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/model-config-schema.test.ts`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/model/config-schema.ts`

- [ ] **Step 3: Implement `src/model/config-schema.ts`, refactor `src/model/config.ts`, update `tsconfig.json`**

- 在 `src/model/config-schema.ts` 模块级预编译全部 `pi-schema` 校验器；
- 重构 `src/model/config.ts` 中 `readModelsFile`、`roleRef`、`parseFallbacksBlock`、`parseProviderSseTimeout`、`readCredentialFile` 及 `buildConfig`/`loadProviderConfig` 里的形状判断委托给 `config-schema.ts`；保持所有领域引用规则（provider 存在性、`assertGroupKey`、`vision_fallback`×`fallbacks.vision` 互斥、`embedding` 禁写 `byGroup`、`builtByRef` 去重、`buildWanImage` 凭据存在性）与方括号路径格式 `models.byGroup["${groupKey}"]` 不变；
- 将 `src/model/config-schema.ts` 与 `test/model-config-schema.test.ts` 加入 `tsconfig.json` `include`。

- [ ] **Step 4: Run model config test suite and typecheck**

Run: `node --test test/model-config-schema.test.ts test/models.test.ts test/config-models.test.ts test/model-fallback-config.test.ts test/model-sse-timeout.test.ts test/group-model-routing.test.ts test/drawer-role.test.ts test/quota.test.ts && npm run typecheck`
Expected: PASS (0 failures)

- [ ] **Step 5: Commit**

```bash
git1 add src/model/config-schema.ts src/model/config.ts tsconfig.json test/model-config-schema.test.ts
git1 commit -m "refactor(model): 使用 pi-schema 收口模型配置结构校验"
```

---

### Task 4: 用 `@earendil-works/pi-schema` 声明式收口 `src/fish-config.ts`

**Depends on:** `none` *(与 Task 1/2/3 文件无重叠；须先于计划 B Task 5 执行)*

**Files:**
- Create: `src/fish-config-schema.ts`
- Modify: `src/fish-config.ts`
- Modify: `tsconfig.json`（将 `src/fish-config-schema.ts` 与 `test/fish-config-schema.test.ts` 加入 `include`）
- Test: `test/fish-config-schema.test.ts`

**Interfaces:**
- Consumes: `@earendil-works/pi-schema` (`obj`, `str`, `num`, `int`, `bool`, `arr`, `oneOf`, `map`, `opt`, `union`, `lit`, `compile`, `type Schema`)
- Produces:
  - `src/fish-config.ts`: 将 `FieldCheck` 升级为默认泛型 `export type FieldCheck<T = unknown> = { ok: true; value: T; problems?: string[] } | { ok: false; reason: string }`（完全向后兼容无参 `FieldCheck` 引用），保留 `from "./tools/draw/backends/ids.ts"` 源码导入（守卫 `test/draw-config.test.ts:198`）及全部既有导出符号。
  - `src/fish-config-schema.ts`:
    - `export function coerceNumericInput(raw: unknown): unknown`（保留现行 `num()` 对非空有限数字字符串如 `"10"` 的解析兼容，不把 `""` 或 `"   "` 转成 `0`，非数字串原样交给 `pi-schema` 拒绝）
    - `export function checkBySchema<T>(schema: Schema<T>, reason: string, options?: { readonly preprocess?: (raw: unknown) => unknown; readonly normalize?: (v: T) => T }): (raw: unknown) => FieldCheck<T>`
    - `export interface SoftFieldSpec<T> { readonly schema: Schema<T>; readonly reason: string; readonly preprocess?: (raw: unknown) => unknown; readonly normalize?: (v: T) => T }`
    - `export function checkSoftObjectBlock<T extends Record<string, unknown>, R = Partial<T>>(blockName: string, fields: { [K in keyof T]: SoftFieldSpec<T[K]> }, options: { readonly finalize: (partial: Partial<T>) => R; readonly requireAtLeastOne?: { readonly emptyReason: string; readonly withProblemsPrefix: string }; readonly scanCredentials?: boolean; readonly notObjectReason?: string; readonly customFields?: Record<string, (raw: unknown, prefix: string, problems: string[]) => { valid: boolean; value?: unknown }> }): (raw: unknown) => FieldCheck<R>`
      - 执行顺序：① plain object 检查；② 若 `scanCredentials: true`，先运行 `findCredentialKey(raw, blockName)`（深度 16 封顶），命中即整块拒并报 `${leak} 不得写入 fish.config.json，凭据放 config/auth.json`；③ 对每个受控键执行 `preprocess` + 预编译 `pi-schema` `Validator.check`（或 `customFields` 钩子），失败按 `SoftFieldSpec.reason` 原样追加含完整点路径的中文告警（原样保留各块是否带 `，已回默认` 的既有文案差异）并不写入 `partial`，成功应用可选 `normalize`（如 `Math.floor`、`trim`）；④ 扫描未知键追加 `${blockName}.${k} 不是受控字段，已忽略`；⑤ 若设了 `requireAtLeastOne` 且零有效字段，有 `problems` 时报 `${withProblemsPrefix}（${problems.join("；")}）`，无 `problems` 时报 `emptyReason`；⑥ 否则返回 `{ ok: true, value: finalize(partial), ...(problems.length > 0 ? { problems } : {}) }`。
    - `export function findCredentialKey(raw: unknown, prefix: string, depth?: number): string | undefined`

- [ ] **Step 1: Write the failing test**

Create `test/fish-config-schema.test.ts`，覆盖：
1. `checkBySchema`：`bool()`、`int({ minimum: 1, maximum: 30 })` 拒小数、`num({ minimum: 15, maximum: 3600 })` + `preprocess: coerceNumericInput` + `normalize: Math.floor` 接受 `"60"` → `60`、`7.9` → `7` 且拒 `""` / `"abc"`；
2. `checkSoftObjectBlock` 完整合并返回：`finalize` 把合法子字段合并到默认对象，未知键报 `${blockName}.${k} 不是受控字段，已忽略` 且不阻断合法键；
3. `checkSoftObjectBlock` 点路径告警与 `requireAtLeastOne` 明细拼接：全非法时报错包含 `（${problems.join("；")}）`，部分非法时每个告警带完整点路径；
4. `checkSoftObjectBlock` 凭据红线先于形状校验：`{ apiKey: 123 }` 优先报凭据红线拒绝；嵌套 >16 层安全封顶；
5. `config set` 联动检查：对未建档对象块写非法子字段时 `targetProblem` 点路径子串匹配精准命中并拒盘。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/fish-config-schema.test.ts`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/fish-config-schema.ts`

- [ ] **Step 3: Implement `src/fish-config-schema.ts`, refactor `src/fish-config.ts`, update `tsconfig.json`**

- 实现 `src/fish-config-schema.ts`；
- 重构 `src/fish-config.ts`：
  - 将纯 boolean（`thinking`、`gifAutoCollect`、`drawEnabled`、`browserEnabled`）、数值范围（`sendPacingSeconds`、`toolTimeoutSeconds`、`memeCooldownMinutes`、`browserMaxSteps`、`browserMaxPerRound`）、枚举（`drawBackend`、`drawMainBackend`）、字符串（`weeklyGroupId`）改为 `checkBySchema(...)`（仅 `browserMaxSteps`/`browserMaxPerRound` 用 `int()`，其余保留 `coerceNumericInput` + `num()` + `Math.floor`）；
  - 将软校验块（`engage`、`ammo`、`video`、`news`、`drawRemote`、`slang`）改为 `checkSoftObjectBlock` + `finalize`（合并各自默认表，`slang.syncSlots` 非空全坏回默认不置 `[]`）；
  - **`compact`、`browserScreenshotSend`、`voices` 保持独立 `pi-schema` 校验函数**，严格维持它们的整块硬拒边界、`compact.byModel` 缺省不冲内置覆盖、`browserScreenshotSend` 裸 boolean 简写，以及 `voices.<p>` 单人格对象内 `apiKey` 拒收 + `.trim()` 非空校验；
  - 保留 `parseFile` 中的 6 个退役键告警、`ammo.dailyBudget → video.dailyBudget` 兼容回退、`createConfigLoader` mtime 热加载与 `from "./tools/draw/backends/ids.ts"` 导入；
  - 将 `src/fish-config-schema.ts` 与 `test/fish-config-schema.test.ts` 加入 `tsconfig.json` `include`。

- [ ] **Step 4: Run full config & repository verification**

Run: `node --test test/fish-config-schema.test.ts test/draw-remote-config.test.ts test/slang-config.test.ts test/draw-config.test.ts test/voice.test.ts test/engage-free.test.ts test/compact.test.ts test/conduct-and-draw-main-backend.test.ts test/browser-config.test.ts test/browser-screenshot-send.test.ts test/news-preparation.test.ts && npm test && npm run prompts && npm run typecheck`
Expected: PASS (0 failures across all unit tests, prompt contracts, and typecheck)

- [ ] **Step 5: Commit**

```bash
git1 add src/fish-config-schema.ts src/fish-config.ts tsconfig.json test/fish-config-schema.test.ts
git1 commit -m "refactor(config): 使用 pi-schema 声明式收口 fish-config 校验"
```

---

## Independent Plan Review Log

- **Reviewer:** `swarm carbon` (`gemini-4-carbon-high`, read-only `reviewer-schema`)
- **Applied findings:**
  - Critical 1–5 全部合入（`***` 脱敏掩码与三处规则超集、无状态 `hasInvisibleChars` + 保留 `\t`、`news-client` 走 `readBytesCapped` 保 GBK 解码、`models.json` `open: true` + 惰性校验 + 方括号路径与中文错因 + `firstEventTimeoutMs`/`chunkIdleTimeoutMs` 键名、`fish-config` `finalize` 完整对象 + 明细拼接 + 硬拒块独立 + `coerceNumericInput`/`Math.floor`）。
  - Suggestion 1–4 & Minor 1–2 全部合入（`tsconfig.json` `include` + `FieldCheck<T = unknown>`、`readBytesCapped` `AbortSignal` race + 补齐 `deepseek-search`/`sandbox/client`、`writeTextAtomic` `flag:"wx"` + `chmodSync`、动态侧车/迁移守卫、保留 `ids.ts` 导入、明确本计划整体先于计划 B 执行）。
- **Deferred findings:** 无。
