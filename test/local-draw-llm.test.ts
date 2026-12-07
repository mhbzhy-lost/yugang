import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("buildAnimaCatalog / planLocalDraw：目录列全 17 套爱莉变体，variant 经 /draw 机械注入", async () => {
  const vars = buildAnimaCatalogVars();
  const elysiaLine = vars.characters.split("\n").find((l) => l.startsWith("- elysia |"))!;
  for (const variant of ["Miss Pink Elf♪", "Summer 2026", "Golden Courtyard"]) assert.ok(elysiaLine.includes(variant), `缺 ${variant}`);
  assert.doesNotMatch(elysiaLine, /触发词|ElysiaHi3, /);
  assert.match(vars.characters.split("\n").find((l) => l.startsWith("- eden |"))!, /Evening Gown/);
  assert.doesNotMatch(renderTemplate(PROMPTS.drawer, buildFullCatalog()), /\{\{/);

  const store = new LocalDrawSessionStore();
  const r = await planLocalDraw({
    chatKey: "variant",
    userText: "画穿黄金庭院的爱莉",
    llmUrl: "http://127.0.0.1:8895",
    prompts: PROMPTS,
    store,
    fetchImpl: async () => okToolResponse({ prompt: "1girl, solo, garden", character: "elysia", variant: "黄金庭院", clothes: true }),
  });
  assert.match(r.resolved.role!.inject, /Ely_Svt/);
  assert.doesNotMatch(r.resolved.role!.inject, /Ely_One/);
  // schema 与提示词都登记了 variant / clothes / shoes，且不再有 outfit
  const propsOf = (schema: unknown): Record<string, Record<string, unknown>> =>
    (schema as { parameters: { properties: Record<string, Record<string, unknown>> } }).parameters.properties;
  const top = propsOf(PROMPTS.drawerToolSchema);
  assert.equal(Object.hasOwn(top, "outfit"), false);
  assert.deepEqual([top["variant"]!.type, top["clothes"]!.type, top["shoes"]!.type], ["string", "boolean", "boolean"]);
  assert.match(PROMPTS.drawer, /`variant`/);
  assert.match(PROMPTS.drawer, /`clothes: true`/);
  assert.match(PROMPTS.drawer, /`shoes: true`/);
  assert.doesNotMatch(PROMPTS.drawer, /outfit/);
  assert.match(PROMPTS.drawLlm, /`variant`/);
  assert.match(PROMPTS.drawLlm, /`clothes: true`/);
  assert.match(PROMPTS.drawLlm, /`shoes: true`/);
  assert.doesNotMatch(PROMPTS.drawLlm, /outfit/);
  const animaSchema = (PROMPTS.drawLlmToolSchema as { parameters: { properties: Record<string, { items?: { properties: Record<string, unknown> } }> } }).parameters;
  const itemProps = animaSchema.properties.characters!.items!.properties;
  for (const key of ["variant", "clothes", "shoes"]) {
    assert.ok(animaSchema.properties[key] && itemProps[key], key);
    assert.equal(Object.hasOwn(itemProps, "outfit"), false);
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

test("buildAnimaCatalog / planLocalDraw：目录不列鞋段；clothes / shoes 开关（人物 + 衣服 + 鞋）经 /draw 与 /draw-direct 机械合并注入；三份工具 Schema 的 variant / clothes / shoes 均为干净标量", async () => {
  // 1. 目录：碧蓝档案角色只列衣服 / 变体段，用「、」分隔；「鞋 / …」独立鞋段不再列出（由 shoes: true 控制），不混入人物基础段与英文触发词
  const vars = buildAnimaCatalogVars(undefined, "画优香穿默认服装和默认的鞋");
  const yuukaLine = vars.characters.split("\n").find((l) => l.startsWith("- yuuka |"))!;
  assert.match(yuukaLine, /变体:默认服装、体操服、睡衣、C108 泳装、偶像装、舰长服/);
  assert.doesNotMatch(yuukaLine, /鞋 \/ /);
  assert.doesNotMatch(yuukaLine, /触发词|1girl, black halo/);
  // 只有一套「默认服装」的角色不列变体（全量目录里查）
  const castoriceLine = buildAnimaCatalogVars().characters.split("\n").find((l) => l.startsWith("- castorice |"))!;
  assert.doesNotMatch(castoriceLine, /变体:|触发词/);

  const yuuka = listCharacters("bluearchive").find((e) => e.key === "yuuka")!;
  const hasumi = listCharacters("bluearchive").find((e) => e.key === "hasumi")!;
  const sec = (entry: typeof yuuka, title: string) => entry.sections.find((s) => s.title === title)!;
  const trim = (s: string) => s.replace(/,\s*$/, "");
  // 并入 draw 工具专属文案，draw_variant / draw_clothes_type 等回执有真实文案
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

  // 2. /draw：clothes + shoes = 人物特征 + 默认服装 + 默认鞋按序合并，一次规划到位
  const full = `${yuuka.inject}, ${trim(sec(yuuka, "默认服装").tags)}, ${trim(sec(yuuka, "鞋 / 默认服装").tags)}`;
  const r = await plan("clothes-shoes", { prompt: "1girl, solo, full body", character: "yuuka", clothes: true, shoes: true });
  assert.equal(r.resolved.role!.inject, full);
  assert.ok(full.endsWith("black ankle boots"), full);
  // 只要衣服不注鞋；只要鞋不注衣服
  const r1 = await plan("clothes-only", { prompt: "1girl, solo", character: "yuuka", clothes: true });
  assert.equal(r1.resolved.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "默认服装").tags)}`);
  assert.doesNotMatch(r1.resolved.role!.inject, /boots/);
  const rs = await plan("shoes-only", { prompt: "1girl, solo, feet", character: "yuuka", shoes: true });
  assert.equal(rs.resolved.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "鞋 / 默认服装").tags)}`);
  assert.doesNotMatch(rs.resolved.role!.inject, /hooded jacket/);
  // 省略三项：只注人物特征
  const r0 = await plan("parts-omit", { prompt: "1girl, solo", character: "yuuka" });
  assert.equal(r0.resolved.role!.inject, yuuka.inject);
  // 变体只选定皮肤：只传 variant 不穿衣；variant + clothes 穿该套衣服；再加 shoes 自动匹配「鞋 / 体操服」
  const rv0 = await plan("variant-only", { prompt: "1girl, solo", character: "yuuka", variant: "体操服" });
  assert.equal(rv0.resolved.role!.inject, yuuka.inject, "只传 variant 不注衣服");
  const rv1 = await plan("variant-clothes", { prompt: "1girl, solo", character: "yuuka", variant: "体操服", clothes: true });
  assert.equal(rv1.resolved.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "体操服").tags)}`);
  const rv = await plan("variant", { prompt: "1girl, solo", character: "yuuka", variant: "体操服", clothes: true, shoes: true });
  assert.equal(rv.resolved.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "体操服").tags)}, ${trim(sec(yuuka, "鞋 / 体操服").tags)}`);
  const rv2 = await plan("variant-shoes", { prompt: "1girl, solo", character: "yuuka", variant: "体操服", shoes: true });
  assert.equal(rv2.resolved.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "鞋 / 体操服").tags)}`, "variant + shoes 不传 clothes 只注该变体的鞋");
  // 双人：characters[i] 的 variant / clothes / shoes 同样生效且各侧独立
  const rm = await plan("parts-multi", {
    prompt: "2girls",
    characters: [
      { character: "yuuka", variant: "体操服", clothes: true, shoes: true, description: "smiling" },
      { character: "hasumi", variant: "泳装", description: "sitting" },
    ],
  });
  assert.equal(rm.resolved.parts![0]!.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "体操服").tags)}, ${trim(sec(yuuka, "鞋 / 体操服").tags)}`);
  assert.equal(rm.resolved.parts![1]!.role!.inject, hasumi.inject, "只传 variant 的一侧只注人物特征");
  // 未知变体：报错并列出可用变体名（不含鞋段）
  await assert.rejects(
    () => plan("variant-unknown", { prompt: "1girl, solo", character: "yuuka", variant: "不存在的鞋" }),
    (err: unknown) => err instanceof LocalDrawLlmError && /没有这个变体：不存在的鞋/.test(err.message) && /可用变体：默认服装 · 体操服/.test(err.message) && !/鞋 \//.test(err.message),
  );
  // 类型错误：交给规划器自纠（两次仍错则拒绝）
  await assert.rejects(
    () => plan("clothes-bad-type", { prompt: "1girl, solo", character: "yuuka", clothes: "true" }),
    (err: unknown) => err instanceof LocalDrawLlmError && /clothes 开关必须是 true 或 false/.test(err.message),
  );
  await assert.rejects(
    () => plan("variant-bad-type", { prompt: "1girl, solo", character: "yuuka", variant: ["体操服"] }),
    (err: unknown) => err instanceof LocalDrawLlmError && /variant 必须是变体名字符串/.test(err.message),
  );
  // 回执 key 一个不少
  for (const key of ["draw_variant", "draw_variant_type", "draw_variant_requires_character", "draw_clothes_type", "draw_shoes_type", "draw_part_requires_character"]) assert.ok(messages[key], key);

  // 3. /draw-direct：pickDrawDirectArgs 原样透传 variant / clothes / shoes（剔除 prompt / characters），planLocalDrawDirect 合并注入
  assert.deepEqual(pickDrawDirectArgs({ character: "yuuka", variant: "体操服", clothes: false, shoes: true, ratio: "16:9", prompt: "evil", characters: [], outfit: ["默认服装"] }), {
    character: "yuuka",
    variant: "体操服",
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
  assert.deepEqual([directSchema["variant"]!.type, directSchema["clothes"]!.type, directSchema["shoes"]!.type], ["string", "boolean", "boolean"]);
  assert.equal(Object.hasOwn(directSchema, "outfit"), false);
  assert.equal(Object.hasOwn(directSchema, "prompt"), false);
  assert.equal(Object.hasOwn(directSchema, "characters"), false);
  // draw-direct 的 header 也能换皮肤：variant + clothes 穿该套衣服，shoes: true 匹配套装鞋
  const dv = await planLocalDrawDirect(
    { header: "优香 穿体操服 要鞋", llmUrl: "http://127.0.0.1:8895", prompts: PROMPTS, fetchImpl: async () => okToolResponse({ character: "yuuka", variant: "体操服", clothes: true, shoes: true }) },
    { pos: "1girl, solo" },
  );
  assert.equal(dv.resolved.role!.inject, `${yuuka.inject}, ${trim(sec(yuuka, "体操服").tags)}, ${trim(sec(yuuka, "鞋 / 体操服").tags)}`);

  // 4. 三份工具 Schema（drawer / draw-llm / draw-direct）的 variant / clothes / shoes 一致：干净标量（string / boolean / boolean），无 anyOf；双人项同样升级
  const propsOf = (schema: unknown): Record<string, Record<string, unknown>> =>
    (schema as { parameters: { properties: Record<string, Record<string, unknown>> } }).parameters.properties;
  const itemsOf = (prop: Record<string, unknown>): Record<string, Record<string, unknown>> =>
    (prop["items"] as { properties: Record<string, Record<string, unknown>> }).properties;
  for (const schema of [PROMPTS.drawerToolSchema, PROMPTS.drawLlmToolSchema, PROMPTS.drawDirectToolSchema]) {
    const props = propsOf(schema);
    assert.equal(Object.hasOwn(props, "outfit"), false);
    assert.deepEqual([props["variant"]!.type, props["clothes"]!.type, props["shoes"]!.type], ["string", "boolean", "boolean"]);
    for (const key of ["variant", "clothes", "shoes"]) {
      assert.equal(Object.hasOwn(props[key]!, "anyOf"), false, `${key} 不得用 anyOf`);
      assert.ok(String(props[key]!.description).length > 10, `${key} 缺说明`);
    }
    assert.match(String(props["clothes"]!.description), /默认 false/);
    assert.match(String(props["shoes"]!.description), /默认 false/);
    assert.match(String(props["variant"]!.description), /须同时传 clothes: true/);
    assert.doesNotMatch(String(props["variant"]!.description) + String(props["clothes"]!.description), /自动穿上|不必再传 clothes/, "不得再暗示传了 variant 会自动穿衣");
    assert.match(String(props["clothes"]!.description), /必须搭配 character/);
  }
  for (const schema of [PROMPTS.drawerToolSchema, PROMPTS.drawLlmToolSchema]) {
    const itemProps = itemsOf(propsOf(schema)["characters"]!);
    assert.equal(Object.hasOwn(itemProps, "outfit"), false);
    assert.deepEqual([itemProps["variant"]!.type, itemProps["clothes"]!.type, itemProps["shoes"]!.type], ["string", "boolean", "boolean"]);
  }
  // 5. 提示词：讲清四字段分工（character 默认只注人物 / clothes 原皮衣服 / shoes 原皮鞋 / variant 选皮肤），正例覆盖三种用法
  for (const md of [PROMPTS.drawer, PROMPTS.drawLlm]) {
    assert.match(md, /角色四字段分工/);
    assert.match(md, /默认只注人物特征，不注衣服和鞋/);
    assert.match(md, /`clothes: true, shoes: true`/);
    assert.match(md, /换皮肤传 `variant`（如 `"泳装"`）\+ `clothes: true`/);
    assert.match(md, /只要原皮鞋传 `shoes: true`/);
    assert.match(md, /两者永远默认 `false`、各自独立/);
    assert.doesNotMatch(md, /outfit|鞋 \/ 默认服装|头饰|自动穿上|不必再传 clothes/);
    // 正例覆盖三种用法：只注人物（不传 variant / clothes / shoes）、穿默认衣服 + 鞋、换皮肤（variant + clothes: true）
    assert.match(md, /"character":"hasumi","clothes":true,"shoes":true/);
    assert.match(md, /"character":"elysia","variant":"Herrscher of Human: Ego","clothes":true/);
    assert.doesNotMatch(md, /"variant":"[^"]+","prompt"/, "换皮肤正例必须带 clothes: true");
  }
  assert.match(PROMPTS.drawer, /"character":"astra_yao","fast":true,"prompt"/);
  assert.match(PROMPTS.drawLlm, /"character":"elysia","prompt":"1girl, solo, smile, outdoors/);
  assert.match(PROMPTS.drawDirectLlm, /角色四字段分工/);
  assert.match(PROMPTS.drawDirectLlm, /三个字段全部省略/);
  assert.match(PROMPTS.drawDirectLlm, /`clothes` \/ `shoes` 永远默认 false、各自独立/);
  assert.doesNotMatch(PROMPTS.drawDirectLlm, /outfit|鞋 \/ 默认服装|自动穿上|不必再传 clothes/);
  assert.match(PROMPTS.drawDirectLlm, /"character":"yuuka","variant":"体操服","clothes":true,"shoes":true/);
  assert.match(PROMPTS.drawDirectLlm, /"character":"hasumi","clothes":true,"shoes":true/);
  assert.match(PROMPTS.drawDirectLlm, /"character":"astra_yao","fast":true/);
  const tagsMd = readFileSync(join(ROOT, "src", "tools", "tags", "TOOL.md"), "utf8");
  assert.match(tagsMd, /「人物 \/ 衣服 \/ 鞋」三个粒度/);
  assert.match(tagsMd, /默认服装和默认的鞋/);
  assert.match(tagsMd, /机械注入/);
  assert.doesNotMatch(tagsMd, /outfit/);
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
  assert.equal([r.resolved.width, r.resolved.height].join("x"), "1152x1536");
});

test("planLocalDrawDirect：非空 header 只把 header 发给本地 LLM，pos / neg 原文绝不进入请求体；header 可选 character + variant + clothes + shoes", async () => {
  const bodies: string[] = [];
  const r = await planLocalDrawDirect(
    {
      header: "claude 换主装 16:9 高清",
      llmUrl: "http://127.0.0.1:8895",
      prompts: PROMPTS,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body));
        return okToolResponse({ character: "claude", variant: "[Main outfit / 正面全身]", clothes: true, ratio: "16:9", hd: true });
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
  assert.deepEqual(body.messages.slice(1).map((m) => [m.role, m.content]), [["user", "claude 换主装 16:9 高清"]]);
  const props = body.tools[0].function.parameters.properties ?? {};
  assert.equal(Object.hasOwn(props, "prompt"), false);
  assert.equal(Object.hasOwn(props, "characters"), false);
  assert.equal(Object.hasOwn(props, "outfit"), false);
  for (const k of ["character", "variant", "clothes", "shoes", "style", "ratio", "model", "fast", "hd"]) assert.ok(k in props, k);
  // 参数解析与 LoRA / 词表注入
  assert.equal(r.args.prompt, "1girl, SECRET_POS_XYZ, standing");
  assert.equal(r.args.character, "claude");
  assert.equal(r.args.variant, "[Main outfit / 正面全身]");
  assert.equal(r.args.clothes, true);
  assert.equal(r.args.hd, true);
  const claude = listCharacters("aigirls").find((e) => e.key === "claude")!;
  const claudeMain = claude.sections.find((s) => s.title === "[Main outfit / 正面全身]")!;
  assert.equal(r.resolved.role?.inject, `${claude.inject}, ${claudeMain.tags.replace(/,\s*$/, "")}`, "variant 命中的段机械注入");
  assert.ok(r.resolved.role, "character 应解析为角色 LoRA");
  assert.equal(r.resolved.hd, true);
  assert.equal([r.resolved.width, r.resolved.height].join("x"), "1792x1008");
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
