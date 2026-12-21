import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { SUBAGENT_RESULT_CLOSE_TAG, SUBAGENT_RESULT_OPEN_TAG } from "../src/external/sanitize.ts";
import { EH_DISPATCH_TASK_MAX } from "../src/subagents/eh/dispatch-tool.ts";
import { EH_MEDIA_FOOTER, type EhSubagentInput, type EhSubagentResult } from "../src/subagents/eh/index.ts";
import type { SubagentUsageEntry } from "../src/subagents/types.ts";
import { createCommandHandler, type CommandHandlerDeps } from "../src/commands/index.ts";
import { ehCommandAllowed, filterDirectEhLinks, parseEhCommand, runEhCommand } from "../src/commands/eh.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { Fish } from "../src/harness.ts";

const prompts = loadPrompts(PROMPT_ROOT);
const messages = prompts.messages;

const MASTER = "1";
const GROUP = "qq:group:659";
const OTHER_GROUP = "qq:group:999";
const PRIVATE = "qq:private:1";

function makeMsg(text: string, over: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    chatKey: GROUP,
    groupId: 659,
    userId: 10001,
    nickname: "路人",
    text,
    mentionsBot: false,
    images: [],
    imageSegments: [],
    replyIds: [],
    messageId: "100",
    arrivalSeq: 7,
    ...over,
  } as ChannelMessage;
}

const SAMPLE_USAGE: SubagentUsageEntry[] = [
  {
    provider: "local",
    modelId: "eh-m1",
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    total: 150,
    cost: 0,
  },
];

function makeCommandRig(options: {
  ehGroups?: string[];
  browserEnabled?: boolean;
  ehChain?: Array<{ provider: string; modelId: string }>;
  abortController?: AbortController;
  runSubagent?: (input: EhSubagentInput) => Promise<EhSubagentResult>;
  inFlight?: Set<string>;
} = {}) {
  const events: string[] = [];
  const enqueued: Array<{ convId: string; payload: Record<string, unknown> }> = [];
  const recordedUsage: Array<{ chatKey: string; entries: readonly SubagentUsageEntry[]; label: string }> = [];
  const capturedInputs: EhSubagentInput[] = [];
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-cmd-eh-"));
  const abortController = options.abortController ?? new AbortController();

  const conv = { id: "conv-eh-1" } as unknown as Conversation;
  const fish = {
    prompts: { messages },
    personas: ["默认"],
    openers: {},
    enqueue: async (convId: string, payload: Record<string, unknown>) => {
      events.push(`enqueue:${String(payload.key)}`);
      enqueued.push({ convId, payload });
    },
  } as unknown as Fish;

  const deps: CommandHandlerDeps = {
    getFish: () => fish,
    ctx: {} as Context,
    homeDir: mediaRoot,
    mediaRoot,
    master: MASTER,
    drawGroups: new Set(),
    ehGroups: new Set(options.ehGroups ?? []),
    chatKeyFor: () => GROUP,
    mappingKeys: new Map(),
    recent: new Map(),
    publicizePendingForApproval: async () => ({ status: "missing" }),
    conversationFor: async (chatKey) => {
      events.push(`conversationFor:${chatKey}`);
      return conv;
    },
    drainLoop: async () => {
      events.push("drain");
    },
    scrubRecentMessage: () => {
      events.push("scrub");
    },
    getLocalDrawStore: () => ({}) as never,
    drawEnabled: () => true,
    drawBackend: () => "anima",
    comfyUrl: () => undefined,
    localDrawLlmUrl: () => undefined,
    drawRemoteAbort: () => abortController,
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    setLookDisabled: () => {},
    conversationBusy: () => false,
    compactWithGuard: async () => ({ compacted: false, entries: 0, chars: 0 }),
    browserEnabled: () => options.browserEnabled ?? true,
    ehChainOf: () => options.ehChain ?? [{ provider: "local", modelId: "eh-m1" }],
    models: {} as never,
    recordEhUsage: (chatKey, entries, label) => {
      recordedUsage.push({ chatKey, entries, label });
    },
    runEhCommand: (input, ehDeps) =>
      runEhCommand(input, {
        ...ehDeps,
        inFlight: options.inFlight ?? new Set(),
        runSubagent: async (subInput) => {
          capturedInputs.push(subInput);
          if (options.runSubagent) return options.runSubagent(subInput);
          return {
            outcome: {
              status: "ok",
              summary: `${SUBAGENT_RESULT_OPEN_TAG}\n找到神作 https://exhentai.org/g/4404649/5a3d4b93de/ 邪恶链接 https://evil.example.com/phish\n\n${EH_MEDIA_FOOTER}\neh/1734170000000-deadbeef.jpg\n${SUBAGENT_RESULT_CLOSE_TAG}`,
              mediaPaths: ["eh/1734170000000-deadbeef.jpg"],
              verifiedUrls: ["https://exhentai.org/g/4404649/5a3d4b93de/"],
              steps: 2,
              usage: SAMPLE_USAGE,
            },
          };
        },
      }),
  };

  return {
    handler: createCommandHandler(deps),
    events,
    enqueued,
    recordedUsage,
    capturedInputs,
    cleanup: () => rmSync(mediaRoot, { recursive: true, force: true }),
  };
}

