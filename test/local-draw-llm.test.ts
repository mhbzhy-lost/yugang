import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { resolveDrawRequest } from "../src/tools/draw/prepare.ts";
import { listCharacters } from "../src/tools/characters.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import {
  LocalDrawLlmError,
  LocalDrawSessionStore,
  assertPureDanbooruTags,
  buildAnimaCatalogVars,
  localDrawLlmUrl,
  planLocalDraw,
  planLocalDrawDirect,
  pickDrawDirectArgs,
} from "../src/tools/draw/local-llm.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = loadPrompts(join(ROOT, "prompt"));

function okToolResponse(args: unknown, asObject = false): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "draw",
                  arguments: asObject ? args : JSON.stringify(args),
                },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("localDrawLlmUrl：仅接受 127.0.0.1 HTTP 地址，拒绝外网/HTTPS/路径/凭据", () => {
  assert.equal(localDrawLlmUrl("http://127.0.0.1:8895"), "http://127.0.0.1:8895");
  assert.equal(localDrawLlmUrl("http://127.0.0.1:18195/"), "http://127.0.0.1:18195");
  assert.throws(() => localDrawLlmUrl("https://127.0.0.1:8895"));
  assert.throws(() => localDrawLlmUrl("http://0.0.0.0:8895"));
  assert.throws(() => localDrawLlmUrl("http://192.168.1.2:8895"));
  assert.throws(() => localDrawLlmUrl("http://127.0.0.1:8895/v1"));
  assert.throws(() => localDrawLlmUrl("http://user:pass@127.0.0.1:8895"));
  assert.throws(() => localDrawLlmUrl("http://127.0.0.1:8895/?a=1"));
});

test("LocalDrawSessionStore：分会话隔离、滑窗与字符预算裁剪、TTL 过期与 generation 防竞态", () => {
  const store = new LocalDrawSessionStore({ maxTurns: 3, maxChars: 200, ttlMs: 1000, maxChats: 2 });

  // 隔离与 generation
  const snapA0 = store.snapshot("qq:group:1", 100);
  assert.equal(snapA0.turns.length, 0);
  assert.equal(store.append("qq:group:1", { user: "图1", argsJson: '{"prompt":"a"}', at: 100 }, snapA0.generation, 100), true);
  assert.equal(store.snapshot("qq:group:2", 100).turns.length, 0);

  // 在途 reset 后，旧 generation 的 append 必须被拒绝
  const snapInflight = store.snapshot("qq:group:1", 150);
  store.reset("qq:group:1");
  assert.equal(store.append("qq:group:1", { user: "旧图", argsJson: '{"prompt":"stale"}', at: 200 }, snapInflight.generation, 200), false);
  assert.equal(store.snapshot("qq:group:1", 200).turns.length, 0);

  // maxTurns 滑窗裁剪
  for (let i = 1; i <= 4; i++) {
    const s = store.snapshot("qq:group:1", 200 + i * 10);
    store.append("qq:group:1", { user: `u${i}`, argsJson: `{"prompt":"p${i}"}`, at: 200 + i * 10 }, s.generation, 200 + i * 10);
  }
  const afterSlide = store.snapshot("qq:group:1", 300);
  assert.deepEqual(afterSlide.turns.map((t) => t.user), ["u2", "u3", "u4"]);

  // maxChars 裁剪
  const sBig = store.snapshot("qq:group:1", 310);
  store.append("qq:group:1", { user: "big", argsJson: `{"prompt":"${"x".repeat(185)}"}`, at: 310 }, sBig.generation, 310);
  assert.equal(store.snapshot("qq:group:1", 320).turns.length, 1);

  // TTL 从最后一次 append（310）起算 1000ms
  assert.equal(store.snapshot("qq:group:1", 1311).turns.length, 0);

  // maxChats 上限（maxChats = 2）
  for (const key of ["c1", "c2", "c3"]) {
    const s = store.snapshot(key, 2000);
    store.append(key, { user: key, argsJson: "{}", at: 2000 }, s.generation, 2000);
  }
  assert.equal(store.snapshot("c1", 2000).turns.length, 0);
  assert.equal(store.snapshot("c2", 2000).turns.length, 1);
  assert.equal(store.snapshot("c3", 2000).turns.length, 1);
});

test("planLocalDraw：标准请求形状、静态目录注入、多轮上下文透传且不提前写 store", async () => {
  const store = new LocalDrawSessionStore();
  const capturedBodies: Array<Record<string, unknown>> = [];

  const fetchImpl: typeof fetch = async (_url, init) => {
    capturedBodies.push(JSON.parse(String(init?.body)));
    return okToolResponse({ prompt: "1girl, solo, silver hair, red eyes", ratio: "3:4" });
  };

  // 第一轮
  const r1 = await planLocalDraw({
    chatKey: "qq:private:1",
    userText: "竖图，银发红瞳少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl,
    now: () => 1000,
  });
  assert.equal(r1.resolved.mode, "single");
  assert.equal(r1.resolved.backend.loraFamily, "anima");
  // planLocalDraw 不应提前写 store
  assert.equal(store.snapshot("qq:private:1", 1000).turns.length, 0);

  // 核对第一轮请求体
  const b1 = capturedBodies[0] as {
    model: string;
    tool_choice: string;
    temperature: number;
    chat_template_kwargs: { enable_thinking: boolean };
    messages: Array<{ role: string; content: string }>;
    tools: Array<{ function: { name: string } }>;
  };
  assert.equal(b1.model, "local-draw");
  assert.equal(b1.tool_choice, "required");
  assert.equal(b1.chat_template_kwargs.enable_thinking, true);
  assert.equal(b1.tools[0].function.name, "draw");
  assert.match(b1.messages[0].content, /DeltaMix 3\.8B V8/);
  assert.match(b1.messages[0].content, /oneObsessionAnima_v40.*不支持双人/);

  // 模拟出图成功后由调用方写入 store，再发第二轮增量精调
  assert.equal(store.append("qq:private:1", { user: "竖图，银发红瞳少女", argsJson: r1.argsJson, at: 1000 }, r1.generation, 1000), true);

  await planLocalDraw({
    chatKey: "qq:private:1",
    userText: "换成双马尾",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl,
    now: () => 2000,
  });

  const b2 = capturedBodies[1] as { messages: Array<{ role: string; content: string }> };
  assert.equal(b2.messages.length, 4);
  assert.equal(b2.messages[1].role, "user");
  assert.equal(b2.messages[1].content, "竖图，银发红瞳少女");
  assert.equal(b2.messages[2].role, "assistant");
  assert.match(b2.messages[2].content, /silver hair/);
  assert.equal(b2.messages[3].role, "user");
  assert.equal(b2.messages[3].content, "换成双马尾");
});

