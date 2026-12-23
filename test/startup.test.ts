/**
 * 启动级错误的门禁：用 tsc 做一次「不使用未声明变量 / 不重复声明 / 不提前使用」的检查。
 *
 * 为什么需要它：src/index.ts 是入口脚本，`npm test` 不会加载它，所以
 *   - 重复声明（TS2451）
 *   - 用了没声明的变量（TS2304，今晚 silentRounds 就栽在这）
 *   - 块级变量在声明前使用（TS2448/TS2454，watchedByChatKey 栽在这）
 * 这些错误测试全绿、部署才炸。
 *
 * 只拦这几类：仓库历史遗留的类型错误有上百条（pi-durable 的泛型推断），
 * 不在本次治理范围，别的诊断码一律忽略。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { isAgentConfigAligned, installStartupMigrations } from "../src/fish/startup.ts";
import { AGENT_MAX_TURNS } from "../src/fish/types.ts";

const FATAL = new Set(["TS2304", "TS2448", "TS2454", "TS2451", "TS2552"]);

test("入口脚本能通过「未声明/重复声明/提前使用」检查", () => {
  const tsc = join(process.cwd(), "node_modules", ".bin", "tsc");
  const result = spawnSync(
    tsc,
    [
      "--noEmit",
      "--skipLibCheck",
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--target",
      "es2022",
      "--allowImportingTsExtensions",
      "--noImplicitAny",
      "false",
      "src/index.ts",
    ],
    { encoding: "utf8", timeout: 120_000 },
  );

  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const fatal = output
    .split("\n")
    .filter((line) => /error TS\d+/.test(line))
    .filter((line) => {
      const code = /error (TS\d+)/.exec(line)?.[1];
      return code !== undefined && FATAL.has(code);
    });

  assert.deepEqual(fatal, [], `入口脚本有启动级错误：\n${fatal.join("\n")}`);
});

const MODEL = { provider: "faux", modelId: "faux-1" };

/**
 * 假 harness：ChatsDoc 快照固定；事务内 `tx.doc` 返回每个会话的持久草稿，并以 Proxy 记录写入——
 * `configure` 的 applyChange 必然触发 set / deleteProperty（哪怕写入的是相等值），而启动迁移的纯判等读取不会，
 * 因此 `configured` 恰好是被 configure 过的会话（无条件 configure 时长度等于会话数）。
 */
function fakeHarness(chats: Record<string, number>, drafts = new Map<number, Record<string, unknown>>()) {
  const configured: number[] = [];
  let commitCalls = 0;
  const mark = (convId: number) => {
    if (!configured.includes(convId)) configured.push(convId);
  };
  const harness = {
    async snapshot() {
      return { chats };
    },
    async conversation(id: number) {
      return { id };
    },
    async commit(fn: (tx: unknown) => Promise<void>) {
      commitCalls += 1;
      await fn({
        async doc(_token: unknown, convId: number) {
          let draft = drafts.get(convId);
          if (draft === undefined) {
            draft = {};
            drafts.set(convId, draft);
          }
          return new Proxy(draft, {
            set(target, key, value) {
              mark(convId);
              target[key] = value;
              return true;
            },
            deleteProperty(target, key) {
              mark(convId);
              delete target[key];
              return true;
            },
          });
        },
      });
    },
  };
  return { harness, drafts, configured, commitCalls: () => commitCalls };
}

async function runMigration(
  fake: ReturnType<typeof fakeHarness>,
  options: Record<string, unknown>,
  registered: Map<string, ToolRegistration> = new Map(),
): Promise<Map<string, string>> {
  const conversationModelCache = new Map<string, string>();
  await installStartupMigrations({
    harness: fake.harness as never,
    options: options as never,
    personaExtensions: new Map(),
    registered,
    ctx: BACKGROUND_CONTEXT,
    conversationModelCache,
  } as never);
  return conversationModelCache;
}

function reg(name: string): [string, ToolRegistration] {
  return [name, { name } as ToolRegistration];
}

/** 与启动目标完全一致的 pi.agent 草稿（群聊键：fail-closed 剔除 config；无 modelTools）。 */
function alignedDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: { ...MODEL }, maxTurns: AGENT_MAX_TURNS, tools: { remove: ["config"] }, ...overrides };
}