test("parseEhCommand：支持纯文本、URL+说明、纯 URL、空用法、超长拒绝与非 /eh 忽略", () => {
  assert.deepEqual(parseEhCommand("/eh 全彩纯爱高分"), { task: "全彩纯爱高分" });
  assert.deepEqual(parseEhCommand("/eh https://exhentai.org/g/4404649/5A3D4B93DE/?p=2 看评分"), {
    task: "看评分",
    url: "https://exhentai.org/g/4404649/5a3d4b93de/",
  });
  const urlOnly = parseEhCommand("/eh https://e-hentai.org/g/4404649/5a3d4b93de/");
  assert.ok(urlOnly && "task" in urlOnly);
  assert.equal(urlOnly.url, "https://e-hentai.org/g/4404649/5a3d4b93de/");
  assert.ok(urlOnly.task.length > 0);
  assert.deepEqual(parseEhCommand("/eh"), { usage: true });
  assert.deepEqual(parseEhCommand("/eh   "), { usage: true });
  assert.deepEqual(parseEhCommand(`/eh ${"x".repeat(EH_DISPATCH_TASK_MAX + 1)}`), { tooLong: true });
  assert.equal(parseEhCommand("/eh2 测试"), null);
  assert.equal(parseEhCommand("普通聊天 /eh"), null);
});

test("filterDirectEhLinks：保留 verifiedUrls（含 Markdown 与括号包裹），剥离未核验外链（含大写 HTTPS://）", () => {
  const verified = ["https://exhentai.org/g/4404649/5a3d4b93de/", "https://e-hentai.org/g/123/abcdef1234/"];
  const filtered = filterDirectEhLinks(
    "推荐 https://exhentai.org/g/4404649/5a3d4b93de/ 和恶意 https://evil.example.com/phish 以及 HTTPS://bad.example.org/x",
    verified,
  );
  assert.ok(filtered.includes("https://exhentai.org/g/4404649/5a3d4b93de/"));
  assert.equal(filtered.includes("evil.example.com"), false);
  assert.equal(filtered.includes("bad.example.org"), false);

  // Markdown 与圆括号包裹的已核验链接：不得把末尾 ')' 误吃进 core 而整段误删
  assert.equal(
    filterDirectEhLinks("看这个 [画廊](https://e-hentai.org/g/123/abcdef1234/)", verified),
    "看这个 [画廊](https://e-hentai.org/g/123/abcdef1234/)",
  );
  assert.equal(
    filterDirectEhLinks("看这个 (https://e-hentai.org/g/123/abcdef1234/)", verified),
    "看这个 (https://e-hentai.org/g/123/abcdef1234/)",
  );
  // Markdown 包裹的未核验链接：必须剥离恶意 URL
  const mdBad = filterDirectEhLinks("点 [坏链](https://evil.example.com/phish)", verified);
  assert.equal(mdBad.includes("evil.example.com"), false);
  assert.ok(mdBad.endsWith(")"), `应保留闭合括号，实得: ${mdBad}`);
  // 平衡括号的已核验 URL：不得误剥 URL 内部的成对括号
  assert.equal(
    filterDirectEhLinks("条目 (https://e-hentai.org/g/123/foo_(bar))", ["https://e-hentai.org/g/123/foo_(bar)"]),
    "条目 (https://e-hentai.org/g/123/foo_(bar))",
  );
});