test("planLocalDraw：容错解析（对象 arguments / content 裸 JSON）与预检失败自动自纠 1 次", async () => {
  const store = new LocalDrawSessionStore();

  // 1. arguments 直接是对象
  const rObj = await planLocalDraw({
    chatKey: "c1",
    userText: "银发少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => okToolResponse({ prompt: "1girl, solo, silver hair" }, true),
  });
  assert.equal(rObj.args.prompt, "1girl, solo, silver hair");

  // 2. 无 tool_calls，但 content 里裸写 JSON
  const rRaw = await planLocalDraw({
    chatKey: "c1",
    userText: "黑发少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: '```json\n{"prompt":"1girl, solo, black hair"}\n```' } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  assert.equal(rRaw.args.prompt, "1girl, solo, black hair");

  // 3. 第 1 次传非法 1 项 characters（或非 Anima 底模）→ 自动带错自纠 → 第 2 次通过
  let calls = 0;
  const retryBodies: Array<Record<string, unknown>> = [];
  const rRetry = await planLocalDraw({
    chatKey: "c2",
    userText: "画一个少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async (_url, init) => {
      calls++;
      retryBodies.push(JSON.parse(String(init?.body)));
      if (calls === 1) {
        return okToolResponse({ prompt: "1girl", model: "Krea 2 Anime-tuned" });
      }
      return okToolResponse({ prompt: "1girl, solo, smiling" });
    },
  });
  assert.equal(calls, 2);
  assert.equal(rRetry.args.prompt, "1girl, solo, smiling");
  const retryMsgs = (retryBodies[1] as { messages: Array<{ role: string; content: string }> }).messages;
  assert.match(retryMsgs[retryMsgs.length - 1].content, /Krea 2 Anime-tuned/);

  // 4. 两次均失败 → 抛 invalid_args
  await assert.rejects(
    () =>
      planLocalDraw({
        chatKey: "c3",
        userText: "画一个少女",
        llmUrl: "http://127.0.0.1:8895",
        prompts: PROMPTS,
        store,
        fetchImpl: async () => okToolResponse({ prompt: "1girl, 银发少女" }),
      }),
    (err: unknown) => err instanceof LocalDrawLlmError && err.code === "invalid_args",
  );

  // 5. 第 1 次夹中文 → 机械拦截并自纠 → 第 2 次纯英文通过
  let cjkCalls = 0;
  const rCjk = await planLocalDraw({
    chatKey: "c3-cjk",
    userText: "画一个少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => {
      cjkCalls++;
      if (cjkCalls === 1) return okToolResponse({ prompt: "1girl, solo, 温泉" });
      return okToolResponse({ prompt: "1girl, solo, onsen, steam" });
    },
  });
  assert.equal(cjkCalls, 2);
  assert.equal(rCjk.args.prompt, "1girl, solo, onsen, steam");

  // 6. fast=true 同时传双人 characters → 互斥拒收并触发自纠，重试去掉 characters/layout 后走单管线纯 prompt（mode=fast）
  let fastDualCalls = 0;
  const rFastDual = await planLocalDraw({
    chatKey: "c3-fast-dual",
    userText: "快速模式，一男一女在温泉",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => {
      fastDualCalls += 1;
      if (fastDualCalls === 1) {
        return okToolResponse({
          prompt: "1girl, 1boy, onsen, steam",
          fast: true,
          layout: "left_right",
          characters: [{ description: "silver hair, smiling" }, { description: "short black hair" }],
        });
      }
      return okToolResponse({
        prompt: "1girl, 1boy, onsen, steam. A silver-haired girl smiles beside a short-haired boy in the hot spring.",
        fast: true,
      });
    },
  });
  assert.equal(fastDualCalls, 2);
  assert.equal(rFastDual.resolved.mode, "fast");
  assert.equal(rFastDual.resolved.isFast, true);
  assert.equal(rFastDual.args.characters, undefined);
  assert.equal(rFastDual.args.layout, undefined);
  assert.match(rFastDual.args.prompt, /1girl, 1boy, onsen, steam/);
});

test("planLocalDraw：HTTP 400 上下文溢出自动清历史重试；5xx / 断连 / 超时 / abort 分类报错", async () => {
  const store = new LocalDrawSessionStore();
  const s = store.snapshot("c4", 100);
  store.append("c4", { user: "old", argsJson: '{"prompt":"old"}', at: 100 }, s.generation, 100);

  let attempt = 0;
  const seenMsgCounts: number[] = [];
  const r400 = await planLocalDraw({
    chatKey: "c4",
    userText: "新要求",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async (_url, init) => {
      attempt++;
      const body = JSON.parse(String(init?.body)) as { messages: unknown[] };
      seenMsgCounts.push(body.messages.length);
      if (attempt === 1) return new Response("exceeds context size", { status: 400 });
      return okToolResponse({ prompt: "1girl, solo" });
    },
    now: () => 200,
  });
  assert.equal(attempt, 2);
  assert.deepEqual(seenMsgCounts, [4, 2]);
  assert.equal(r400.args.prompt, "1girl, solo");

  // 5xx -> http_error
  await assert.rejects(
    () =>
      planLocalDraw({
        chatKey: "c5",
        userText: "hi",
        llmUrl: "http://127.0.0.1:8895",
        prompts: PROMPTS,
        store,
        fetchImpl: async () => new Response("server down", { status: 503 }),
      }),
    (err: unknown) => err instanceof LocalDrawLlmError && err.code === "http_error",
  );

  // 网络不可达 -> unreachable
  await assert.rejects(
    () =>
      planLocalDraw({
        chatKey: "c5",
        userText: "hi",
        llmUrl: "http://127.0.0.1:8895",
        prompts: PROMPTS,
        store,
        fetchImpl: async () => {
          throw new TypeError("fetch failed");
        },
      }),
    (err: unknown) => err instanceof LocalDrawLlmError && err.code === "unreachable",
  );

  // 外部中止 -> aborted
  const ac = new AbortController();
  ac.abort(new Error("shutdown"));
  await assert.rejects(
    () =>
      planLocalDraw({
        chatKey: "c5",
        userText: "hi",
        llmUrl: "http://127.0.0.1:8895",
        prompts: PROMPTS,
        store,
        signal: ac.signal,
        fetchImpl: async (_u, init) => {
          if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
          return okToolResponse({ prompt: "1girl" });
        },
      }),
    (err: unknown) => err instanceof LocalDrawLlmError && err.code === "aborted",
  );

  // 内部超时 -> timeout
  await assert.rejects(
    () =>
      planLocalDraw({
        chatKey: "c5",
        userText: "hi",
        llmUrl: "http://127.0.0.1:8895",
        prompts: PROMPTS,
        store,
        timeoutMs: 20,
        fetchImpl: async (_u, init) =>
          await new Promise((_res, rej) => {
            init?.signal?.addEventListener("abort", () => rej(new DOMException("timeout", "AbortError")), { once: true });
          }),
      }),
    (err: unknown) => err instanceof LocalDrawLlmError && err.code === "timeout",
  );
});