function withoutKey(draft: Record<string, unknown>, key: string): Record<string, unknown> {
  delete draft[key];
  return draft;
}

test("installStartupMigrations 将多会话 configure 合并进单次事务提交", async () => {
  const fake = fakeHarness({ "qq:group:1": 101, "qq:group:2": 102, "qq:group:3": 103 });

  await runMigration(fake, { model: MODEL }, new Map([reg("config")]));

  assert.equal(fake.commitCalls(), 1, "多会话 configure 应合并为单次事务提交");
  assert.deepEqual(fake.configured, [101, 102, 103], "库中尚无 AgentDoc 的会话全部需要 configure");
  // 工具面与建会话同口径：群聊键 fail-closed 剔除已注册的 config，旧库 modelTools 残留被 null 清除
  for (const draft of fake.drafts.values()) {
    assert.deepEqual(draft.tools, { remove: ["config"] });
    assert.equal("modelTools" in draft, false, "modelTools: null 应删除字段而非写入");
  }
});

test("installStartupMigrations 按会话各自的模型对齐：modelForChat 收到剥离 #人格 的 chatKey，未配置会话回落全局，仍单事务提交", async () => {
  const asked: string[] = [];
  const fake = fakeHarness({ "qq:group:111": 101, "qq:group:222#爱莉希雅": 102, "qq:private:999": 103 });

  await runMigration(fake, {
    model: { provider: "faux", modelId: "faux-global" },
    thinkingLevel: "low",
    modelForChat: (chatKey: string) => {
      asked.push(chatKey);
      return chatKey === "qq:group:111" || chatKey === "qq:group:222"
        ? { model: { provider: "faux", modelId: "faux-222" }, thinkingLevel: "high" }
        : { model: { provider: "faux", modelId: "faux-global" } };
    },
  });

  assert.equal(fake.commitCalls(), 1, "多会话 configure 仍应合并为单次事务提交");
  assert.deepEqual(asked, ["qq:group:111", "qq:group:222", "qq:private:999"], "查表前先剥离 #人格 后缀");
  const { drafts } = fake;
  assert.deepEqual(drafts.get(101)?.model, { provider: "faux", modelId: "faux-222" });
  assert.equal(drafts.get(101)?.thinkingLevel, "high");
  assert.deepEqual(drafts.get(102)?.model, { provider: "faux", modelId: "faux-222" }, "带人格后缀的会话键按所在群解析");
  assert.equal(drafts.get(102)?.thinkingLevel, "high");
  assert.deepEqual(drafts.get(103)?.model, { provider: "faux", modelId: "faux-global" });
  assert.equal(drafts.get(103)?.thinkingLevel, "low", "未覆盖的会话：model 与 thinkingLevel 都回落全局");
});

test("installStartupMigrations 在全局与分群均未设 thinkingLevel 时写 null 清除库中残留旧档位", async () => {
  const fake = fakeHarness({ "qq:group:111": 101 }, new Map([[101, { thinkingLevel: "high" }]]));

  await runMigration(fake, {
    model: { provider: "faux", modelId: "faux-global" },
    modelForChat: () => ({ model: { provider: "faux", modelId: "faux-global" } }),
  });

  assert.equal("thinkingLevel" in fake.drafts.get(101)!, false, "未配置 thinkingLevel 时应通过 null 清除旧残留");
});

test("isAgentConfigAligned：只有 model / thinkingLevel / maxTurns / tools 全字段精确相等且无 modelTools 残留才为 true", () => {
  const target = { model: MODEL, thinkingLevel: null, maxTurns: AGENT_MAX_TURNS, tools: { remove: [{ name: "config" } as ToolRegistration] } };
  assert.equal(isAgentConfigAligned(undefined, target), false, "库中还没有 AgentDoc → 不一致");
  assert.equal(isAgentConfigAligned(alignedDraft(), target), true, "全字段一致");
  assert.equal(isAgentConfigAligned(withoutKey(alignedDraft(), "tools"), target), false, "目标 { remove } 而字段缺失");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: ["look", "config"] }, target), false, "旧 string[] 形态");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: ["config", "watch"] } }, target), false, "remove 集合不同");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: ["config", "config"] } }, target), false, "库中 remove 有重复项不算精确一致");

  const nullTools = { ...target, tools: null };
  assert.equal(isAgentConfigAligned(withoutKey(alignedDraft(), "tools"), nullTools), true, "目标 null：仅字段不存在才一致");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: [] } }, nullTools), false);
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: ["look"] }, nullTools), false);

  const sorted = { ...target, tools: { remove: [{ name: "watch" } as ToolRegistration, { name: "config" } as ToolRegistration] } };
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: ["config", "watch"] } }, sorted), true, "remove 集合顺序无关");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: ["watch", "config"] } }, sorted), true);
});

