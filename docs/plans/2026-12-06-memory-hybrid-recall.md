# 长期记忆路线 B（规则 + 语义向量混合召回）Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为鱼缸长期记忆的轮内动态召回（`[记忆参考]`）接入「规则 + 语义向量」混合检索，复用现有 `EmbeddingClient`，并补齐自由拍（ambient）入口与整批消息查询口径，同时保持头部前缀缓存冻结、低延迟 fail-open 与三重防污染边界不变。

**Architecture:** 在 `DATA_HOME` 下新增独立向量缓存文件 `memory-vectors.json`（与 `var/fish.db` 物理隔离，按内容寻址键 `${kind}:${sha256(text).slice(0,24)}` 增量维护，仅在有新增/重建/淘汰时原子落盘）；热路径仅消费已缓存条目向量 + 单次 query 向量（短超时 `1500ms`，缺失条目后台 fire-and-forget 预热，绝不阻塞回复）；新增 `src/memory/recall.ts` 与 `src/memory/render.ts` 共享同一套规则渲染核心，输出顺序为「在场人物 → 群里的说法 → 你还记得 → 提到的其他人（独立小节，≤2 人）」，确保词面命中永不被缺席语义人物挤掉；自由拍采用紧凑 `ambient` 模式（仅召回 `lore`/`cards`/提及人物，不重复刷在场发言者画像，预算 350 字）防止同页上下文膨胀。

**Tech Stack:** TypeScript (Node native ESM), `node:test`, `node:crypto`, `src/slang/embed.ts` (`EmbeddingClient`).

**Spec:** 本会话已确认设计（路线 B：规则 + 语义向量混合召回；保留头部冻结快照 + 尾部 `[记忆参考]` 硬预算 + 换页三重排除）。

## Global Constraints

- **路径唯一派生**：`MEMORY_VECTORS_PATH` 必须从 `src/paths.ts` 的 `DATA_HOME` 派生（`join(DATA_HOME, "memory-vectors.json")`，不新增环境变量以免污染 `.env.example`），严禁在 `src/` 或 `scripts/` 中各自拼相对路径。
- **物理隔离 `var/fish.db`**：向量缓存独立落盘为 JSON 文件，绝不写入 `var/fish.db`，渲染与召回期对记忆 doc 严格只读（不改 `hits`、不写 `lastUsedAt`）。
- **前缀缓存与三重排除不退化**：不改动头部 `MemorySnapshotDoc` 冻结语义；`[记忆参考]` 仍以 `MEMORY_RECALL_PREFIX` 开头，所有文本经 `sectionSafe` 折叠 `\r\n\t` 防空行切裂；新增 `prompt/messages.md` 文案 key 后必跑 `npm run prompts`。
- **严格 Fail-Open 与短超时**：热路径单次 embedding 超时 `MEMORY_RECALL_EMBED_TIMEOUT_MS = 1500` ms（deadline 覆盖锁等待）；内部超时与上游异常一律静默降级为纯规则召回（仅调用方外部 `signal?.aborted === true` 时上抛 `AbortError`），并对故障打限频计数日志（不含记忆正文/密钥）。
- **入口/装配守卫**：`src/index.ts` 只做注册、`src/harness.ts` 只做装配；不新增 `fish.config.json` 受控字段，不引入新 npm 依赖；每个 Task 完成后跑对应单测，最终全量 `npm test && npm run prompts` 通过。

## Review Focus

1. **多会话同 subject 缓存键冲突与隐私隔离**：同一 `qq:1` 在不同群私有层事实不同，缓存键必须采用内容寻址 `${kind}:${sha256(embedText).slice(0,24)}`（而非 `person:<subject>`），彻底杜绝跨群交替覆盖（thrash）与私有信号串用。
2. **热路径零同步写盘阻塞与短超时收敛**：缓存命中绝不写盘（`touchedAt` 只留内存，仅新增向量/重建/超软上限淘汰时原子落盘）；缺失条目向量在预算外走后台 fire-and-forget 预热；热路径超时仅捕获内部 timeout 降级，不误把内部 timeout 当外部 abort 上抛。
3. **缺席人物不得挤掉词面 lore/cards 或错标「在场」**：提及/语义人物归入独立小节 `memory_mentioned_people_header`（排在 `lore`/`cards` 之后，最多 2 人），`trimLinesFromTail` 从后往前裁时优先保住「在场人物 > 词面说法 > 卡片 > 提到的其他人」；展示名取 `person.names.at(-1)`，无昵称直接跳过不暴露 `qq:`。
4. **单字昵称误报与失效事实污染**：提及匹配要求 `[...name.trim()].length >= 2` 且排除已在场人物；`fact.invalidAt !== undefined` 的失效事实绝不拼入人物向量文本。
5. **自由拍查询口径与上下文膨胀防护**：自由拍与 `@` 轮整批文本先过 `memoryTextOf` 并剥除 `[图片 ...]`/`[视频 ...]` 标记，取**尾部最近 800 码点**（避免 `embed.ts` 1000 码点截断掉最新消息）；自由拍采用 `mode: "ambient"`（不重复贴在场发言者画像、预算 350 字）并验证 `stripHostRecallTail` / `historyInputProjection` 剥离干净。

