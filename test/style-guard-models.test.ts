/**
 * 弱模型拐杖总闸（fish.config.json 的 styleGuardModels）：
 *  - 配置校验与匹配语义与 uncensoredModels 完全同构（provider/modelId、provider/*、provider，缺省 []）；
 *  - Router 提示词解耦：`hint` 常驻基础 prompt（消息拓扑解缠 + 超视距前情），`directive` 归 style-guard.md（受 styleGuardModels 门控）；
 *  - say_words 命中时才启用自由拍 40 字 / 6 段硬上限与机械拆气泡；未命中时三项全关，
 *    但 stripTrailingPeriod、链接白名单与复读拦截等硬护栏对全模型照常生效。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  FISH_CONFIG_FIELDS,
  checkStyleGuardModels,
  checkUncensoredModels,
  isStyleGuardModel,
  isUncensoredModel,
} from "../src/fish-config.ts";
import { stripRouterStyleDirective } from "../src/app/group-router.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

const prompts = loadPrompts(PROMPT_ROOT);

test("styleGuardModels：校验与 uncensoredModels 完全同构（非数组 / 空数组 / 非法项 / 去重）", () => {
  assert.equal(checkStyleGuardModels("x").ok, false, "非数组一律拒");
  assert.deepEqual(checkStyleGuardModels([]), { ok: true, value: [] });
  const mixed = checkStyleGuardModels(["google-vertex/gemini-helium", " google-vertex/* ", "openai", "openai"]);
  assert.equal(mixed.ok, true);
  assert.deepEqual(mixed.value, ["google-vertex/gemini-helium", "google-vertex/*", "openai"], "trim + 去重保留顺序");
  assert.ok((mixed.problems ?? []).length === 0);
  const partial = checkStyleGuardModels(["openai/gpt-4", "a/b/c", 42]);
  assert.equal(partial.ok, true, "部分非法仍放行并回报 problems");
  assert.deepEqual(partial.value, ["openai/gpt-4"]);
  assert.equal((partial.problems ?? []).length, 2);
  assert.equal(checkStyleGuardModels(["a/b/c"]).ok, false, "全部非法整块拒");
  assert.deepEqual(checkUncensoredModels(["openai/gpt-4"]), { ok: true, value: ["openai/gpt-4"] }, "uncensored 语义未被改坏");
});

test("isStyleGuardModel：provider/modelId、provider/*、provider 三形态，缺省 [] 全部不命中", () => {
  assert.equal(isStyleGuardModel(["google-vertex/gemini-helium"], "google-vertex", "gemini-helium"), true);
  assert.equal(isStyleGuardModel(["google-vertex/gemini-helium"], "google-vertex", "gemini-pro"), false);
  assert.equal(isStyleGuardModel(["google-vertex/*"], "google-vertex", "gemini-helium"), true);
  assert.equal(isStyleGuardModel(["google-vertex"], "google-vertex", "gemini-helium"), true);
  assert.equal(isStyleGuardModel([], "google-vertex", "gemini-helium"), false, "缺省 [] = 强模型全部关闭");
  assert.equal(isStyleGuardModel(["openai/*"], "google-vertex", "gemini-helium"), false);
  assert.equal(isStyleGuardModel(["google-vertex"], undefined, "gemini-helium"), false, "provider 缺失不命中");
  assert.equal(isUncensoredModel(["openai"], "openai", "gpt-4"), true, "uncensored 匹配语义保持不变");
});

test("fish.config.json 受控字段：styleGuardModels 以 restart 生效登记", () => {
  const spec = FISH_CONFIG_FIELDS.find((field) => field.name === "styleGuardModels");
  assert.ok(spec, "字段必须在受控白名单里");
  assert.equal(spec.effect, "restart");
});

test("Router 提示词解耦：hint 常驻基础 prompt，directive 归 styleGuardModels 独立文件", () => {
  assert.match(prompts.groupRouter, /## 可选字段 hint/, "hint 协议常驻基础 Router prompt");
  assert.doesNotMatch(prompts.groupRouter, /`directive`/, "directive 协议不常驻基础 prompt");
  assert.doesNotMatch(prompts.groupRouter, /\[输出建议\]/, "动态触发开关已下线");
  assert.match(prompts.groupRouterStyleGuard, /`directive`/, "directive 归 styleGuardModels 独立文件");
  assert.match(prompts.styleGuard, /40 字/, "弱模型静态拐杖落在 prompt/style-guard.md");
});

test("Router 输出侧硬闸：stripRouterStyleDirective 只剥 directive，hint 常开不受影响", () => {
  const speaker = { route: "speaker", reason: "r", hint: "接梗", directive: "若开口，建议短句" } as const;
  assert.deepEqual(stripRouterStyleDirective(speaker), { route: "speaker", reason: "r", hint: "接梗" });
  const worker = { route: "worker", reason: "r", task: "t" } as const;
  assert.equal(stripRouterStyleDirective(worker), worker);
  assert.deepEqual(stripRouterStyleDirective({ route: "speaker", reason: "r" }), { route: "speaker", reason: "r" });
});

const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
mergeToolMessages(manifests, prompts.messages);
const manifest = manifests.get("say_words")!;
const mediaRoot = join(REPO_ROOT, "var", "sandbox", "test-media");

function makeHarness(convId: string, opts: { guard: boolean; mentionsBot?: boolean }) {
  const queued: OutboundPayload[] = [];
  const tool = createSayWordsTool(manifest, {
    prompts,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    mediaRoot,
    now: () => 1_766_000_000_000,
    chatKeyOf: () => "qq:group:10001",
    membersOf: async () => [{ userId: "123456", nickname: "阿蓝" }],
    isStyleGuardModelOf: () => opts.guard,
    triggerOf: () => ({
      messageId: "500",
      mentionsBot: opts.mentionsBot ?? false,
      userId: "123456",
      kind: opts.mentionsBot === true ? "answer" : "ambient",
      quoteIds: new Set(["500"]),
    }),
  })!;
  let callSeq = 0;
  const api = {
    conversationId: convId,
    get callId() {
      callSeq += 1;
      return `c${callSeq}`;
    },
    snapshot: async () => ({ run: { inputs: ["r1"] } }),
    commit: async (fn: (tx: unknown) => Promise<void>) => {
      await fn({ doc: async () => ({ queue: queued }), appendEntry: async () => {} });
    },
  };
  return {
    run: async (args: { replies: { messages: string[]; quoteMsgId?: string; mentions?: string[] }[] }) => {
      await tool.execute(args as never, api as never, BACKGROUND_CONTEXT);
      return queued;
    },
  };
}

const LONG_FREE = "字".repeat(45);
const MANY_SEGMENTS = "一，二，三，四，五，六，七";
const SINGLE_CHAR_OPENER = "诶？要退订的是我？不准退喵";

test("say_words：未命中 styleGuardModels 时自由拍 40 字 / 6 段硬上限与机械拆气泡全部关闭", async () => {
  const long = makeHarness("c-sg-off-long", { guard: false });
  const longOut = await long.run({ replies: [{ messages: [LONG_FREE] }] });
  assert.deepEqual(longOut.map((p) => p.items), [[LONG_FREE]], "强模型自由拍 >40 字不拒发");

  const segments = makeHarness("c-sg-off-segments", { guard: false });
  const segOut = await segments.run({ replies: [{ messages: [MANY_SEGMENTS] }] });
  assert.deepEqual(segOut.map((p) => p.items), [[MANY_SEGMENTS]], "强模型自由拍 >6 段不拒发");

  const opener = makeHarness("c-sg-off-opener", { guard: false });
  const openerOut = await opener.run({ replies: [{ messages: [SINGLE_CHAR_OPENER] }] });
  assert.deepEqual(openerOut.map((p) => p.items), [[SINGLE_CHAR_OPENER]], "强模型单字起手不拆气泡");
});

test("say_words：命中 styleGuardModels 时三项机械拐杖照旧生效", async () => {
  const long = makeHarness("c-sg-on-long", { guard: true });
  await assert.rejects(long.run({ replies: [{ messages: [LONG_FREE] }] }), /40/, "弱模型自由拍 >40 字拒发");

  const segments = makeHarness("c-sg-on-segments", { guard: true });
  await assert.rejects(segments.run({ replies: [{ messages: [MANY_SEGMENTS] }] }), "弱模型自由拍 >6 段拒发");

  const opener = makeHarness("c-sg-on-opener", { guard: true });
  const openerOut = await opener.run({ replies: [{ messages: [SINGLE_CHAR_OPENER] }] });
  assert.deepEqual(openerOut.map((p) => p.items), [["诶？"], ["要退订的是我？不准退喵"]], "弱模型单字起手必拆");
});

test("say_words：未命中 styleGuardModels 时硬护栏（去句末句号 / 外链白名单 / 复读拦截）仍对全模型生效", async () => {
  const period = makeHarness("c-sg-off-period", { guard: false });
  const periodOut = await period.run({ replies: [{ messages: ["好的。"] }] });
  assert.deepEqual(periodOut.map((p) => p.items), [["好的"]], "stripTrailingPeriod 继续对全模型生效");

  const link = makeHarness("c-sg-off-link", { guard: false });
  await assert.rejects(link.run({ replies: [{ messages: ["看看 https://not-seen.test/x"] }] }), "未登记外链照旧拒发");

  const dupe = makeHarness("c-sg-off-dupe", { guard: false });
  await dupe.run({ replies: [{ messages: ["这句话只说一遍"] }] });
  await assert.rejects(dupe.run({ replies: [{ messages: ["这句话只说一遍"] }] }), "复读拦截照旧生效");
});