test("isAgentConfigAligned：tools 为 null / { add } / 字符串 remove / 多余键等异常或旧形态一律安全判为不一致（交 configure 自愈），绝不抛 TypeError", () => {
  const target = { model: MODEL, thinkingLevel: null, maxTurns: AGENT_MAX_TURNS, tools: { remove: [{ name: "config" } as ToolRegistration] } };
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: null }, target), false, "旧库 tools: null");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { add: ["read"] } }, target), false, "旧库 { add } 形态");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: "config" } }, target), false, "remove 不是字符串数组");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: ["config"], extra: 1 } }, target), false, "多余键：configure 重写后字段不会逐字相同");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: [1] } }, target), false, "非字符串名字");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: {} }, target), false, "空对象（无 remove）");
  // 目标数组形态 / null 形态遇到同样的异常值同样安全
  const asArray = { ...target, tools: [{ name: "look" } as ToolRegistration] };
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: null }, asArray), false);
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { add: ["read"] } }, asArray), false);
  const nullTools = { ...target, tools: null };
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: null }, nullTools), false, "目标 null 要求字段不存在，库中显式 null 不算不存在");
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { add: ["read"] } }, nullTools), false);
  // 口径对称：目标与库中重复项数量不同即不一致（configure 原样落盘不去重）
  const dupTarget = { ...target, tools: { remove: [{ name: "config" } as ToolRegistration, { name: "config" } as ToolRegistration] } };
  assert.equal(isAgentConfigAligned({ ...alignedDraft(), tools: { remove: ["config"] } }, dupTarget), false, "目标有重复项而库中没有：configure 会写出不同内容");
});

test("installStartupMigrations：AgentDoc 与目标全字段一致时跳过 configure，但仍预热 conversationModelCache", async () => {
  // 私聊 remove 集合故意与 sessionToolChangeFor 的字典序相反：集合一致即视为对齐
  // watch 已于 2026-12-22 迁出工具面：现役群聊专属为 remind / dispatch_research / screenshot_messages
  const registered = new Map([reg("config"), reg("screenshot_messages"), reg("remind"), reg("dispatch_research")]);
  const drafts = new Map<number, Record<string, unknown>>([
    [101, alignedDraft({ thinkingLevel: "high" })],
    [102, alignedDraft({ thinkingLevel: "high", tools: { remove: ["screenshot_messages", "remind", "dispatch_research"] } })],
  ]);
  const fake = fakeHarness({ "qq:group:1": 101, "qq:private:2": 102 }, drafts);

  const cache = await runMigration(fake, { model: MODEL, thinkingLevel: "high", master: "2" }, registered);

  assert.deepEqual(fake.configured, [], "全对齐的会话不得触发 configure");
  assert.equal(fake.commitCalls(), 1, "判等仍在同一次事务内完成");
  assert.deepEqual(drafts.get(101), alignedDraft({ thinkingLevel: "high" }), "已对齐的草稿原样不动");
  assert.deepEqual(
    drafts.get(102),
    alignedDraft({ thinkingLevel: "high", tools: { remove: ["screenshot_messages", "remind", "dispatch_research"] } }),
  );
  assert.deepEqual(
    [...cache.entries()],
    [["101", "faux\0faux-1\0high"], ["102", "faux\0faux-1\0high"]],
    "跳过 configure 也要预热 conversationModelCache",
  );
});