test("buildAnimaCatalog / planLocalDraw：目录列全 17 套爱莉独立皮肤，经 /draw 机械注入", async () => {
  const vars = buildAnimaCatalogVars();
  for (const k of ["elysia", "elysia_summer_2026", "elysia_golden_courtyard", "eden", "eden_evening_gown"]) {
    assert.match(vars.characters, new RegExp(`^- ${k} \\|`, "m"), `缺 ${k}`);
  }
  assert.doesNotMatch(vars.characters, /触发词|ElysiaHi3, /);
  assert.doesNotMatch(renderTemplate(PROMPTS.drawer, buildFullCatalog()), /\{\{/);

  const store = new LocalDrawSessionStore();
  const r = await planLocalDraw({
    chatKey: "skin",
    userText: "画穿黄金庭院的爱莉",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => okToolResponse({ prompt: "1girl, solo, garden", character: "elysia_golden_courtyard", clothes: true }),
  });
  assert.match(r.resolved.role!.inject, /Ely_Svt/);
  assert.doesNotMatch(r.resolved.role!.inject, /Ely_One/);
  // schema 与提示词都登记了 clothes / shoes，且不再有 outfit / variant
  const propsOf = (schema: unknown): Record<string, Record<string, unknown>> =>
    (schema as { parameters: { properties: Record<string, Record<string, unknown>> } }).parameters.properties;
  const top = propsOf(PROMPTS.drawerToolSchema);
  assert.equal(Object.hasOwn(top, "outfit"), false);
  assert.equal(Object.hasOwn(top, "variant"), false);
  assert.deepEqual([top["clothes"]!.type, top["shoes"]!.type], ["boolean", "boolean"]);
  assert.match(PROMPTS.drawer, /`clothes: true`/);
  assert.match(PROMPTS.drawer, /`shoes: true`/);
  assert.doesNotMatch(PROMPTS.drawer, /outfit|variant/);
  assert.match(PROMPTS.drawLlm, /`clothes: true`/);
  assert.match(PROMPTS.drawLlm, /`shoes: true`/);
  assert.doesNotMatch(PROMPTS.drawLlm, /outfit|variant/);
  const animaSchema = (PROMPTS.drawLlmToolSchema as { parameters: { properties: Record<string, { items?: { properties: Record<string, unknown> } }> } }).parameters;
  const itemProps = animaSchema.properties.characters!.items!.properties;
  for (const key of ["clothes", "shoes"]) {
    assert.ok(animaSchema.properties[key] && itemProps[key], key);
    assert.equal(Object.hasOwn(itemProps, "outfit"), false);
    assert.equal(Object.hasOwn(itemProps, "variant"), false);
  }
});

function buildFullCatalog(): { models: string; characters: string; styles: string } {
  return buildAnimaCatalogVars();
}

test("buildAnimaCatalogVars(queryText)：按本轮与历史按需召回角色，避免全量角色表撑爆本地 8k 上下文", async () => {
  const full = buildAnimaCatalogVars();
  const scoped = buildAnimaCatalogVars(undefined, "画星见雅穿默认服装");
  assert.match(scoped.characters, /- miyabi \|/);
  assert.doesNotMatch(scoped.characters, /- hasumi \|/);
  assert.ok(scoped.characters.length < full.characters.length / 5, "按需召回后字符数应大幅缩小");

  const empty = buildAnimaCatalogVars(undefined, "画一张海边日落风景");
  assert.match(empty.characters, /未点名内置角色/);

  // 同角色多皮肤独立条目（如 castorice / castorice_gossamer）：点名基础角色时自动连带召回派生二套，不误拉无关合集角色
  const castorice = buildAnimaCatalogVars(undefined, "画遐蝶第二套");
  assert.match(castorice.characters, /- castorice \|/);
  assert.match(castorice.characters, /- castorice_gossamer \|/);
  assert.doesNotMatch(castorice.characters, /- aglaea \|/);

  // 反向：点名派生条目时也会连带召回基础条目
  const castoriceRev = buildAnimaCatalogVars(undefined, "gossamer flutter 换回默认");
  assert.match(castoriceRev.characters, /- castorice \|/);
  assert.match(castoriceRev.characters, /- castorice_gossamer \|/);

  // 多轮增量修改（第二轮不重复角色名，仍从历史召回）
  const store = new LocalDrawSessionStore();
  const s0 = store.snapshot("recall-chat", 1000);
  store.append("recall-chat", { user: "画早濑优香", argsJson: '{"prompt":"1girl","character":"yuuka"}', at: 1000 }, s0.generation, 1000);
  let capturedSystem = "";
  await planLocalDraw({
    chatKey: "recall-chat",
    userText: "换成体操服",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    now: () => 2000,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      capturedSystem = body.messages[0]!.content;
      return okToolResponse({ prompt: "1girl, solo", character: "yuuka", variant: "体操服", clothes: true });
    },
  });
  assert.match(capturedSystem, /- yuuka \|/);
  assert.doesNotMatch(capturedSystem, /- miyabi \|/);
});

test("buildAnimaCatalog / planLocalDraw：同角色全部皮肤按需召回；clothes / shoes 开关经 /draw 与 /draw-direct 机械合并注入；三份工具 Schema 无 variant", async () => {
  // 1. 目录：搜「优香」同时召回优香全部独立皮肤条目（yuuka / yuuka_gym / yuuka_swimsuit 等）
  const vars = buildAnimaCatalogVars(undefined, "画优香穿默认服装和默认的鞋");
  for (const k of ["yuuka", "yuuka_gym", "yuuka_pajamas", "yuuka_swimsuit", "yuuka_idol", "yuuka_captain"]) {
    assert.match(vars.characters, new RegExp(`^- ${k} \\|`, "m"), `目录应召回 ${k}`);
  }
  assert.doesNotMatch(vars.characters, /变体:|鞋 \/ |触发词|1girl, black halo/);

  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const yuukaGym = listCharacters("bluearchive").find((e) => e.key === "yuuka_gym")!;
  const hasumiSwim = listCharacters("bluearchive").find((e) => e.key === "hasumi_swimsuit")!;
  const sec = (entry: typeof yuuka, title: string) => entry.sections.find((s) => s.title === title)!;
  const trim = (s: string) => s.replace(/,\s*$/, "");
  // 并入 draw 工具专属文案
  const messages = { ...PROMPTS.messages };
  mergeToolMessages(loadToolManifests(join(ROOT, "src", "tools"), { memeTags: PROMPTS.memeTags }), messages);
  const prompts = { ...PROMPTS, messages };
  const plan = (chatKey: string, reply: unknown) =>
    planLocalDraw({
      chatKey,
      userText: "画优香穿默认服装和默认的鞋，全身",
      llmUrl: "http://127.0.0.1:8895",
      prompts,
      store: new LocalDrawSessionStore(),
      fetchImpl: async () => okToolResponse(reply),
    });

  // 2. /draw：clothes + shoes = 人物特征 + 默认服装 + 默认鞋按序合并
  const full = `${yuuka.inject}, ${trim(sec(yuuka, "默认服装").tags)}, ${trim(sec(yuuka, "鞋 / 默认服装").tags)}`;
  const r = await plan("clothes-shoes", { prompt: "1girl, solo, full body", character: "yuuka", clothes: true, shoes: true });
  assert.equal(r.resolved.role!.inject, full);
  assert.ok(full.endsWith("black ankle boots"), full);
  const r1 = await plan("clothes-only", { prompt: "1girl, solo", character: "yuuka", clothes: true });
  assert.equal(r1.resolved.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "默认服装").tags)}`);
  assert.doesNotMatch(r1.resolved.role!.inject, /boots/);
  const rs = await plan("shoes-only", { prompt: "1girl, solo, feet", character: "yuuka", shoes: true });
  assert.equal(rs.resolved.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "鞋 / 默认服装").tags)}`);
  assert.doesNotMatch(rs.resolved.role!.inject, /hooded jacket/);
  const r0 = await plan("parts-omit", { prompt: "1girl, solo", character: "yuuka" });
  assert.equal(r0.resolved.role!.inject, yuuka.inject);
  // 独立皮肤 key（yuuka_gym）：clothes + shoes 注入体操服和蓝色球鞋
  const rv = await plan("gym-skin", { prompt: "1girl, solo", character: "yuuka_gym", clothes: true, shoes: true });
  assert.equal(rv.resolved.role!.inject, `${yuukaGym.inject}, ${trim(sec(yuukaGym, "默认服装").tags)}, ${trim(sec(yuukaGym, "鞋 / 默认服装").tags)}`);
  // 双人：characters[i] 的 character / clothes / shoes 各自独立
  const rm = await plan("parts-multi", {
    prompt: "2girls",
    model: "DeltaMix 3.8B V8",
    characters: [
      { character: "yuuka_gym", clothes: true, shoes: true, description: "smiling" },
      { character: "hasumi_swimsuit", description: "sitting" },
    ],
  });
  assert.equal(rm.resolved.parts![0]!.role!.inject, `${yuukaGym.inject}, ${trim(sec(yuukaGym, "默认服装").tags)}, ${trim(sec(yuukaGym, "鞋 / 默认服装").tags)}`);
  assert.equal(rm.resolved.parts![1]!.role!.inject, hasumiSwim.inject);
  // 类型错误：交给规划器自纠（两次仍错则拒绝）
  await assert.rejects(
    () => plan("clothes-bad-type", { prompt: "1girl, solo", character: "yuuka", clothes: "true" }),
    (err: unknown) => err instanceof LocalDrawLlmError && /clothes 开关必须是 true 或 false/.test(err.message),
  );
  // 回执 key 一个不少
  for (const key of ["draw_clothes_type", "draw_shoes_type", "draw_part_requires_character"]) assert.ok(messages[key], key);

  // 3. /draw-direct：pickDrawDirectArgs 原样透传 character / clothes / shoes（剔除 variant / prompt / characters）
  assert.deepEqual(pickDrawDirectArgs({ character: "yuuka_gym", variant: "体操服", clothes: false, shoes: true, ratio: "16:9", prompt: "evil", characters: [], outfit: ["默认服装"] }), {
    character: "yuuka_gym",
    clothes: false,
    shoes: true,
    ratio: "16:9",
  });
  const bodies: string[] = [];
  const d = await planLocalDrawDirect(
    {
      header: "优香 穿默认服装和默认的鞋 16:9 高清",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body));
        return okToolResponse({ character: "yuuka", clothes: true, shoes: true, ratio: "16:9", hd: true });
      },
    },
    { pos: "1girl, solo, standing" },
  );
  assert.equal(d.resolved.role!.inject, full);
  const directSchema = (JSON.parse(bodies[0]!) as { tools: Array<{ function: { parameters: { properties: Record<string, Record<string, unknown>> } } }> }).tools[0]!.function.parameters.properties;
  assert.deepEqual([directSchema["clothes"]!.type, directSchema["shoes"]!.type], ["boolean", "boolean"]);
  assert.equal(Object.hasOwn(directSchema, "variant"), false);
  assert.equal(Object.hasOwn(directSchema, "outfit"), false);
  assert.equal(Object.hasOwn(directSchema, "prompt"), false);
  assert.equal(Object.hasOwn(directSchema, "characters"), false);
  // draw-direct 选独立皮肤 key
  const dv = await planLocalDrawDirect(
    { header: "优香 穿体操服 要鞋", llmUrl: "http://127.0.0.1:8895", prompts: PROMPTS, fetchImpl: async () => okToolResponse({ character: "yuuka_gym", clothes: true, shoes: true }) },
    { pos: "1girl, solo" },
  );
  assert.equal(dv.resolved.role!.inject, `${yuukaGym.inject}, ${trim(sec(yuukaGym, "默认服装").tags)}, ${trim(sec(yuukaGym, "鞋 / 默认服装").tags)}`);

  // 4. 三份工具 Schema（drawer / draw-llm / draw-direct）均无 variant / outfit，clothes / shoes 为干净 boolean
  const propsOf = (schema: unknown): Record<string, Record<string, unknown>> =>
    (schema as { parameters: { properties: Record<string, Record<string, unknown>> } }).parameters.properties;
  const itemsOf = (prop: Record<string, unknown>): Record<string, Record<string, unknown>> =>
    (prop["items"] as { properties: Record<string, Record<string, unknown>> }).properties;
  for (const schema of [PROMPTS.drawerToolSchema, PROMPTS.drawLlmToolSchema, PROMPTS.drawDirectToolSchema]) {
    const props = propsOf(schema);
    assert.equal(Object.hasOwn(props, "outfit"), false);
    assert.equal(Object.hasOwn(props, "variant"), false);
    assert.deepEqual([props["clothes"]!.type, props["shoes"]!.type], ["boolean", "boolean"]);
    for (const key of ["clothes", "shoes"]) {
      assert.equal(Object.hasOwn(props[key]!, "anyOf"), false, `${key} 不得用 anyOf`);
      assert.ok(String(props[key]!.description).length > 10, `${key} 缺说明`);
    }
    assert.match(String(props["clothes"]!.description), /默认 false/);
    assert.match(String(props["shoes"]!.description), /默认 false/);
    assert.match(String(props["clothes"]!.description), /必须搭配 character/);
  }
  for (const schema of [PROMPTS.drawerToolSchema, PROMPTS.drawLlmToolSchema]) {
    const itemProps = itemsOf(propsOf(schema)["characters"]!);
    assert.equal(Object.hasOwn(itemProps, "outfit"), false);
    assert.equal(Object.hasOwn(itemProps, "variant"), false);
    assert.deepEqual([itemProps["clothes"]!.type, itemProps["shoes"]!.type], ["boolean", "boolean"]);
  }
  // 5. 提示词：讲清三字段分工（character 选皮肤默认只注人物 / clothes 原皮衣服 / shoes 原皮鞋）
  for (const md of [PROMPTS.drawer, PROMPTS.drawLlm]) {
    assert.match(md, /角色三字段分工/);
    assert.match(md, /默认只注人物特征，不注衣服和鞋/);
    assert.match(md, /`clothes: true, shoes: true`/);
    assert.match(md, /只要原皮鞋传 `shoes: true`/);
    assert.match(md, /两者永远默认 `false`、各自独立/);
    assert.doesNotMatch(md, /variant|outfit|鞋 \/ 默认服装|头饰/);
    assert.match(md, /"character":"hasumi","clothes":true,"shoes":true/);
    assert.match(md, /"character":"elysia_herrscher_of_human","clothes":true/);
  }
  assert.match(PROMPTS.drawer, /"character":"astra_yao","fast":true,"prompt"/);
  assert.match(PROMPTS.drawLlm, /"character":"elysia","prompt":"1girl, solo, smile, outdoors/);
  assert.match(PROMPTS.drawDirectLlm, /角色三字段分工/);
  assert.match(PROMPTS.drawDirectLlm, /`clothes` 与 `shoes` 全部省略/);
  assert.match(PROMPTS.drawDirectLlm, /`clothes` \/ `shoes` 永远默认 false、各自独立/);
  assert.doesNotMatch(PROMPTS.drawDirectLlm, /variant|outfit|鞋 \/ 默认服装/);
  assert.match(PROMPTS.drawDirectLlm, /"character":"yuuka_gym","clothes":true,"shoes":true/);
  assert.match(PROMPTS.drawDirectLlm, /"character":"hasumi","clothes":true,"shoes":true/);
  assert.match(PROMPTS.drawDirectLlm, /"character":"astra_yao","fast":true/);
  const tagsMd = readFileSync(join(ROOT, "src", "tools", "tags", "TOOL.md"), "utf8");
  assert.match(tagsMd, /「人物 \/ 衣服 \/ 鞋」三块/);
  assert.match(tagsMd, /穿原皮的鞋 \/ 默认的鞋/);
  assert.match(tagsMd, /机械注入/);
  assert.doesNotMatch(tagsMd, /outfit|variant/);
});


