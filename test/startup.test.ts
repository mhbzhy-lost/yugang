/**
 * 启动级错误的门禁：用 tsc 做一次「不使用未声明变量 / 不重复声明 / 不提前使用」的检查。
 *
 * 为什么需要它：src/index.ts 是入口脚本，`npm test` 不会加载它，所以
 *   - 重复声明（TS2451）
 *   - 用了没声明的变量（TS2304，今晚 silentRounds 就栽在这）
 *   - 块级变量在声明前使用（TS2448/TS2454，watchedByChat 栽在这）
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
import { installStartupMigrations } from "../src/fish/startup.ts";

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

test("installStartupMigrations 将多会话 configure 合并进单次事务提交", async () => {
  const configured: number[] = [];
  const docStates: Record<string, unknown>[] = [];
  let commitCalls = 0;
  const fakeHarness = {
    async snapshot() {
      return { chats: { "qq:group:1": 101, "qq:group:2": 102, "qq:group:3": 103 } };
    },
    async conversation(id: number) {
      return { id };
    },
    async commit(fn: (tx: unknown) => Promise<void>) {
      commitCalls += 1;
      const fakeTx = {
        async doc(_token: unknown, convId: number) {
          configured.push(convId);
          // 每个会话的 pi.agent 草稿：configure 就地写 model / maxTurns / tools / modelTools
          const state: Record<string, unknown> = { maxTurns: 1 };
          docStates.push(state);
          return state;
        },
      };
      await fn(fakeTx);
    },
  };

  await installStartupMigrations({
    harness: fakeHarness as never,
    options: { model: { provider: "faux", modelId: "faux-1" } } as never,
    personaExtensions: new Map(),
    registered: new Map<string, ToolRegistration>([["config", { name: "config" } as ToolRegistration]]),
    ctx: BACKGROUND_CONTEXT,
  } as never);

  assert.equal(commitCalls, 1, "多会话 configure 应合并为单次事务提交");
  assert.equal(configured.length, 3);
  // 工具面与建会话同口径：群聊键 fail-closed 剔除已注册的 config，旧库 modelTools 残留被 null 清除
  for (const state of docStates) {
    assert.deepEqual(state.tools, { remove: ["config"] });
    assert.equal("modelTools" in state, false, "modelTools: null 应删除字段而非写入");
  }
});

test("installStartupMigrations 按会话各自的模型对齐：modelForChat 收到剥离 #人格 的 chatKey，未配置会话回落全局，仍单事务提交", async () => {
  const asked: string[] = [];
  const drafts = new Map<number, Record<string, unknown>>();
  let commitCalls = 0;
  const fakeHarness = {
    async snapshot() {
      return { chats: { "qq:group:111": 101, "qq:group:222#爱莉希雅": 102, "qq:private:999": 103 } };
    },
    async conversation(id: number) {
      return { id };
    },
    async commit(fn: (tx: unknown) => Promise<void>) {
      commitCalls += 1;
      const fakeTx = {
        async doc(_token: unknown, convId: number) {
          let draft = drafts.get(convId);
          if (draft === undefined) {
            draft = {};
            drafts.set(convId, draft);
          }
          return draft;
        },
      };
      await fn(fakeTx);
    },
  };

  await installStartupMigrations({
    harness: fakeHarness as never,
    options: {
      model: { provider: "faux", modelId: "faux-global" },
      thinkingLevel: "low",
      modelForChat: (chatKey: string) => {
        asked.push(chatKey);
        return chatKey === "qq:group:111" || chatKey === "qq:group:222"
          ? { model: { provider: "faux", modelId: "faux-222" }, thinkingLevel: "high" }
          : { model: { provider: "faux", modelId: "faux-global" } };
      },
    } as never,
    personaExtensions: new Map(),
    registered: new Map(),
    ctx: BACKGROUND_CONTEXT,
  } as never);

  assert.equal(commitCalls, 1, "多会话 configure 仍应合并为单次事务提交");
  assert.deepEqual(asked, ["qq:group:111", "qq:group:222", "qq:private:999"], "查表前先剥离 #人格 后缀");
  assert.deepEqual(drafts.get(101)?.model, { provider: "faux", modelId: "faux-222" });
  assert.equal(drafts.get(101)?.thinkingLevel, "high");
  assert.deepEqual(drafts.get(102)?.model, { provider: "faux", modelId: "faux-222" }, "带人格后缀的会话键按所在群解析");
  assert.equal(drafts.get(102)?.thinkingLevel, "high");
  assert.deepEqual(drafts.get(103)?.model, { provider: "faux", modelId: "faux-global" });
  assert.equal(drafts.get(103)?.thinkingLevel, "low", "未覆盖的会话：model 与 thinkingLevel 都回落全局");
});

test("installStartupMigrations 在全局与分群均未设 thinkingLevel 时写 null 清除库中残留旧档位", async () => {
  const drafts = new Map<number, Record<string, unknown>>([[101, { thinkingLevel: "high" }]]);
  const fakeHarness = {
    async snapshot() {
      return { chats: { "qq:group:111": 101 } };
    },
    async conversation(id: number) {
      return { id };
    },
    async commit(fn: (tx: unknown) => Promise<void>) {
      const fakeTx = {
        async doc(_token: unknown, convId: number) {
          return drafts.get(convId)!;
        },
      };
      await fn(fakeTx);
    },
  };

  await installStartupMigrations({
    harness: fakeHarness as never,
    options: {
      model: { provider: "faux", modelId: "faux-global" },
      modelForChat: () => ({ model: { provider: "faux", modelId: "faux-global" } }),
    } as never,
    personaExtensions: new Map(),
    registered: new Map(),
    ctx: BACKGROUND_CONTEXT,
  } as never);

  assert.equal("thinkingLevel" in drafts.get(101)!, false, "未配置 thinkingLevel 时应通过 null 清除旧残留");
});