test("权限闸与防泄密：非主人非白名单静默 null 且不 scrub；主人或 EH_GROUPS 白名单在 await conversationFor 前同步 scrub", async () => {
  assert.equal(ehCommandAllowed("10001", "659", MASTER, new Set(), "qq"), false);
  assert.equal(ehCommandAllowed("10001", "659", MASTER, new Set(["659"]), "qq"), true);
  assert.equal(ehCommandAllowed("1", "999", MASTER, new Set(), "qq"), true);
  assert.equal(ehCommandAllowed("1", "999", MASTER, new Set(), "wechat"), false);

  // 未授权非主人非白名单：null、零 scrub、零入队
  const denied = makeCommandRig({ ehGroups: [] });
  try {
    assert.equal(await denied.handler(makeMsg("/eh 全彩")), null);
    assert.deepEqual(denied.events, []);
    assert.equal(denied.enqueued.length, 0);
  } finally {
    denied.cleanup();
  }

  // 主人私聊或白名单群：scrub 必须严格先于 conversationFor
  const allowedGroup = makeCommandRig({ ehGroups: ["659"] });
  try {
    await allowedGroup.handler(makeMsg("/eh 全彩"));
    assert.equal(allowedGroup.events[0], "scrub");
    assert.equal(allowedGroup.events[1], `conversationFor:${GROUP}`);
  } finally {
    allowedGroup.cleanup();
  }

  const allowedMasterPrivate = makeCommandRig({ ehGroups: [] });
  try {
    await allowedMasterPrivate.handler(makeMsg("/eh 全彩", { chatKey: PRIVATE, groupId: undefined, userId: 1 }));
    assert.equal(allowedMasterPrivate.events[0], "scrub");
    assert.equal(allowedMasterPrivate.events[1], `conversationFor:${PRIVATE}`);
  } finally {
    allowedMasterPrivate.cleanup();
  }
});