test("planLocalDraw：拦截本地 LLM 输出的占位符 prompt（如 '...'）并自动触发自纠重试", async () => {
  const store = new LocalDrawSessionStore();
  let calls = 0;
  const res = await planLocalDraw({
    chatKey: "placeholder-retry",
    userText: "竖图，温泉少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return okToolResponse({ prompt: "...", fast: true, ratio: "9:16" });
      return okToolResponse({ prompt: "1girl, solo, onsen, steam, warm lighting", fast: true, ratio: "9:16" });
    },
  });
  assert.equal(calls, 2);
  assert.equal(res.args.prompt, "1girl, solo, onsen, steam, warm lighting");
});

test("assertPureDanbooruTags：拦截英文自然语言长句，放行权重数字 / 画师 / 复杂 Danbooru tag（仅 oneObsessionAnima_v30 底模使用，报错指向该底模）", () => {
  // 1. 句末标点断句 → 拦截（含句尾无后续内容、句号后接新句子、括号权重后接句子）
  for (const prompt of [
    "1girl, solo. She stands by the window.",
    "She smiles.",
    "1girl, solo, looking back. A girl with long black hair stands under a cherry tree.",
    "1girl, (flat colors:0.5). A girl smiles",
    "1girl, solo, smile!",
  ]) {
    assert.throws(
      () => assertPureDanbooruTags({ prompt }),
      (err: unknown) =>
        err instanceof Error &&
        /This model requires pure comma-separated Danbooru tags only \(no natural language sentences or periods\); rewrite prompt using concise Danbooru tags/.test(err.message),
      `应拦截：${prompt}`,
    );
  }
  // 2. 无句号但单个逗号分段过长且含虚词 → 拦截
  assert.throws(
    () => assertPureDanbooruTags({ prompt: "a girl wearing a white dress standing near the sunlit bedroom window while smiling" }),
    /This model requires pure comma-separated Danbooru tags only/,
  );
  assert.throws(
    () => assertPureDanbooruTags({ prompt: "1girl, solo, standing, the girl is sitting on a wooden chair with her hands resting on her lap as she looks at the viewer" }),
    /rewrite prompt using concise Danbooru tags/,
  );
  // 3. characters[].description 同样受护栏约束，且报错点明字段
  assert.throws(
    () =>
    assertPureDanbooruTags({
      prompt: "1girl, 1boy",
      characters: [{ description: "silver hair, smile, black jacket" }, { description: "black hair. He looks away." }],
    }),
    /rewrite characters\[1\]\.description using concise Danbooru tags/,
  );
  assert.throws(
    () =>
    assertPureDanbooruTags({ prompt: "1girl, 1boy", characters: [{ description: "white sweater" }, { description: "a boy in a black jacket who is looking at his partner with a gentle smile on his face" }] }),
    /rewrite characters\[1\]\.description/,
  );

  // 4. 纯 Danbooru tag（含权重数字、省略号、画师前缀、括号、多词 tag）100% 放行
  for (const prompt of [
    "1girl, solo",
    "1girl, (flat colors:0.5), @ask_(askzy), looking back at viewer, sitting on lap, reverse cowgirl position, breasts squeezed together, western comics (style)",
    "1girl, 1boy, indoors, sunlit window",
    "(masterpiece:1.2), best quality, v1.1, 1girl, solo",
    "1girl, solo, ext 0.5,",
    "1girl, solo...",
    "1girl, knees up, sitting on lap, hugging own legs, looking at viewer, knees to chest, head tilted, bandaid on face",
    "1girl, solo, sex from behind, girl on top of boy and boy on bottom, grabbing another's hair, holding another's hand",
    "1girl, 1boy, kiss, hug, on bed, night, indoors, light particles, looking at viewer, smile, blush",
  ]) {
    assert.doesNotThrow(() => assertPureDanbooruTags({ prompt }), `不得误杀：${prompt}`);
  }
  assert.doesNotThrow(() =>
    assertPureDanbooruTags({
      prompt: "1girl, 1boy, holding hands, wide shot, sunset",
      characters: [{ description: "white sweater, gentle smile, long black hair" }, { description: "black jacket, looking at partner, short hair" }],
    }),
  );
});