test("installStartupMigrations：model 漂移、目标 thinkingLevel=null 而库中残留 high、maxTurns 缺失或不等均触发 configure", async () => {
  const drafts = new Map<number, Record<string, unknown>>([
    [101, alignedDraft({ model: { provider: "faux", modelId: "faux-old" } })],
    [102, alignedDraft({ thinkingLevel: "high" })],
    [103, alignedDraft({ maxTurns: 1 })],
    [104, withoutKey(alignedDraft(), "maxTurns")],
    [105, alignedDraft()],
  ]);
  const fake = fakeHarness(
    { "qq:group:1": 101, "qq:group:2": 102, "qq:group:3": 103, "qq:group:4": 104, "qq:group:5": 105 },
    drafts,
  );

  await runMigration(fake, { model: MODEL }, new Map([reg("config")]));

  assert.deepEqual(fake.configured, [101, 102, 103, 104], "只有漂移的会话触发 configure");
  assert.deepEqual(drafts.get(101)?.model, MODEL, "model 对齐回当前配置");
  assert.equal("thinkingLevel" in drafts.get(102)!, false, "目标 null 时清除残留档位");
  assert.equal(drafts.get(103)?.maxTurns, AGENT_MAX_TURNS);
  assert.equal(drafts.get(104)?.maxTurns, AGENT_MAX_TURNS, "缺失 maxTurns 同样补齐");
  assert.deepEqual(drafts.get(105), alignedDraft());
});

test("installStartupMigrations：tools 为旧 string[]、缺失或 remove 集合不同均触发 configure；目标 null 时仅字段不存在才一致", async () => {
  const drafts = new Map<number, Record<string, unknown>>([
    [101, alignedDraft({ tools: ["look", "config", "read"] })],
    [102, withoutKey(alignedDraft(), "tools")],
    [103, alignedDraft({ tools: { remove: ["config", "watch"] } })],
    [104, alignedDraft({ tools: { remove: [] } })],
    [105, alignedDraft()],
  ]);
  const fake = fakeHarness(
    { "qq:group:1": 101, "qq:group:2": 102, "qq:group:3": 103, "qq:group:4": 104, "qq:group:5": 105 },
    drafts,
  );

  await runMigration(fake, { model: MODEL }, new Map([reg("config")]));

  assert.deepEqual(fake.configured, [101, 102, 103, 104]);
  for (const id of [101, 102, 103, 104]) {
    assert.deepEqual(drafts.get(id)?.tools, { remove: ["config"] }, `会话 ${id} 的 tools 应重写为 { remove: ["config"] }`);
  }
  assert.deepEqual(drafts.get(105), alignedDraft(), "已对齐的会话不动");

  // 目标 tools: null（私聊键且没有任何已注册的群聊专属工具 → 不落字段）
  const privateDrafts = new Map<number, Record<string, unknown>>([
    [201, alignedDraft({ tools: { remove: [] } })],
    [202, withoutKey(alignedDraft(), "tools")],
  ]);
  const priv = fakeHarness({ "qq:private:1": 201, "qq:private:2": 202 }, privateDrafts);

  await runMigration(priv, { model: MODEL });

  assert.deepEqual(priv.configured, [201], "目标 null：残留任何 tools 形态都不一致，字段不存在才一致");
  assert.equal("tools" in privateDrafts.get(201)!, false, "目标 null 应删除 tools 字段");
  assert.equal("tools" in privateDrafts.get(202)!, false);
});

test("installStartupMigrations：库中残留任何非 undefined 的 modelTools 均触发 configure 并以 modelTools: null 清除", async () => {
  const drafts = new Map<number, Record<string, unknown>>([
    [101, alignedDraft({ modelTools: { add: ["read"] } })],
    [102, alignedDraft({ modelTools: [] })],
    [103, alignedDraft({ modelTools: { remove: ["x"] } })],
    [104, alignedDraft()],
  ]);
  const fake = fakeHarness(
    { "qq:group:1": 101, "qq:group:2": 102, "qq:group:3": 103, "qq:group:4": 104 },
    drafts,
  );

  await runMigration(fake, { model: MODEL }, new Map([reg("config")]));

  assert.deepEqual(fake.configured, [101, 102, 103], "任意 modelTools 残留都要重写，无残留的会话不动");
  for (const id of [101, 102, 103]) {
    assert.equal("modelTools" in drafts.get(id)!, false, `会话 ${id} 的 modelTools 残留必须清除`);
  }
  assert.equal("modelTools" in drafts.get(104)!, false);
});