test("/eh 执行闭环：外链白名单过滤、空正文兜底、用量记账、单飞锁、跨群同 messageId 不碰撞、开关/缺模型/停机中止", async () => {
  // 1) 成功：剥离未核验外链与 footer，保留合法链接与封面图，记录 usage
  const rig = makeCommandRig({ ehGroups: ["659"] });
  try {
    const out = await rig.handler(makeMsg("/eh 高分纯爱"));
    assert.ok(out);
    assert.ok(out.includes("https://exhentai.org/g/4404649/5a3d4b93de/"));
    assert.equal(out.includes("evil.example.com"), false, "未核验外链绝不可出境");
    assert.equal(out.includes(EH_MEDIA_FOOTER), false, "内部 footer 应剥离");
    assert.equal(rig.enqueued.length, 3, "working + 正文 + 1 张封面图");
    assert.equal(String(rig.enqueued[1]!.payload.items?.[0] ?? "").includes("evil.example.com"), false);
    assert.equal(rig.enqueued[2]!.payload.media, "eh/1734170000000-deadbeef.jpg");
    assert.deepEqual(rig.recordedUsage, [
      { chatKey: GROUP, entries: SAMPLE_USAGE, label: "subagent:eh:cmd" },
    ]);
    assert.ok(rig.capturedInputs[0]!.jobId.startsWith("cmd-eh-"));
  } finally {
    rig.cleanup();
  }

  // 2) 剥离未核验外链后正文为空且无图 -> 回 cmd_eh_empty
  const emptyRig = makeCommandRig({
    ehGroups: ["659"],
    runSubagent: async () => ({
      outcome: {
        status: "ok",
        summary: `${SUBAGENT_RESULT_OPEN_TAG}\nhttps://evil.example.com/only\n${SUBAGENT_RESULT_CLOSE_TAG}`,
        mediaPaths: [],
        verifiedUrls: [],
        steps: 1,
        usage: SAMPLE_USAGE,
      },
    }),
  });
  try {
    const res = await emptyRig.handler(makeMsg("/eh 空测试"));
    assert.equal(res, messages["cmd_eh_empty"]);
  } finally {
    emptyRig.cleanup();
  }

  // 3) 两个不同群携带相同 messageId -> jobId 与 outbox 幂等键互不碰撞
  const crossGroup = makeCommandRig({ ehGroups: ["659", "999"] });
  try {
    await crossGroup.handler(makeMsg("/eh 甲", { chatKey: GROUP, groupId: 659, messageId: "777" }));
    await crossGroup.handler(makeMsg("/eh 乙", { chatKey: OTHER_GROUP, groupId: 999, messageId: "777" }));
    assert.notEqual(crossGroup.capturedInputs[0]!.jobId, crossGroup.capturedInputs[1]!.jobId);
    const keys = crossGroup.enqueued.map((e) => String(e.payload.key));
    assert.equal(new Set(keys).size, keys.length, "跨群同 messageId 的 outbox 幂等键必须互不碰撞");
  } finally {
    crossGroup.cleanup();
  }

  // 4) 同群并发第二条（甚至相同 messageId 重投）被单飞锁拒绝回 cmd_eh_busy，且其 outbox key 不与首任务最终正文碰撞
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const sharedInFlight = new Set<string>();
  const raceRig = makeCommandRig({
    ehGroups: ["659"],
    inFlight: sharedInFlight,
    runSubagent: async () => {
      await firstGate;
      return {
        outcome: {
          status: "ok",
          summary: `${SUBAGENT_RESULT_OPEN_TAG}\n找到神作 https://exhentai.org/g/4404649/5a3d4b93de/\n${SUBAGENT_RESULT_CLOSE_TAG}`,
          mediaPaths: [],
          verifiedUrls: ["https://exhentai.org/g/4404649/5a3d4b93de/"],
          steps: 1,
          usage: SAMPLE_USAGE,
        },
      };
    },
  });
  try {
    const firstPromise = raceRig.handler(makeMsg("/eh 首个任务", { messageId: "888" }));
    await new Promise((r) => setTimeout(r, 10));
    const busyRes = await raceRig.handler(makeMsg("/eh 重投并发", { messageId: "888" }));
    assert.equal(busyRes, messages["cmd_eh_busy"]);
    const busyEntry = raceRig.enqueued.find((e) => e.payload.items?.[0] === messages["cmd_eh_busy"]);
    assert.ok(busyEntry, "busy 回执必须已入队");
    releaseFirst();
    const firstRes = await firstPromise;
    assert.ok(firstRes && firstRes.includes("https://exhentai.org/g/4404649/5a3d4b93de/"));
    const finalEntry = raceRig.enqueued.find((e) => String(e.payload.items?.[0] ?? "").includes("找到神作"));
    assert.ok(finalEntry, "首任务最终正文必须已入队");
    assert.notEqual(
      String(busyEntry.payload.key),
      String(finalEntry.payload.key),
      "cmd_eh_busy 的 outbox key 绝不能与首任务最终正文的 cmd-eh:<chatKey>:<messageId> 碰撞",
    );
    assert.equal(String(finalEntry.payload.key), `cmd-eh:${GROUP}:888`);
  } finally {
    raceRig.cleanup();
  }

  // 5) 热开关关闭 / 缺模型链 / 停机中止
  const offRig = makeCommandRig({ ehGroups: ["659"], browserEnabled: false });
  try {
    assert.equal(await offRig.handler(makeMsg("/eh 关")), messages["cmd_eh_disabled"]);
  } finally {
    offRig.cleanup();
  }

  const noModelRig = makeCommandRig({ ehGroups: ["659"], ehChain: [] });
  try {
    assert.equal(await noModelRig.handler(makeMsg("/eh 没模型")), messages["cmd_eh_no_model"]);
  } finally {
    noModelRig.cleanup();
  }

  const ac = new AbortController();
  ac.abort();
  const abortedRig = makeCommandRig({ ehGroups: ["659"], abortController: ac });
  try {
    assert.equal(await abortedRig.handler(makeMsg("/eh 停机")), "[eh-aborted]");
    assert.equal(abortedRig.enqueued.length, 0);
  } finally {
    abortedRig.cleanup();
  }
});