test("planLocalDraw：仅 oneObsessionAnima_v30 首轮自然语言长句触发自纠、二轮纯 Danbooru tag 通过；Anima-Aesthetic v30e25 / oneObsessionAnima_v40 / DeltaMix 3.8B V8 等自然语言正常放行", async () => {
  const store = new LocalDrawSessionStore();
  const SENTENCE = "1girl, solo, looking back. A girl with long black hair stands under a blooming cherry tree, turning her head back with a gentle smile.";
  const PURE_TAGS = "1girl, solo, long black hair, school uniform, standing, looking back, cherry blossoms, falling petals, smile";

  // 1. oneObsessionAnima_v30：首轮长句 → 带英文报错自纠 → 二轮纯 tag 通过（后端 anima2b-v30）
  let v30Calls = 0;
  const v30Bodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const rV30 = await planLocalDraw({
    chatKey: "tag-only-v30",
    userText: "黑发少女樱花树下回头",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async (_url, init) => {
      v30Calls += 1;
      v30Bodies.push(JSON.parse(String(init?.body)));
      return okToolResponse(v30Calls === 1
        ? { prompt: SENTENCE, model: "oneObsessionAnima_v30" }
        : { prompt: PURE_TAGS, model: "oneObsessionAnima_v30" });
    },
  });
  assert.equal(v30Calls, 2);
  assert.equal(rV30.resolved.backend.id, "anima2b-v30");
  assert.equal(rV30.args.model, "oneObsessionAnima_v30");
  assert.equal(rV30.args.prompt, PURE_TAGS);
  const retryMsg = v30Bodies[1].messages.at(-1)!;
  assert.equal(retryMsg.role, "user");
  assert.match(retryMsg.content, /This model requires pure comma-separated Danbooru tags only/);
  assert.doesNotMatch(retryMsg.content, /Anima 2B models/, "护栏文案应指向该底模，不再泛称 Anima 2B models");
  assert.match(retryMsg.content, /rewrite prompt using concise Danbooru tags/);
  // 系统提示词底模目录：oneObsessionAnima_v30 标「纯 Danbooru tag」，且条目正下方缩进附上 agents/draw-model-guides.md 的专属指南
  const v30System = v30Bodies[0].messages[0].content;
  assert.match(v30System, /oneObsessionAnima_v30（别名：2b \/ v30 \/ 30；纯 Danbooru tag、/);
  assert.match(v30System, /\n- oneObsessionAnima_v30（[^\n]*\n  - 严格只写纯英文逗号分隔的 Danbooru tag[^\n]*\n  - 禁止自行添加色彩、光照、氛围[^\n]*\n- Anima-3\.8B v30e25（/);
  // 另两个 2B 底模既不标纯 tag、也没有专属指南（条目保持单行）
  for (const key of ["oneObsessionAnima_v40", "Anima-Aesthetic v30e25"]) {
    const line = v30System.split("\n").find((l) => l.startsWith(`- ${key}（`))!;
    assert.doesNotMatch(line, /纯 Danbooru tag/, `${key} 已放开自然语言`);
    assert.equal(v30System.split("\n")[v30System.split("\n").indexOf(line) + 1]!.startsWith("  "), false, `${key} 无专属指南，条目应保持单行`);
  }

  // 2. Anima-Aesthetic v30e25（2B 基座，已放开）：自然语言长句一次通过、零自纠（后端 anima2b-v30e25，支持双人）
  const E25_SENTENCE = "1girl, solo. She stands by the window.";
  let e25Calls = 0;
  const rE25 = await planLocalDraw({
    chatKey: "nl-e25",
    userText: "黑发少女站在窗边",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => {
      e25Calls += 1;
      return okToolResponse({ prompt: E25_SENTENCE, model: "Anima-Aesthetic v30e25" });
    },
  });
  assert.equal(e25Calls, 1, "Anima-Aesthetic v30e25 自然语言长句不得触发自纠");
  assert.equal(rE25.resolved.backend.id, "anima2b-v30e25");
  assert.equal(rE25.args.prompt, E25_SENTENCE);
  // characters[].description 混入长句同样放行
  let e25MultiCalls = 0;
  const rE25Multi = await planLocalDraw({
    chatKey: "nl-e25-multi",
    userText: "双人模式，两个女生牵手走在街道上",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => {
      e25MultiCalls += 1;
      return okToolResponse({
        prompt: "2girls, holding hands, wide shot. They walk hand in hand down a quiet street.",
        model: "Anima-Aesthetic v30e25",
        layout: "left_right",
        characters: [{ description: "white sweater, long black hair" }, { description: "black jacket. She looks at her partner." }],
      });
    },
  });
  assert.equal(e25MultiCalls, 1, "Anima-Aesthetic v30e25 的 characters[].description 自然语言不得触发自纠");
  assert.equal(rE25Multi.resolved.mode, "multi");
  assert.equal(rE25Multi.args.prompt, "2girls, holding hands, wide shot. They walk hand in hand down a quiet street.");

  // 3. 底模由宿主 drawBackend 指定为 oneObsessionAnima_v30（LLM 未传 model）时护栏同样生效；指到 anima2b（v40）不生效
  let overrideCalls = 0;
  const rOverride = await planLocalDraw({
    chatKey: "tag-only-override",
    userText: "黑发少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    drawBackend: () => "anima2b-v30",
    fetchImpl: async () => {
      overrideCalls += 1;
      return okToolResponse(overrideCalls === 1 ? { prompt: "She smiles." } : { prompt: "1girl, solo, smile" });
    },
  });
  assert.equal(overrideCalls, 2);
  assert.equal(rOverride.resolved.backend.id, "anima2b-v30");
  let v40Calls = 0;
  const rV40 = await planLocalDraw({
    chatKey: "nl-v40-override",
    userText: "黑发少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    drawBackend: () => "anima2b",
    fetchImpl: async () => {
      v40Calls += 1;
      return okToolResponse({ prompt: "She smiles." });
    },
  });
  assert.equal(v40Calls, 1, "宿主指到 anima2b（oneObsessionAnima_v40）时自然语言不得触发自纠");
  assert.equal(rV40.resolved.backend.id, "anima2b");

  // 4. 两次都是长句 → invalid_args，且错误文案为英文引导语
  await assert.rejects(
    () =>
      planLocalDraw({
        chatKey: "tag-only-twice",
        userText: "黑发少女",
        llmUrl: "http://127.0.0.1:8895",
        prompts: PROMPTS,
        store,
        fetchImpl: async () => okToolResponse({ prompt: SENTENCE, model: "oneObsessionAnima_v30" }),
      }),
    (err: unknown) => err instanceof LocalDrawLlmError && err.code === "invalid_args" && /This model requires pure comma-separated Danbooru tags only/.test(err.message),
  );

  // 5. DeltaMix 3.8B V8 / Anima-3.8B v30e25 / Anima DeltaMix 2.9B V8 / Anima-Aesthetic v30e25 / oneObsessionAnima_v40：核心 tag + 英文自然语言一次通过，零自纠
  for (const model of ["DeltaMix 3.8B V8", "Anima-3.8B v30e25", "Anima DeltaMix 2.9B V8", "Anima-Aesthetic v30e25", "oneObsessionAnima_v40"]) {
    let calls = 0;
    const r = await planLocalDraw({
      chatKey: `nl-${model}`,
      userText: "黑发少女樱花树下回头",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      store,
      fetchImpl: async () => {
        calls += 1;
        return okToolResponse({ prompt: SENTENCE, model });
      },
    });
    assert.equal(calls, 1, `${model} 自然语言长句不得触发自纠`);
    assert.equal(r.args.prompt, SENTENCE);
  }

  // 6. 未传 model（默认 DeltaMix 3.8B V8）：自然语言长句同样不拦
  let defaultCalls = 0;
  const rDefault = await planLocalDraw({
    chatKey: "nl-default",
    userText: "黑发少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => {
      defaultCalls += 1;
      return okToolResponse({ prompt: SENTENCE });
    },
  });
  assert.equal(defaultCalls, 1);
  assert.equal(rDefault.resolved.backend.id, "anima3.8b");
});

