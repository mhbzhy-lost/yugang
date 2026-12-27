import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { ChatsDoc } from "../src/store.ts";
import {
  REMIND_CAP,
  RemindersDoc,
  makeReminderTask,
  renderReminderDue,
  resolveReminderIdentity,
  type ReminderInput,
  type ReminderItem,
} from "../src/tools/remind/task.ts";
import { createRemindTool } from "../src/tools/remind/tool.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));

function loadMergedManifests() {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

test("renderReminderDue：同人格走原模板，跨人格走 cross 模板（含无 target 与有 target）", () => {
  const { prompts } = loadMergedManifests();
  assert.ok(prompts.messages["reminder_due_cross"], "prompt/messages.md 应包含 reminder_due_cross");
  assert.ok(prompts.messages["reminder_due_cross_targeted"], "prompt/messages.md 应包含 reminder_due_cross_targeted");

  // 1. 无 activePersona 或同人格 -> 原模板
  const samePlain = renderReminderDue(
    prompts.messages,
    { note: "喝水", by: "小明", persona: "grok" },
    { activePersona: "grok", originPersona: "grok" },
  );
  assert.equal(samePlain, renderReminderDue(prompts.messages, { note: "喝水", by: "小明" }));
  assert.doesNotMatch(samePlain, /留下的活|定下的提醒/);

  // 2. 跨人格无 target（originPersona 来自参数，兼容存量无 input.persona）
  const crossPlain = renderReminderDue(
    prompts.messages,
    { note: "检查DDR5", by: "小明" },
    { activePersona: "grok", originPersona: "qwen" },
  );
  assert.match(crossPlain, /记录人格：qwen/);
  assert.match(crossPlain, /发起人：小明/);
  assert.match(crossPlain, /事项：检查DDR5/);
  assert.doesNotMatch(crossPlain, /mentions/, "发起人昵称无 QQ 号：不附加任何 @ 要求");
  assert.doesNotMatch(crossPlain, /提醒对象：/);

  // 3. 跨人格有 target（input.persona 优先于 options.originPersona）
  const crossTargeted = renderReminderDue(
    prompts.messages,
    { note: "收衣服", by: "小明", target: "大肥鱼（123456）", persona: "长征机" },
    { activePersona: "grok", originPersona: "默认" },
  );
  assert.match(crossTargeted, /记录人格：长征机/);
  assert.match(crossTargeted, /提醒对象：大肥鱼（123456）/);
  assert.match(crossTargeted, /提醒对象：大肥鱼（123456）（请用 mentions: \["123456"\] @ 对方）/);
});

test("renderReminderDue：8 种组合（普通/定向 × 同人格/跨人格 × 有号/无号）——有号才精确 @，无号不要求 @，定向绝不回退到发起人", () => {
  const { prompts } = loadMergedManifests();
  const m = prompts.messages;
  assert.equal(m["reminder_due_mention"], '（请用 mentions: ["{{userId}}"] @ 对方）');
  const same = { activePersona: "grok", originPersona: "grok" };
  const cross = { activePersona: "grok", originPersona: "qwen" };
  const plain = { note: "喝水", by: "小明", byUserId: "10001" };
  const plainNoId = { note: "喝水", by: "征酱自己" };
  const targeted = { note: "收衣服", by: "征酱自己", byUserId: "10001", target: "大肥鱼（123456）", targetUserId: "123456" };
  const targetedNoId = { note: "收衣服", by: "征酱自己", byUserId: "10001", target: "大肥鱼" };

  // 1 普通 × 同人格 × 有号
  const t1 = renderReminderDue(m, plain, same);
  assert.equal(t1, '[定时任务到点]\n发起人：小明(10001)（请用 mentions: ["10001"] @ 对方）\n事项：喝水');
  // 2 普通 × 同人格 × 无号（存量旧任务）
  const t2 = renderReminderDue(m, plainNoId, same);
  assert.equal(t2, "[定时任务到点]\n发起人：征酱自己\n事项：喝水");
  // 3 定向 × 同人格 × 有号（展示文案已有该号则保持原样）
  const t3 = renderReminderDue(m, targeted, same);
  assert.equal(t3, '[定时任务到点]\n发起人：征酱自己\n提醒对象：大肥鱼（123456）（请用 mentions: ["123456"] @ 对方）\n事项：收衣服');
  // 4 定向 × 同人格 × 无号：绝不回退 @ 发起人 10001
  const t4 = renderReminderDue(m, targetedNoId, same);
  assert.equal(t4, "[定时任务到点]\n发起人：征酱自己\n提醒对象：大肥鱼\n事项：收衣服");
  // 5 普通 × 跨人格 × 有号
  const t5 = renderReminderDue(m, plain, cross);
  assert.equal(t5, '[定时任务到点]\n发起人：小明(10001)（请用 mentions: ["10001"] @ 对方）\n记录人格：qwen\n事项：喝水');
  // 6 普通 × 跨人格 × 无号
  const t6 = renderReminderDue(m, plainNoId, cross);
  assert.equal(t6, "[定时任务到点]\n发起人：征酱自己\n记录人格：qwen\n事项：喝水");
  // 7 定向 × 跨人格 × 有号
  const t7 = renderReminderDue(m, targeted, cross);
  assert.equal(t7, '[定时任务到点]\n发起人：征酱自己\n记录人格：qwen\n提醒对象：大肥鱼（123456）（请用 mentions: ["123456"] @ 对方）\n事项：收衣服');
  // 8 定向 × 跨人格 × 无号
  const t8 = renderReminderDue(m, targetedNoId, cross);
  assert.equal(t8, "[定时任务到点]\n发起人：征酱自己\n记录人格：qwen\n提醒对象：大肥鱼\n事项：收衣服");
  for (const text of [t2, t4, t6, t8]) assert.doesNotMatch(text, /mentions|10001/);
  // 文本括号兜底：无显式 id 也能从 by / target 文本提取；只有 targetUserId 无 target 文本时直接用号
  assert.match(renderReminderDue(m, { note: "x", by: "大家", target: "阿毛(234567)" }, same), /提醒对象：阿毛\(234567\)（请用 mentions: \["234567"\]/);
  assert.match(renderReminderDue(m, { note: "x", by: "阿毛（234567）" }, same), /发起人：阿毛（234567）（请用 mentions: \["234567"\]/);
  assert.equal(renderReminderDue(m, { note: "x", by: "甲", targetUserId: "234567" }, same), '[定时任务到点]\n发起人：甲\n提醒对象：234567（请用 mentions: ["234567"] @ 对方）\n事项：x');
  assert.doesNotMatch(renderReminderDue(m, { note: "x", by: "大家", target: "all", targetUserId: "all" }, same), /mentions/);
  assert.equal(renderReminderDue(m, { note: "x", by: "" }, same), "[定时任务到点]\n发起人：大家\n事项：x");
});

test("resolveReminderIdentity：senderId 自动捕获、括号/唯一昵称解析、重名不猜、非成员与非法 id fail-closed", () => {
  const members = [
    { userId: "10001", nickname: "小明" },
    { userId: "123456", nickname: "大肥鱼", card: "肥鱼" },
    { userId: "20002", nickname: "阿毛" },
    { userId: "20003", nickname: "阿毛" },
  ];
  // 显式 by_user_id 优先于 senderId；by 为空时用成员展示名补全
  const explicit = resolveReminderIdentity({ byUserId: " 123456 ", senderId: "10001", members });
  assert.equal(explicit.error, undefined);
  assert.deepEqual([explicit.by, explicit.byUserId, explicit.target], ["肥鱼", "123456", ""]);
  // senderId 作为 byUserId
  const auto = resolveReminderIdentity({ by: "小明", senderId: 10001, members } as never);
  assert.deepEqual([auto.by, auto.byUserId], ["小明", "10001"]);
  // senderId 不在群内：不采纳
  assert.equal(resolveReminderIdentity({ by: "小明", senderId: "99999", members }).byUserId, undefined);
  // by 文本括号兜底
  assert.equal(resolveReminderIdentity({ by: "大肥鱼（123456）", members }).byUserId, "123456");
  assert.equal(resolveReminderIdentity({ by: "路人（888888）", members }).byUserId, undefined);
  // target_user_id 显式：合法成员采纳；非成员 / 非法 fail-closed
  const targeted = resolveReminderIdentity({ by: "小明", targetUserId: "123456", members });
  assert.deepEqual([targeted.target, targeted.targetUserId], ["肥鱼", "123456"]);
  assert.deepEqual(resolveReminderIdentity({ targetUserId: "99999", members }).error, { key: "remind_member_invalid", field: "target_user_id" });
  assert.deepEqual(resolveReminderIdentity({ byUserId: "all", members }).error, { key: "remind_id_invalid", field: "by_user_id" });
  assert.deepEqual(resolveReminderIdentity({ targetUserId: "12 3", members }).error, { key: "remind_id_invalid", field: "target_user_id" });
  // target 文本括号 / 纯数字
  assert.equal(resolveReminderIdentity({ target: "大肥鱼（123456）", members }).targetUserId, "123456");
  assert.equal(resolveReminderIdentity({ target: "123456", members }).targetUserId, "123456");
  assert.equal(resolveReminderIdentity({ target: "路人（888888）", members }).targetUserId, undefined);
  // 唯一昵称精确命中才采纳；重名与 0 命中不猜
  assert.equal(resolveReminderIdentity({ target: "大肥鱼", members }).targetUserId, "123456");
  assert.equal(resolveReminderIdentity({ target: " 肥鱼 ", members }).targetUserId, "123456");
  assert.equal(resolveReminderIdentity({ target: "阿毛", members }).targetUserId, undefined);
  assert.equal(resolveReminderIdentity({ target: "路人", members }).targetUserId, undefined);
  // 无成员名单：显式 id 不校验成员、昵称不猜
  const noRoster = resolveReminderIdentity({ targetUserId: "99999", target: "路人" });
  assert.deepEqual([noRoster.error, noRoster.targetUserId], [undefined, "99999"]);
  assert.equal(resolveReminderIdentity({ target: "路人" }).targetUserId, undefined);
});

test("createRemindTool add：宿主自动捕获触发者 senderId 作 byUserId、target_user_id 透传、非群成员拒绝", async () => {
  const { prompts, manifests } = loadMergedManifests();
  const createdInputs: Array<{ by: string; byUserId?: string; target?: string; targetUserId?: string }> = [];
  const state = { items: [] as ReminderItem[] };
  const task = makeReminderTask({ messages: () => prompts.messages, drain: async () => {}, log: () => {} });
  const remind = createRemindTool(manifests.get("remind")!, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-rem-identity-")),
    now: () => 1_700_000_000_000,
    reminderTask: task,
    react: () => {},
    membersOf: async () => [{ nickname: "大肥鱼", userId: "123456" }, { nickname: "小明", userId: "10001" }],
    triggerOf: (round: unknown) => (round === "round-1" ? { mentionsBot: true, userId: 10001 } : undefined),
  } as never)!;
  const api = {
    conversationId: 1,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : doc === RemindersDoc ? state : undefined),
    commit: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ doc: async () => state, createTask: async (_t: unknown, input: never) => { createdInputs.push(input); return 42; } }),
  } as never;

  await remind.execute({ action: "add", offset_minutes: 10, note: "收衣服", target: "大肥鱼" } as never, api, ctx);
  assert.deepEqual(createdInputs[0], { note: "收衣服", at: 1_700_000_600_000, repeat: "none", by: "小明", byUserId: "10001", target: "大肥鱼", targetUserId: "123456" });
  assert.deepEqual([state.items[0]!.byUserId, state.items[0]!.targetUserId], ["10001", "123456"]);

  await assert.rejects(
    () => remind.execute({ action: "add", offset_minutes: 10, note: "x", by: "小明", target_user_id: "99999" } as never, api, ctx),
    /target_user_id 填的 QQ 号不在本群成员里/,
  );
  assert.equal(createdInputs.length, 1, "非成员 target_user_id 拒绝后不得建任务");
  const schema = manifests.get("remind")!.parameters as { properties: Record<string, unknown> };
  for (const key of ["by", "by_user_id", "target", "target_user_id", "repeat"]) assert.ok(key in schema.properties, `schema 缺 ${key}`);
});