---

### Task 1: 路径派生与独立内容寻址向量缓存层（`src/paths.ts`, `src/memory/vectors.ts`）

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts:20-35`
- Create: `src/memory/vectors.ts`
- Test: `test/memory-vectors.test.ts`

**Interfaces:**
- Consumes: `EmbeddingClient`, `EmbeddingUnavailableError` from `../slang/embed.ts`; `MemoryState`, `MemoryPerson`, `MemoryLore`, `MemoryCard` from `./model.ts`; `DATA_HOME` from `../paths.ts`.
- Produces:
  - `MEMORY_VECTORS_PATH: string` in `src/paths.ts`（`join(DATA_HOME, "memory-vectors.json")`）
  - `MEMORY_RECALL_EMBED_TIMEOUT_MS = 1500`
  - `MEMORY_VECTOR_CACHE_MAX_ITEMS = 4000`
  - `export interface MemoryVectorSnapshot { readonly people: ReadonlyMap<string, readonly number[]>; readonly lore: ReadonlyMap<string, readonly number[]>; readonly cards: ReadonlyMap<string, readonly number[]>; }`
  - `export function memoryContentKey(kind: "person" | "lore" | "card", embedText: string): string`（返回 `${kind}:${sha256(embedText).slice(0, 24)}`）
  - `export function buildPersonEmbedText(person: MemoryPerson): string`
  - `export function buildLoreEmbedText(item: MemoryLore): string`
  - `export function buildCardEmbedText(card: MemoryCard): string`
  - `export function cosineDot(a: Float32Array, b: readonly number[]): number`
  - `export async function readOrWarmMemoryVectors(options: { cachePath: string; state: MemoryState; embedder: EmbeddingClient; signal?: AbortSignal; timeoutMs?: number; awaitWarm?: boolean }): Promise<MemoryVectorSnapshot>`
  - `export async function embedRecallQuery(text: string, embedder: EmbeddingClient, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<Float32Array | undefined>`
  - `export function resetMemoryVectorCacheForTest(): void`（仅从 `src/memory/vectors.ts` 导出，不进 `src/memory/index.ts` 生产 barrel）

- [ ] **Step 1: Write the failing tests in `test/memory-vectors.test.ts`**

```ts
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPersonEmbedText,
  embedRecallQuery,
  memoryContentKey,
  readOrWarmMemoryVectors,
  resetMemoryVectorCacheForTest,
} from "../src/memory/vectors.ts";
import { emptyMemory, type MemoryState } from "../src/memory/model.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";

function fakeEmbedder(calls: string[][], opts?: { fail?: boolean; delayMs?: number }): EmbeddingClient {
  return {
    modelId: "test-emb-v1",
    dimensions: 3,
    async embedTexts(texts, signal) {
      calls.push([...texts]);
      if (opts?.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, opts.delayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
      }
      if (opts?.fail) throw new Error("upstream boom");
      return texts.map((t) => new Float32Array([1, (t.length % 7) / 10, 0]));
    },
    async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
  };
}