test("planLocalDraw：drawModelGuides 注入系统提示词底模目录（仅有指南的底模条目下缩进附注）；planLocalDrawDirect 不注入", async () => {
  const guides = { "oneObsessionAnima_v30": "GUIDE-V30", "Krea 2 Anime-tuned": "GUIDE-KREA" };
  const bodies: string[] = [];
  await planLocalDraw({
    chatKey: "guides-1",
    userText: "银发少女",
    llmUrl: "http://127.0.0.1:8895",
    prompts: { ...PROMPTS, drawModelGuides: guides },
    store: new LocalDrawSessionStore(),
    fetchImpl: async (_url, init) => {
      bodies.push(String(init?.body));
      return okToolResponse({ prompt: "1girl, solo, silver hair" });
    },
  });
  const system = (JSON.parse(bodies[0]!) as { messages: Array<{ content: string }> }).messages[0]!.content;
  assert.match(system, /\n- oneObsessionAnima_v30（[^\n]*\n  GUIDE-V30\n- Anima-3\.8B v30e25（/, "指南应缩进 2 空格紧附在该底模条目正下方");
  assert.doesNotMatch(system, /GUIDE-KREA/, "Anima 目录不含 Krea，其指南不得出现");

  // /draw-direct：只选参、不写 prompt，目录不注入专属指南（纯 tag 约束对主人直通词不生效）
  const directBodies: string[] = [];
  await planLocalDrawDirect(
    {
      header: "2b 快速",
      llmUrl: "http://127.0.0.1:8895",
      prompts: { ...PROMPTS, drawModelGuides: guides },
      fetchImpl: async (_url, init) => {
        directBodies.push(String(init?.body));
        return okToolResponse({ model: "oneObsessionAnima_v30", fast: true });
      },
    },
    { pos: "1girl, solo. She stands by the window." },
  );
  const directSystem = (JSON.parse(directBodies[0]!) as { messages: Array<{ content: string }> }).messages[0]!.content;
  assert.doesNotMatch(directSystem, /GUIDE-V30|GUIDE-KREA/);
  assert.match(directSystem, /\n- oneObsessionAnima_v30（[^\n]*\n- Anima-3\.8B v30e25（/);
});