test("makeReminderTask due 相位：跨人格唤醒活跃会话、维护原会话清单、resolveTarget 缺省或返回 undefined 时回退原会话", async () => {
  const { prompts } = loadMergedManifests();
  const submitted: Array<{ convId: number; content: string }> = [];

  const task = makeReminderTask({
    messages: () => prompts.messages,
    drain: async () => {},
    log: () => {},
    resolveTarget: async (originConversationId) => {
      if (originConversationId === 157353) {
        return {
          originPersona: "qwen",
          activePersona: "grok",
          conversation: {
            submit: async (payload) => {
              submitted.push({ convId: 200685, content: payload.content });
              return { wait: async () => ({ status: "completed" }) };
            },
          },
        };
      }
      if (originConversationId === 300001) {
        return undefined;
      }
      return undefined;
    },
  });

  // 1. 存量提醒无 persona 字段，挂在 157353，应唤醒 200685 且清理 157353 清单
  let oldItems: ReminderItem[] = [
    { id: "501", at: 1000, note: "每周DDR5盯盘", repeat: "none", by: "小明", createdAt: 500 },
  ];
  let committedOutcome: unknown;
  await task.definition.phases.due(
    { input: { note: "每周DDR5盯盘", at: 1000, repeat: "none", by: "小明" } as ReminderInput } as never,
    {
      taskId: 501,
      conversationId: 157353,
      snapshot: async () => ({ items: oldItems }),
      conversation: async (id: number) => ({
        submit: async (payload: { content: string }) => {
          submitted.push({ convId: id, content: payload.content });
          return { wait: async () => ({ status: "completed" }) };
        },
      }),
      commit: async (fn: (tx: unknown) => Promise<unknown>) => {
        committedOutcome = await fn({
          doc: async (d: unknown, docConvId: number) => {
            assert.equal(d, RemindersDoc);
            assert.equal(docConvId, 157353, "清单清理必须读写原会话 157353");
            return { get items() { return oldItems; }, set items(v) { oldItems = v; } };
          },
        });
      },
      now: () => 2000,
    } as never,
    ctx,
  );
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.convId, 200685, "必须 submit 到活跃会话 200685，而非旧会话 157353");
  assert.match(submitted[0]!.content, /qwen/);
  assert.match(submitted[0]!.content, /每周DDR5盯盘/);
  assert.equal(oldItems.length, 0, "触发后应清理旧会话 157353 的清单");
  assert.equal((committedOutcome as { status?: string })?.status, "terminal");

  // 2. resolveTarget 返回 undefined 时平稳回退原会话 300001
  submitted.length = 0;
  let fallbackItems: ReminderItem[] = [
    { id: "502", at: 1000, note: "喝水", repeat: "none", by: "小红", createdAt: 500 },
  ];
  await task.definition.phases.due(
    { input: { note: "喝水", at: 1000, repeat: "none", by: "小红" } as ReminderInput } as never,
    {
      taskId: 502,
      conversationId: 300001,
      snapshot: async () => ({ items: fallbackItems }),
      conversation: async (id: number) => ({
        submit: async (payload: { content: string }) => {
          submitted.push({ convId: id, content: payload.content });
          return { wait: async () => ({ status: "completed" }) };
        },
      }),
      commit: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          doc: async () => ({ get items() { return fallbackItems; }, set items(v) { fallbackItems = v; } }),
        }),
      now: () => 2000,
    } as never,
    ctx,
  );
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.convId, 300001, "resolveTarget 返回 undefined 必须回退原会话");
  assert.equal(fallbackItems.length, 0);

  // 3. 周期任务跨人格唤醒后仍留在旧会话清单并调用 sleepUntil
  submitted.length = 0;
  let sleptUntil: number | undefined;
  const dailyItems: ReminderItem[] = [
    { id: "503", at: 1000, note: "早安", repeat: "daily", by: "小明", createdAt: 500 },
  ];
  await task.definition.phases.due(
    { input: { note: "早安", at: 1000, repeat: "daily", by: "小明" } as ReminderInput } as never,
    {
      taskId: 503,
      conversationId: 157353,
      snapshot: async () => ({ items: dailyItems }),
      conversation: async () => {
        throw new Error("should use resolved target");
      },
      sleepUntil: async (at: number) => { sleptUntil = at; },
      now: () => 2000,
    } as never,
    ctx,
  );
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.convId, 200685);
  assert.equal(dailyItems.length, 1, "周期任务保留清单条目");
  assert.equal(sleptUntil, 1000 + 86_400_000);
});