test("内容寻址缓存：同 subject 不同私有事实交替调用不互删不 thrash，纯命中零写盘", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-vec-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const calls: string[][] = [];
    const embedder = fakeEmbedder(calls);

    const stateA: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["钻井"], text: "岚月挖煤梗", kind: "meme", at: 100, hits: 1 }],
      people: {
        "qq:1": {
          subject: "qq:1",
          names: ["岚月"],
          facts: [
            { id: "f-1", subject: "qq:1", text: "群A的钻井事实", at: 100, source: "stated", hits: 0 },
            { id: "f-old", subject: "qq:1", text: "已失效旧事实", at: 50, invalidAt: 90, source: "stated", hits: 0 },
          ],
          catchphrases: [],
          updatedAt: 100,
        },
      },
    };
    const stateB: MemoryState = {
      ...emptyMemory(),
      people: {
        "qq:1": {
          subject: "qq:1",
          names: ["岚月"],
          facts: [{ id: "f-2", subject: "qq:1", text: "群B的美股事实", at: 200, source: "stated", hits: 0 }],
          catchphrases: [],
          updatedAt: 200,
        },
      },
    };

    // Review Focus #4: 失效事实不进向量文本
    assert.equal(buildPersonEmbedText(stateA.people["qq:1"]!).includes("已失效旧事实"), false);

    const snapA1 = await readOrWarmMemoryVectors({ cachePath, state: stateA, embedder, awaitWarm: true });
    assert.equal(snapA1.people.has("qq:1"), true);
    assert.equal(snapA1.lore.has("l-1"), true);
    assert.equal(calls.length, 1);

    const snapB1 = await readOrWarmMemoryVectors({ cachePath, state: stateB, embedder, awaitWarm: true });
    assert.equal(snapB1.people.has("qq:1"), true);
    assert.equal(calls.length, 2);
    // Review Focus #1: 两个不同私有事实的向量不同，且互不覆盖
    assert.notDeepEqual(snapA1.people.get("qq:1"), snapB1.people.get("qq:1"));

    const mtimeBefore = statSync(cachePath).mtimeMs;
    // 交替再读 A 和 B：全部命中缓存，calls 不再增长，且零磁盘写盘
    const snapA2 = await readOrWarmMemoryVectors({ cachePath, state: stateA, embedder, awaitWarm: true });
    const snapB2 = await readOrWarmMemoryVectors({ cachePath, state: stateB, embedder, awaitWarm: true });
    assert.equal(calls.length, 2);
    assert.deepEqual(snapA2.people.get("qq:1"), snapA1.people.get("qq:1"));
    assert.deepEqual(snapB2.people.get("qq:1"), snapB1.people.get("qq:1"));
    assert.equal(statSync(cachePath).mtimeMs, mtimeBefore);

    const persisted = JSON.parse(readFileSync(cachePath, "utf8")) as { items: Record<string, unknown> };
    assert.ok(persisted.items[memoryContentKey("person", buildPersonEmbedText(stateA.people["qq:1"]!))]);
    assert.ok(persisted.items[memoryContentKey("person", buildPersonEmbedText(stateB.people["qq:1"]!))]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内部超时与上游异常 fail-open（不抛 AbortError），外部 abort 原样上抛，损坏缓存自动重建", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-vec-err-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    writeFileSync(cachePath, "{broken json");
    const state: MemoryState = {
      ...emptyMemory(),
      lore: [{ id: "l-1", keys: ["测试"], text: "正文", kind: "word", at: 100, hits: 0 }],
    };

    // Review Focus #2: 内部超时不抛异常，返回 undefined / 空快照
    const slow = fakeEmbedder([], { delayMs: 200 });
    assert.equal(await embedRecallQuery("测试查询", slow, { timeoutMs: 30 }), undefined);
    const slowSnap = await readOrWarmMemoryVectors({ cachePath, state, embedder: slow, timeoutMs: 30, awaitWarm: true });
    assert.equal(slowSnap.lore.size, 0);

    // 外部 abort 上抛 AbortError
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => embedRecallQuery("测试查询", slow, { signal: ac.signal }), { name: "AbortError" });

    // 上游异常 fail-open
    const broken = fakeEmbedder([], { fail: true });
    assert.equal(await embedRecallQuery("测试查询", broken), undefined);

    // 损坏缓存后正常 embedder 自动重建
    const ok = fakeEmbedder([]);
    const recovered = await readOrWarmMemoryVectors({ cachePath, state, embedder: ok, awaitWarm: true });
    assert.equal(recovered.lore.has("l-1"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-vectors.test.ts`
Expected: FAIL with module not found (`../src/memory/vectors.ts`).

- [ ] **Step 3: Add `MEMORY_VECTORS_PATH` in `src/paths.ts` and implement `src/memory/vectors.ts`**

1. 在 `src/paths.ts` 的 `SLANG_SYNC_LOG_PATH` 后新增：
   ```ts
   /** 长期记忆语义向量缓存（与 fish.db 物理隔离，按内容哈希增量维护）。 */
   export const MEMORY_VECTORS_PATH = join(DATA_HOME, "memory-vectors.json");
   ```
2. 创建 `src/memory/vectors.ts`：
   - 缓存文件结构：`{ version: 1, modelId: string, dimensions: number, items: Record<string, number[]> }`（键为 `memoryContentKey(kind, embedText)` = `${kind}:${sha256(embedText).slice(0, 24)}`，值直接存 6 位小数 rounded 向量数组；`touchedAt` 仅存内存 `Map<string, number>`，**纯命中零写盘**）。
   - `buildPersonEmbedText(person)` 仅拼接 `person.names`、`fact.invalidAt === undefined` 的 `fact.text`、`person.style`、`person.catchphrases`；全空返回 `""`（跳过索引）。
   - `readOrWarmMemoryVectors`：
     - 先同步读取内存/磁盘缓存（`modelId` 或 `dimensions` 变更则清空重建），收集当前 `state` 已命中的向量立即构建 `MemoryVectorSnapshot`；
     - 对缺失条目，若 `awaitWarm === true`（用于测试）则等待补算完成后重读快照；默认热路径 `awaitWarm = false` 时，在 `withVectorLock(rootKey, ...)` 中以 **fire-and-forget 后台补算**（批大小 10，独立 10s 后台超时，补完且有新增条目或超 `MEMORY_VECTOR_CACHE_MAX_ITEMS = 4000` 裁剪时才原子落盘），热路径不阻塞等待缺失条目 embed！
   - `embedRecallQuery`：用独立 `AbortController` 组合外部 `signal` 与内部 `timeoutMs`（默认 `MEMORY_RECALL_EMBED_TIMEOUT_MS = 1500`）；`catch` 中**仅检查外部 `signal?.aborted === true`** 才重新抛出 `AbortError`，其余（含内部超时与 `EmbeddingUnavailableError`）一律限频打一条计数日志（不含记忆正文/密钥，每 10 分钟每原因最多 1 条）并返回 `undefined`。
   - `resetMemoryVectorCacheForTest()` 清空内存缓存 Map、内存 `touchedAt` Map、锁 Map 与限频日志状态。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/memory-vectors.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/paths.ts src/memory/vectors.ts test/memory-vectors.test.ts
git1 commit -m "feat(memory): 新增长期记忆独立内容寻址向量缓存层"
```

---

### Task 2: 规则 + 语义混合召回模块与纯函数口径（`prompt/messages.md`, `src/memory/scope.ts`, `src/memory/render.ts`, `src/memory/recall.ts`, `src/memory/index.ts`）

**Depends on:** `Task 1`

**Files:**
- Modify: `prompt/messages.md`（新增 `memory_mentioned_people_header`）
- Modify: `src/memory/scope.ts`（新增 `buildBurstRecallText`、`buildShardRecallScope` 纯函数）
- Modify: `src/memory/render.ts`（抽共用块渲染核心供 `renderDynamicMemoryHint` 与 `recallDynamicMemoryHint` 同源复用，不改 `renderDynamicMemoryHint` 签名与行为）
- Create: `src/memory/recall.ts`
- Modify: `src/memory/index.ts`
- Test: `test/memory-recall.test.ts`

**Interfaces:**
- Consumes: `readOrWarmMemoryVectors`, `embedRecallQuery`, `cosineDot` from `./vectors.ts`; `MemoryState`, `MEMORY_CAPS` from `./model.ts`; `RoundScope` from `./scope.ts`.
- Produces:
  - `prompt/messages.md` key: `memory_mentioned_people_header`（文案：`【提到的其他人】`）
  - `src/memory/scope.ts`:
    - `MEMORY_RECALL_QUERY_TAIL_CHARS = 800`
    - `export function stripMediaMarkersForRecall(text: string): string`
    - `export function buildRecallQueryText(parts: readonly (string | undefined)[]): string`（过滤空段、剥 `[图片 ...]`/`[视频 ...]`、拼接后保留**尾部最近 800 码点**）
    - `export function buildShardRecallScope(items: readonly { userId: number; nickname: string; text: string; quoted?: { text?: string } }[], cleanText: (raw: string) => string): RoundScope`（倒序去重取 ≤5 speakers + `buildRecallQueryText`）
  - `src/memory/recall.ts`:
    - `MEMORY_PERSON_SEMANTIC_THRESHOLD = 0.58`
    - `MEMORY_LORE_SEMANTIC_THRESHOLD = 0.56`
    - `MEMORY_CARD_SEMANTIC_THRESHOLD = 0.54`
    - `MEMORY_MENTION_NAME_MIN_CHARS = 2`
    - `MEMORY_MENTIONED_PEOPLE_CAP = 2`
    - `MEMORY_AMBIENT_RENDER_CHARS = 350`
    - `export interface HybridRecallOptions { embedder?: EmbeddingClient; cachePath?: string; mode?: "answer" | "ambient"; signal?: AbortSignal; timeoutMs?: number; awaitWarm?: boolean }`
    - `export async function recallDynamicMemoryHint(state: MemoryState, scope: RoundScope | undefined, messages: Record<string, string>, options?: HybridRecallOptions): Promise<string | undefined>`

- [ ] **Step 1: Write the failing tests in `test/memory-recall.test.ts`**

```ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { recallDynamicMemoryHint } from "../src/memory/recall.ts";
import { buildRecallQueryText, buildShardRecallScope } from "../src/memory/scope.ts";
import { resetMemoryVectorCacheForTest } from "../src/memory/vectors.ts";
import { emptyMemory, type MemoryState } from "../src/memory/model.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";

const MESSAGES: Record<string, string> = {
  memory_recall_header: "[记忆参考] 以下仅供参考",
  memory_people_header: "【关于在场的人】",
  memory_mentioned_people_header: "【提到的其他人】",
  memory_lore_header: "【群里的说法】",
  memory_cards_header: "【你还记得】",
};

function makeVectorEmbedder(map: Record<string, number[]>, fail = false): EmbeddingClient {
  return {
    modelId: "stub-v1",
    dimensions: 3,
    async embedTexts(texts) {
      if (fail) throw new Error("embed down");
      return texts.map((t) => {
        for (const [kw, vec] of Object.entries(map)) {
          if (t.includes(kw)) return new Float32Array(vec);
        }
        return new Float32Array([0, 0, 1]);
      });
    },
    async probe() { return { ok: true, dimensions: 3, latencyMs: 1 }; },
  };
}

test("buildShardRecallScope 与 buildRecallQueryText：剥图标记、保留尾部 800 码点、speakers 倒序去重封顶 5 人", () => {
  const longOld = "旧".repeat(900);
  const query = buildRecallQueryText([longOld, "[图片 inbound/a.jpg] 最新聊到钻井"]);
  assert.equal(query.includes("最新聊到钻井"), true);
  assert.equal(query.includes("[图片"), false);
  assert.ok([...query].length <= 800);

  const items = [1, 2, 3, 4, 5, 6, 2].map((id) => ({
    userId: id,
    nickname: `人${id}`,
    text: `消息${id}`,
  }));
  const scope = buildShardRecallScope(items, (t) => t);
  assert.equal(scope.speakers.length, 5);
  assert.equal(scope.speakers[0]?.subject, "qq:2"); // 最新发言优先
  assert.equal(scope.speakers.some((s) => s.subject === "qq:1"), false);
});

test("提及人物归独立小节、取最新昵称、屏蔽单字昵称与无名人物", async () => {
  const state: MemoryState = {
    ...emptyMemory(),
    people: {
      "qq:1": {
        subject: "qq:1",
        names: ["旧名", "岚月"],
        facts: [{ id: "f-1", subject: "qq:1", text: "负责油田钻井", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
      "qq:2": {
        subject: "qq:2",
        names: ["一"],
        facts: [{ id: "f-2", subject: "qq:2", text: "单字昵称测试", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
      "qq:3": {
        subject: "qq:3",
        names: [],
        facts: [{ id: "f-3", subject: "qq:3", text: "无昵称人物", at: Date.UTC(2026, 10, 1), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 100,
      },
    },
  };

  const hint = await recallDynamicMemoryHint(
    state,
    { speakers: [{ subject: "qq:999", name: "路人" }], text: "聊一下旧名和岚月" },
    MESSAGES,
  );
  assert.ok(hint?.includes("【提到的其他人】"));
  assert.equal(hint?.includes("【关于在场的人】"), false);
  assert.equal(hint?.includes("- 岚月："), true); // Review Focus #3: 取 names.at(-1)
  assert.equal(hint?.includes("单字昵称测试"), false);
  assert.equal(hint?.includes("qq:3"), false);
});

test("混合召回：5 个高相似缺席人物不会挤掉词面 lore，低于阈值不召回，embed 失败 fail-open，ambient 模式不贴在场人物", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "mem-recall-"));
  try {
    const cachePath = join(dir, "memory-vectors.json");
    const people: MemoryState["people"] = {};
    for (let i = 1; i <= 5; i++) {
      people[`qq:${i}`] = {
        subject: `qq:${i}`,
        names: [`缺席人${i}`],
        facts: [{ id: `f-${i}`, subject: `qq:${i}`, text: `石油高相关事实${i}，补充长度凑预算测试`, at: Date.UTC(2026, 11, i), source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: i * 100,
      };
    }
    people["qq:999"] = {
      subject: "qq:999",
      names: ["在场路人"],
      facts: [{ id: "f-live", subject: "qq:999", text: "在场人物事实", at: Date.UTC(2026, 11, 5), source: "stated", hits: 1 }],
      catchphrases: [],
      updatedAt: 500,
    };

    const state: MemoryState = {
      ...emptyMemory(),
      people,
      lore: [
        { id: "l-exact", keys: ["月饼"], text: "字面命中说法", kind: "meme", at: 100, hits: 1 },
        { id: "l-sem", keys: ["钻井"], text: "石油勘探打井梗", kind: "meme", at: 200, hits: 0 },
        { id: "l-low", keys: ["无关"], text: "低相似度噪声", kind: "meme", at: 300, hits: 0 },
      ],
      cards: [
        { id: "c-sem", at: Date.UTC(2026, 10, 19), text: "测试AI生图数鸡蛋翻车", importance: 4, keys: ["鸡蛋"], subjects: ["qq:1"] },
      ],
    };

    const embedder = makeVectorEmbedder({
      "石油": [1, 0, 0],
      "钻井": [0.95, 0.31, 0],
      "数鸡蛋": [0.85, 0.52, 0],
      "无关": [0.1, 0.99, 0], // dot = 0.1 < 0.56，不召回
    });

    const hint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:999", name: "在场路人" }], text: "聊聊月饼和石油" },
      MESSAGES,
      { embedder, cachePath, awaitWarm: true },
    );
    assert.ok(hint);
    // Review Focus #3: 在场人物、词面 lore、语义 lore、语义 card 均保住，缺席人物最多 2 人且排在最后
    assert.equal(hint.includes("在场人物事实"), true);
    assert.equal(hint.includes("字面命中说法"), true);
    assert.equal(hint.includes("石油勘探打井梗"), true);
    assert.equal(hint.includes("测试AI生图数鸡蛋翻车"), true);
    assert.equal(hint.includes("低相似度噪声"), false);
    assert.ok(hint.indexOf("字面命中说法") < hint.indexOf("石油勘探打井梗"));
    assert.ok(hint.indexOf("字面命中说法") < (hint.includes("【提到的其他人】") ? hint.indexOf("【提到的其他人】") : Infinity));
    assert.ok(hint.split("\n").slice(1).join("\n").length <= 600);

    // Review Focus #5: ambient 模式不贴在场发言者画像，且预算 ≤ 350 字
    const ambientHint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:999", name: "在场路人" }], text: "聊聊月饼和石油" },
      MESSAGES,
      { embedder, cachePath, mode: "ambient", awaitWarm: true },
    );
    assert.ok(ambientHint);
    assert.equal(ambientHint.includes("在场人物事实"), false);
    assert.equal(ambientHint.includes("字面命中说法"), true);
    assert.ok(ambientHint.split("\n").slice(1).join("\n").length <= 350);

    // embed 抛错时 fail-open 仍返回词面命中
    const brokenHint = await recallDynamicMemoryHint(
      state,
      { speakers: [{ subject: "qq:999", name: "在场路人" }], text: "聊聊月饼" },
      MESSAGES,
      { embedder: makeVectorEmbedder({}, true), cachePath, awaitWarm: true },
    );
    assert.equal(brokenHint?.includes("字面命中说法"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-recall.test.ts`
Expected: FAIL with module not found (`../src/memory/recall.ts`).

- [ ] **Step 3: Update `prompt/messages.md`, `src/memory/scope.ts`, `src/memory/render.ts`, implement `src/memory/recall.ts` and export from `src/memory/index.ts`**

1. `prompt/messages.md`：在 `memory_people_header` 下方新增 `memory_mentioned_people_header`（文案：`【提到的其他人】`），并在 `src/memory/render.ts` 的 `dynamicHeaders` 集合中加入 `"memory_mentioned_people_header"`。
2. `src/memory/scope.ts`：实现 `stripMediaMarkersForRecall`、`buildRecallQueryText`（过滤空串、剥 `[图片 ...]`/`[视频 ...]`、拼装后保留**尾部最近 `MEMORY_RECALL_QUERY_TAIL_CHARS = 800` 码点**）与 `buildShardRecallScope`（从 `items` 倒序去重取最多 5 名发言者）。
3. `src/memory/render.ts`：抽取内部共享块渲染函数 `renderDynamicSectionFromSelection`（消费已选好的 `presentPeople` / `lore` / `cards` / `mentionedPeople` 与预算），使 `renderDynamicMemoryHint` 与 `recallDynamicMemoryHint` 共享同一套 `sectionSafe`、`personBlock`、`trimLinesFromTail` 实现，零逻辑分叉。
4. `src/memory/recall.ts`：
   - 块顺序严格固定为：**① 在场人物（`mode === "ambient"` 时跳过） → ② `lore`（词面在前 + 语义补位，≤5 条，≤200 字） → ③ `cards`（规则在前 + 语义补位，≤2 条，≤240 字） → ④ 提到的其他人（提及字面在前 + 语义补位，最多 `MEMORY_MENTIONED_PEOPLE_CAP = 2` 人，≤200 字，展示名取 `person.names.at(-1)`，无昵称直接跳过）**。
   - 提及字面匹配要求 `[...name.trim()].length >= MEMORY_MENTION_NAME_MIN_CHARS (2)` 且排除已在场 `presentSubjects`。
   - 仅当 `options?.embedder`、`options?.cachePath` 存在、`scope.text.trim().length >= 2` 且 `state` 非空时并发执行 `readOrWarmMemoryVectors` + `embedRecallQuery`；若 `queryVec` 为 `undefined` 则自动走纯规则结果。
   - 预算：`mode === "ambient"` 用 `MEMORY_AMBIENT_RENDER_CHARS = 350`，否则用 `MEMORY_CAPS.dynamicRenderChars = 600`。
5. `src/memory/index.ts`：导出 `recallDynamicMemoryHint`、`HybridRecallOptions`、`buildRecallQueryText`、`buildShardRecallScope`（不导出 `resetMemoryVectorCacheForTest` 或内部 render 辅助函数）。

- [ ] **Step 4: Run tests and prompt check**

Run: `node --test test/memory-recall.test.ts test/memory-partial.test.ts && npm run prompts`
Expected: PASS (all tests & prompt check pass).

- [ ] **Step 5: Commit**

```bash
git1 add prompt/messages.md src/memory/scope.ts src/memory/render.ts src/memory/recall.ts src/memory/index.ts test/memory-recall.test.ts
git1 commit -m "feat(memory): 实现规则与语义向量混合动态召回"
```

---

### Task 3: 装配层透传（`src/fish/types.ts`, `src/fish/memory-snapshot.ts`）

**Depends on:** `Task 2`

**Files:**
- Modify: `src/fish/types.ts:115-122, 205-212`
- Modify: `src/fish/memory-snapshot.ts:14-100`
- Test: `test/fish-assembly.test.ts`

**Interfaces:**
- Consumes: `recallDynamicMemoryHint` from `../memory/index.ts`; `MEMORY_VECTORS_PATH` from `../paths.ts`; `EmbeddingClient` from `../slang/embed.ts`.
- Produces:
  - `FishOptions.memoryEmbedder?: EmbeddingClient`
  - `FishOptions.memoryVectorsPath?: string`
  - `Fish.recallMemoryHint(conversationId: ConversationId, scope: RoundScope, options?: { mode?: "answer" | "ambient"; awaitWarm?: boolean }): Promise<string | undefined>`（保持向后兼容，第三参可选）

- [ ] **Step 1: Write the failing test in `test/fish-assembly.test.ts`**

在 `test/fish-assembly.test.ts` 末尾新增用例：
- 用 `openFish` 传入 `memoryEmbedder`（stub 映射 `"钻井"` / `"石油"` 为近似向量）与临时 `memoryVectorsPath`；
- 通过 `fish.approveMemory` 路径（或同文件已有记忆写入 helper）向某群私有层写入一条 `lore`（`keys: ["钻井"], text: "岚月挖煤梗"`）；
- 调用 `await fish.recallMemoryHint(conv.id, { speakers: [], text: "最近石油价格" }, { awaitWarm: true })`，断言返回 `[记忆参考]` 且包含 `"岚月挖煤梗"`；
- 再换一个抛错的 `memoryEmbedder`，用字面 `"钻井"` 调用 `recallMemoryHint`，断言 fail-open 仍召回 `"岚月挖煤梗"`，且已冻结的 `MemorySnapshotDoc` 不被刷新。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/fish-assembly.test.ts`
Expected: FAIL because `installMemorySnapshot` still calls synchronous `renderDynamicMemoryHint` without `memoryEmbedder`.

- [ ] **Step 3: Wire `memoryEmbedder`, `memoryVectorsPath`, and `mode` in `src/fish/types.ts` and `src/fish/memory-snapshot.ts`**

1. `src/fish/types.ts`：
   - 在 `FishOptions` 的 `memeEmbedder` 下方新增 `memoryEmbedder?: import("../slang/embed.ts").EmbeddingClient;` 与 `memoryVectorsPath?: string;`；
   - `Fish.recallMemoryHint` 新增可选第三参 `options?: { mode?: "answer" | "ambient"; awaitWarm?: boolean }`。
2. `src/fish/memory-snapshot.ts`：
   - `recallMemoryHint(conversationId, scope, recallOpts)` 调用 `recallDynamicMemoryHint(merged, scope, prompts.messages, { embedder: state.options.memoryEmbedder, cachePath: state.options.memoryVectorsPath ?? MEMORY_VECTORS_PATH, mode: recallOpts?.mode, awaitWarm: recallOpts?.awaitWarm })`。
   - 保持 `renderStableMemorySection`（头部冻结快照）与 `worker:*` fail-closed 行为不变。

- [ ] **Step 4: Run tests to verify it passes**

Run: `node --test test/fish-assembly.test.ts test/harness-assembly.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/fish/types.ts src/fish/memory-snapshot.ts test/fish-assembly.test.ts
git1 commit -m "feat(fish): 装配层透传长期记忆语义召回客户端"
```

---

### Task 4: 运行时接线补齐（`memoryEmbedder` 记账、整批查询口径、自由拍接入）

**Depends on:** `Task 3`

**Files:**
- Modify: `src/app/runtime.ts:80-100, 525-565, 1415-1445, 1555-1585, 2890-2910`
- Test: `test/round-image-strip.test.ts`（补充源码接线守卫：验证 `submitShardRound` 接入 `recallMemoryHint(..., { mode: "ambient" })` 且 `flushBurst` 使用 `buildRecallQueryText`）

**Interfaces:**
- Consumes: `MEMORY_VECTORS_PATH` from `../paths.ts`; `buildRecallQueryText`, `buildShardRecallScope` from `../memory/index.ts`; `FishOptions.memoryEmbedder` & `memoryVectorsPath`.
- Produces:
  - `src/app/runtime.ts` 内 `memoryEmbedder` + `appendMemoryEmbedUsage`（写入 `usage.append("system:memory-embed", ...)`，与 `system:slang-embed` / `system:meme-embed` 同口径）
  - `flushBurst` 使用 `buildRecallQueryText(burst.messages.flatMap(m => [rawMemoryText.get(m) ?? memoryTextOf(m.text), m.quoted?.text])) || memoryInbound.text`
  - `submitShardRound` 使用 `buildShardRecallScope(fresh, memoryTextOf)` 调用 `fish.recallMemoryHint(conv.id, shardScope, { mode: "ambient" })`，非空时插在 `slangHint` 之后、`image_look_hint` 之前

- [ ] **Step 1: Write the failing runtime wiring guard test in `test/round-image-strip.test.ts`**

在 `test/round-image-strip.test.ts`（现有 runtime 源码契约守卫位置）新增用例：读取 `src/app/runtime.ts` 源码，断言：
1. 存在 `system:memory-embed` 用量记账通道与 `memoryEmbedder` 传入 `openFish`；
2. `flushBurst` 使用 `buildRecallQueryText` 构造召回文本；
3. `submitShardRound` 调用 `buildShardRecallScope` 与 `fish.recallMemoryHint(conv.id, ..., { mode: "ambient" })`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/round-image-strip.test.ts`
Expected: FAIL because `src/app/runtime.ts` has not been wired yet.

- [ ] **Step 3: Wire `memoryEmbedder`, batch query text, and ambient shard recall in `src/app/runtime.ts`**

1. 导入 `MEMORY_VECTORS_PATH` from `../paths.ts` 与 `buildRecallQueryText`, `buildShardRecallScope` from `../memory/index.ts`。
2. 参照 `appendMemeEmbedUsage`（`src/app/runtime.ts:2896-2903`）新增 `appendMemoryEmbedUsage`（`usage.append("system:memory-embed", ...)`），创建 `memoryEmbedder` 并传入 `openFish({ ..., memoryEmbedder, memoryVectorsPath: MEMORY_VECTORS_PATH })`。
3. `flushBurst`（`src/app/runtime.ts:1430-1432`）：保持 `memoryInbound` 仅存锚点原话不变；用 `buildRecallQueryText` 聚合 `burst.messages` 原话 + `quoted?.text` 传给 `fish.recallMemoryHint(conv.id, { speakers, text: recallText })`。
4. `submitShardRound`（`src/app/runtime.ts:1566-1576`）：在 `slangHint` 之后调用 `const memoryHint = await fish.recallMemoryHint(conv.id, buildShardRecallScope(fresh, memoryTextOf), { mode: "ambient" });`，非空时 `sections.push(memoryHint)`（保证顺序 `list → quoted → tags → slangHint → memoryHint → lookHint`）；主动逛轮（`browse`）不接入。

- [ ] **Step 4: Run full verification suite**

Run: `npm test && npm run prompts`
Expected: 全量单测与 prompt 审查全部 PASS，零回归。

- [ ] **Step 5: Commit**

```bash
git1 add src/app/runtime.ts test/round-image-strip.test.ts
git1 commit -m "feat(runtime): 接入自由拍与整批文本的长期记忆混合召回"
```

---

## Independent Plan Review Record

- **Reviewer:** `plan-reviewer` (`claude-opus-5-5-high`, read-only)
- **Resolved Findings:**
  - **C1（缓存键冲突与隐私串用）**：改为内容寻址键 `${kind}:${sha256(embedText).slice(0,24)}`，彻底消除跨会话 thrash 与旧向量串用。
  - **C2（缺席人物挤掉词面 lore/cards 与「在场」误标）**：拆出独立小节 `memory_mentioned_people_header`（最多 2 人），排在 `lore`/`cards` 之后，尾裁严格保住「在场人物 > 词面说法 > 卡片 > 提到的其他人」。
  - **C3（每轮同步写盘阻塞事件循环）**：`touchedAt` 仅存内存，纯命中零写盘，仅新增/重建/淘汰时原子落盘。
  - **C4（Task 4 无失败 TDD 测试）**：将 `buildRecallQueryText` / `buildShardRecallScope` 抽为纯函数单测 + `round-image-strip.test.ts` 源码接线守卫。
  - **S1–S9**：热路径采用「已缓存即时打分 + 缺失项后台 fire-and-forget 预热 + `1500ms` 短超时仅对外部 abort 上抛」；查询文本剥除媒体标记并取尾部 800 码点；自由拍采用紧凑 `ambient` 模式（不贴在场画像、预算 350 字）；规则渲染核心单源复用；去掉多余环境变量覆盖；明确 `system:memory-embed` 记账口径；展示名改取 `names.at(-1)` 且跳过无名人物；增加限频故障计数日志。
- **Deferred / Accepted Notes:**
  - 语义阈值（`0.58 / 0.56 / 0.54`）先以保守默认值上线，后续可参照 `meme-eval` / `slang-eval` 用真实群聊回放做校准。
  - `recallMemoryHint` 暂不透传进程停机 `AbortSignal`（停机最坏多等 `1500ms`），保持接口简洁。