test("planLocalDrawDirect：/draw-direct 选 oneObsessionAnima_v30 传自然语言直通词也绝不拦截", async () => {
  const NL_POS = "1girl, solo. She stands by the window, smiling softly as sunlight filters through the curtains.";
  // 1. 本地 LLM 挑到 2B 底模：pos 原文含自然语言长句，一次通过、零自纠
  let calls = 0;
  const bodies: string[] = [];
  const picked = await planLocalDrawDirect(
    {
      header: "2b 快速",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      fetchImpl: async (_url, init) => {
        calls += 1;
        bodies.push(String(init?.body));
        return okToolResponse({ model: "oneObsessionAnima_v30", fast: true });
      },
    },
    { pos: NL_POS },
  );
  assert.equal(calls, 1);
  assert.equal(picked.usedLlm, true);
  assert.equal(picked.resolved.backend.id, "anima2b-v30");
  assert.equal(picked.resolved.mode, "fast");
  assert.equal(picked.args.prompt, NL_POS, "主人直通词必须原样放行");
  assert.doesNotMatch(bodies[0]!, /She stands by the window/, "pos 原文仍绝不进入本地 LLM 请求");

  // 2. 空 header 零请求 + 宿主 drawBackend 指到 2B：同样不经过护栏
  const zero = await planLocalDrawDirect(
    {
      header: "",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      drawBackend: () => "anima2b-v30e25",
      fetchImpl: async () => {
        throw new Error("空 header 不得请求本地 LLM");
      },
    },
    { pos: NL_POS },
  );
  assert.equal(zero.usedLlm, false);
  assert.equal(zero.resolved.backend.id, "anima2b-v30e25");
  assert.equal(zero.args.prompt, NL_POS);

  // 3. 底模别名「2b」同样落到 oneObsessionAnima_v30 且不拦
  const alias = await planLocalDrawDirect(
    {
      header: "横图",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      fetchImpl: async () => okToolResponse({ model: "2b", ratio: "16:9" }),
    },
    { pos: NL_POS },
  );
  assert.equal(alias.resolved.backend.id, "anima2b-v30");
  assert.equal(alias.args.prompt, NL_POS);
});

test("planLocalDrawDirect：空 header 跳过本地 LLM，零请求直出默认底模 / 3:4 / 普通档 / 无 LoRA", async () => {
  let calls = 0;
  const r = await planLocalDrawDirect(
    {
      header: "   ",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      fetchImpl: async () => {
        calls += 1;
        return okToolResponse({});
      },
    },
    { pos: "1girl, solo, silver hair" },
  );
  assert.equal(calls, 0);
  assert.equal(r.usedLlm, false);
  assert.deepEqual(r.picked, {});
  assert.equal(r.args.prompt, "1girl, solo, silver hair");
  assert.equal(r.resolved.backend.id, "anima3.8b");
  assert.equal(r.resolved.mode, "single");
  assert.equal(r.resolved.isFast, false);
  assert.equal(r.resolved.hd, false);
  assert.equal(r.resolved.role, undefined);
  assert.equal(r.resolved.style, undefined);
  assert.equal([r.resolved.width, r.resolved.height].join("x"), "1248x1664");
});

test("planLocalDrawDirect：非空 header 只把 header 发给本地 LLM，pos / neg 原文绝不进入请求体；header 可选 character + clothes + shoes", async () => {
  const bodies: string[] = [];
  const r = await planLocalDrawDirect(
    {
      header: "claude 穿原皮 16:9 高清",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body));
        return okToolResponse({ character: "claude", clothes: true, ratio: "16:9", hd: true });
      },
    },
    { pos: "1girl, SECRET_POS_XYZ, standing" },
  );
  assert.equal(r.usedLlm, true);
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(bodies[0], /SECRET_POS_XYZ/, "pos 原文不得进入本地 LLM 请求（neg 根本不传进 planLocalDrawDirect）");
  const body = JSON.parse(bodies[0]) as { messages: Array<{ role: string; content: string }>; tools: Array<{ function: { parameters: Record<string, unknown> } }> };
  assert.equal(body.messages[0].role, "system");
  assert.match(body.messages[0].content, /参数选择器/);
  assert.doesNotMatch(body.messages[0].content, /\{\{/);
  assert.deepEqual(body.messages.slice(1).map((m) => [m.role, m.content]), [["user", "claude 穿原皮 16:9 高清"]]);
  const props = body.tools[0].function.parameters.properties ?? {};
  assert.equal(Object.hasOwn(props, "prompt"), false);
  assert.equal(Object.hasOwn(props, "characters"), false);
  assert.equal(Object.hasOwn(props, "outfit"), false);
  assert.equal(Object.hasOwn(props, "variant"), false);
  for (const k of ["character", "clothes", "shoes", "style", "ratio", "model", "fast", "hd"]) assert.ok(k in props, k);
  // 参数解析与 LoRA / 词表注入
  assert.equal(r.args.prompt, "1girl, SECRET_POS_XYZ, standing");
  assert.equal(r.args.character, "claude");
  assert.equal(r.args.clothes, true);
  assert.equal(r.args.hd, true);
  const claude = listCharacters("aigirls").find((e) => e.key === "claude")!;
  const claudeMain = claude.sections.find((s) => s.title === "默认服装")!;
  assert.equal(r.resolved.role?.inject, `${claude.inject}, ${claudeMain.tags.replace(/,\s*$/, "")}`);
  assert.ok(r.resolved.role, "character 应解析为角色 LoRA");
  assert.equal(r.resolved.hd, true);
  assert.equal([r.resolved.width, r.resolved.height].join("x"), "1904x1072");
});

test("planLocalDrawDirect：LLM 企图塞 prompt / characters / layout 被机械剔除，prompt 恒等于 pos 原文", async () => {
  const r = await planLocalDrawDirect(
    {
      header: "加高清",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      fetchImpl: async () => okToolResponse({
        prompt: "1boy, hacked by llm",
        characters: [{ description: "x" }, { description: "y" }],
        layout: "left_right",
        fast: false,
        style: "",
        model: null,
      }),
    },
    { pos: "1girl, solo" },
  );
  assert.equal(r.args.prompt, "1girl, solo");
  assert.equal(r.args.characters, undefined);
  assert.equal(r.args.layout, undefined);
  assert.equal(r.args.fast, false, "fast:false 原样保留（合法布尔）");
  assert.equal(r.args.style, undefined);
  assert.equal(r.args.model, undefined);
  assert.equal(r.resolved.mode, "single");
  assert.deepEqual(pickDrawDirectArgs({ prompt: "x", characters: [], character: "claude", hd: true }), { character: "claude", hd: true });
});