test("createRemindTool：跨人格聚合 list/cancel、反推历史人格、隔离他群、per-baseChatKey 串行互斥守卫 REMIND_CAP", async () => {
  const { prompts, manifests } = loadMergedManifests();
  const baseTime = 1_700_000_000_000;
  const chats = {
    chats: {
      "qq:group:659976571": 100,
      "qq:group:659976571#qwen": 157353,
      "qq:group:659976571#grok": 200685,
      "qq:group:999": 99900,
    },
    personas: { "qq:group:659976571": "grok" },
  };
  const docs = new Map<number, { items: ReminderItem[] }>([
    [
      100,
      {
        items: [
          { id: "10", at: baseTime + 600_000, note: "默认留下的提醒", repeat: "none", by: "甲", createdAt: baseTime },
        ],
      },
    ],
    [
      157353,
      {
        items: [
          { id: "20", at: baseTime + 300_000, note: "qwen历史提醒", repeat: "none", by: "乙", createdAt: baseTime },
        ],
      },
    ],
    [
      200685,
      { items: [] },
    ],
    [
      99900,
      {
        items: [
          { id: "90", at: baseTime + 100_000, note: "他群提醒", repeat: "none", by: "丙", createdAt: baseTime },
        ],
      },
    ],
  ]);
  const createdInputs: Array<{ convId: number; input: ReminderInput }> = [];
  let nextTaskId = 1000;
  const task = makeReminderTask({ messages: () => prompts.messages, drain: async () => {}, log: () => {} });
  const remind = createRemindTool(manifests.get("remind")!, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-rem-cross-")),
    now: () => baseTime,
    reminderTask: task,
    sessionScopeOf: (convId) => {
      if (String(convId) === "100") return { chatKey: "qq:group:659976571", persona: "默认" };
      if (String(convId) === "157353") return { chatKey: "qq:group:659976571", persona: "qwen" };
      if (String(convId) === "200685") return { chatKey: "qq:group:659976571", persona: "grok" };
      return { chatKey: "qq:group:999", persona: "默认" };
    },
    react: () => {},
  })!;

  const makeApi = (convId: number) =>
    ({
      conversationId: convId,
      snapshot: async (doc: unknown, arg2?: unknown) => {
        if (doc === ChatsDoc) return chats;
        if (doc === RemindersDoc) return docs.get(Number(arg2));
        return undefined;
      },
      commit: async (fn: (tx: unknown) => Promise<unknown>) => {
        // 模拟事务间隙以验证并发 add 是否走模块级 per-baseChatKey 串行互斥
        await new Promise((r) => setTimeout(r, 5));
        return fn({
          doc: async (doc: unknown, docConvId?: unknown) => {
            assert.equal(doc, RemindersDoc);
            const id = Number(docConvId ?? convId);
            let d = docs.get(id);
            if (!d) {
              d = { items: [] };
              docs.set(id, d);
            }
            return d;
          },
          createTask: async (_t: unknown, input: ReminderInput) => {
            const taskId = ++nextTaskId;
            createdInputs.push({ convId, input });
            return taskId;
          },
        });
      },
    }) as never;

  // 1. list 聚合本群三会话（不含 999 群），按 at 升序并显示设定人格
  const listed = (await remind.execute({ action: "list" } as never, makeApi(200685), ctx)) as {
    output: { text: string }[];
  };
  const listText = listed.output[0]!.text;
  assert.match(listText, /20\..*qwen历史提醒.*qwen/);
  assert.match(listText, /10\..*默认留下的提醒.*默认/);
  assert.ok(listText.indexOf("20.") < listText.indexOf("10."), "应按触发时间升序");
  assert.doesNotMatch(listText, /他群提醒/);

  // 2. cancel 在 200685 上取消 157353 的存量提醒 20，不能越权取消 999 群的提醒 90
  await assert.rejects(
    () => remind.execute({ action: "cancel", id: "90" } as never, makeApi(200685), ctx),
    /没找到/,
  );
  await remind.execute({ action: "cancel", id: "20" } as never, makeApi(200685), ctx);
  assert.equal(docs.get(157353)!.items[0]!.canceledAt, baseTime);

  const afterCancel = (await remind.execute({ action: "list" } as never, makeApi(200685), ctx)) as {
    output: { text: string }[];
  };
  assert.doesNotMatch(afterCancel.output[0]!.text, /qwen历史提醒/);
  assert.match(afterCancel.output[0]!.text, /默认留下的提醒/);

  // 3. add 记录 persona 且并发跨会话 add 受 REMIND_CAP（8 条）保护（当前已有 1 条活提醒：10）
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, idx) => {
      const senderConv = idx % 2 === 0 ? 200685 : 157353;
      return remind.execute(
        { action: "add", offset_minutes: 30 + idx, note: `提醒${idx}`, by: "测试" } as never,
        makeApi(senderConv),
        ctx,
      );
    }),
  );
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, REMIND_CAP - 1, `同群最多再加 ${REMIND_CAP - 1} 条`);
  assert.equal(rejected.length, 3, "超限并发请求必须被拒绝");
  assert.ok(createdInputs.some((c) => c.convId === 200685 && c.input.persona === "grok"));
  assert.ok(createdInputs.some((c) => c.convId === 157353 && c.input.persona === "qwen"));
});