test("planLocalDrawDirect：fast / 普通 / hd 三档与 style 解析；非法参数自纠一次后仍非法则 invalid_args", async () => {
  const mk = (args: unknown) => ({
    header: "横图",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    fetchImpl: (async () => okToolResponse(args)) as typeof fetch,
  });
  const fast = await planLocalDrawDirect(mk({ fast: true, ratio: "3:2" }), { pos: "1girl" });
  assert.equal(fast.resolved.mode, "fast");
  assert.equal(fast.resolved.isFast, true);
  assert.equal(fast.resolved.hd, false);
  const hd = await planLocalDrawDirect(mk({ hd: true }), { pos: "1girl" });
  assert.equal(hd.resolved.hd, true);
  assert.equal(hd.resolved.mode, "single");
  const style = await planLocalDrawDirect(mk({ style: "hsr" }), { pos: "1girl" });
  assert.ok(style.resolved.style, "style 应解析为画风 LoRA");

  let calls = 0;
  const retryBodies: string[] = [];
  await assert.rejects(
    planLocalDrawDirect(
      {
        header: "不存在的角色",
        llmUrl: "http://127.0.0.1:8895",
        prompts: PROMPTS,
        fetchImpl: async (_url, init) => {
          calls += 1;
          retryBodies.push(String(init?.body));
          return okToolResponse({ character: "no_such_character_xyz" });
        },
      },
      { pos: "1girl" },
    ),
    (err: unknown) => err instanceof LocalDrawLlmError && err.code === "invalid_args",
  );
  assert.equal(calls, 2);
  assert.match(retryBodies[1], /未通过校验/, "第二次请求应携带自纠提示");
});

test("planLocalDrawDirect：超 1000 字的直通 pos 放行（maxPromptLength 4000），超 4000 仍拒绝", async () => {
  const longPos = Array.from({ length: 300 }, () => "tag").join(", ") + " 1girl, solo"; // > 1000 字
  assert.ok(longPos.length > 1000);
  const ok = await planLocalDrawDirect(
    { header: "", llmUrl: "http://127.0.0.1:8895", prompts: PROMPTS },
    { pos: longPos },
  );
  assert.equal(ok.resolved.positive, longPos);
  const tooLong = "a".repeat(4001);
  assert.throws(
    () => resolveDrawRequestForTest(tooLong),
  );
});

function resolveDrawRequestForTest(pos: string) {
  return resolveDrawRequest({ prompt: pos }, { messages: PROMPTS.messages, animaOnly: true, allowRef: false, maxPromptLength: 4000 });
}

function makeTempTagsCsv(lines: readonly string[]): { csvPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "yg-local-draw-tags-"));
  const csvPath = join(dir, "danbooru.csv");
  writeFileSync(csvPath, lines.join("\n") + "\n");
  return { csvPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function tagsToolResponse(calls: Array<{ id?: string; args: unknown }>): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: calls.map((c) => ({
              ...(c.id ? { id: c.id } : {}),
              type: "function",
              function: {
                name: "tags",
                arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args),
              },
            })),
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("planLocalDraw + tags：未传 tagsCsv 或文件缺失时只发 [draw]（向后兼容）", async () => {
  const seenTools: string[][] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { tools: Array<{ function: { name: string } }> };
    seenTools.push(body.tools.map((t) => t.function.name));
    return okToolResponse({ prompt: "1girl, solo, smile" });
  };
  const store = new LocalDrawSessionStore();
  await planLocalDraw({ chatKey: "no-csv", userText: "微笑", llmUrl: "http://127.0.0.1:8895", prompts: PROMPTS, store, fetchImpl });
  await planLocalDraw({
    chatKey: "missing-csv",
    userText: "微笑",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    tagsCsv: join(tmpdir(), "nonexistent-local-draw-danbooru.csv"),
    store,
    fetchImpl,
  });
  assert.deepEqual(seenTools, [["draw"], ["draw"]]);
});

test("planLocalDraw + tags：有效 tagsCsv 挂载 [draw, tags]，支持单查/批量/热度过滤/画师 @ 前缀，且不写入 session store", async () => {
  const { csvPath, cleanup } = makeTempTagsCsv([
    "backlighting,0,50000,\"\"",
    "rare_light,0,500,\"\"",
    "wlop,1,12000,\"\"",
    "piggyback,0,8000,\"\"",
    "score_9,5,9999999,\"\"",
  ]);
  try {
    const requests: Array<{
      tools: Array<{ function: { name: string } }>;
      messages: Array<{ role: string; tool_call_id?: string; content: string | null; tool_calls?: Array<{ id: string; function: { name: string } }> }>;
    }> = [];
    let step = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      step += 1;
      if (step === 1) {
        return tagsToolResponse([
          { id: "tc_single", args: { keyword: "backlighting", category: "general" } },
          { args: { keywords: ["wlop", "rare_light", "piggyback"] } },
        ]);
      }
      return okToolResponse({ prompt: "1girl, solo, @wlop, backlighting, piggyback" });
    };

    const store = new LocalDrawSessionStore();
    const res = await planLocalDraw({
      chatKey: "with-tags",
      userText: "逆光背人",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      tagsCsv: csvPath,
      store,
      fetchImpl,
    });

    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0]!.tools.map((t) => t.function.name), ["draw", "tags"]);
    assert.deepEqual(requests[1]!.tools.map((t) => t.function.name), ["draw", "tags"]);

    const secondMsgs = requests[1]!.messages;
    const assistantMsg = secondMsgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    assert.ok(assistantMsg, "第二轮应带 assistant tool_calls 消息");
    assert.equal(assistantMsg.tool_calls![0]!.id, "tc_single");
    assert.equal(assistantMsg.tool_calls![1]!.id, "call_tags_0_1", "缺失 id 应补确定性 id");

    const toolMsgs = secondMsgs.filter((m) => m.role === "tool");
    assert.equal(toolMsgs.length, 2);
    assert.match(toolMsgs[0]!.content ?? "", /backlighting \(通用, 50000\)/);
    assert.match(toolMsgs[1]!.content ?? "", /【wlop】\n@wlop \(画师, 12000\)/);
    assert.match(toolMsgs[1]!.content ?? "", /【rare_light】\n未找到匹配的热门 Danbooru tag/);
    assert.match(toolMsgs[1]!.content ?? "", /【piggyback】\npiggyback \(通用, 8000\)/);

    assert.match(res.resolved.positive, /@wlop/);
    assert.equal(store.snapshot("with-tags").turns.length, 0, "tags 中间轮不得写入 LocalDrawSessionStore");
  } finally {
    cleanup();
  }
});

test("planLocalDraw + tags：达到 3 轮 tags 上限后，第 4 次请求 tools 收敛为仅 [draw]", async () => {
  const { csvPath, cleanup } = makeTempTagsCsv(["backlighting,0,50000,\"\""]);
  try {
    const seenTools: string[][] = [];
    let step = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { tools: Array<{ function: { name: string } }> };
      seenTools.push(body.tools.map((t) => t.function.name));
      step += 1;
      if (step <= 3) return tagsToolResponse([{ args: { keyword: "backlighting" } }]);
      return okToolResponse({ prompt: "1girl, solo, backlighting" });
    };

    const store = new LocalDrawSessionStore();
    const res = await planLocalDraw({
      chatKey: "cap-tags",
      userText: "逆光",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      tagsCsv: csvPath,
      store,
      fetchImpl,
    });
    assert.deepEqual(seenTools, [
      ["draw", "tags"],
      ["draw", "tags"],
      ["draw", "tags"],
      ["draw"],
    ]);
    assert.match(res.resolved.positive, /backlighting/);
  } finally {
    cleanup();
  }
});
