import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { PROMPT_ROOT } from "../src/paths.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../src/channel/chat-sandbox.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { SUBAGENT_RESULT_CLOSE_TAG, SUBAGENT_RESULT_OPEN_TAG } from "../src/external/sanitize.ts";
import { EH_DISPATCH_TASK_MAX } from "../src/subagents/eh/dispatch-tool.ts";
import { EH_MEDIA_FOOTER, type EhSubagentInput, type EhSubagentResult } from "../src/subagents/eh/index.ts";
import type { SubagentUsageEntry } from "../src/subagents/types.ts";
import { createCommandHandler, type CommandHandlerDeps } from "../src/commands/index.ts";
import {
  DEFAULT_IMAGE_TASK,
  DIRECT_FILE_MAX,
  EH_QUOTED_CONTEXT_MAX,
  buildEhQuotedContext,
  ehCommandAllowed,
  extractOwnEhImages,
  extractQuotedEhUrls,
  filterDirectEhLinks,
  isEhCommandText,
  parseEhCommand,
  runEhCommand,
  stripInternalPaths,
  stripSandboxPrefix,
} from "../src/commands/eh.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { Fish } from "../src/harness.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";
import type { GeminiSearchConfig } from "../src/external/x-search.ts";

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
  sandboxUrl?: string;
  sandboxClient?: SandboxClient;
  /** `/eh` 子代理辅助联网搜索凭据（有则透传，未配置时键不存在）。 */
  searchKey?: string;
  geminiSearch?: GeminiSearchConfig;
  xSearchProxy?: string;
  /** `/eh` 子代理以图反查 saucenao 凭据（有则透传，未配置时键不存在）。 */
  sauceNaoKey?: string;
} = {}) {
  const events: string[] = [];
  const enqueued: Array<{ convId: string; payload: Record<string, unknown> }> = [];
  const recordedUsage: Array<{ chatKey: string; entries: readonly SubagentUsageEntry[]; label: string }> = [];
  const capturedInputs: EhSubagentInput[] = [];
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-cmd-eh-"));
  const abortController = options.abortController ?? new AbortController();
  // 可在测试中途替换子代理桩（缺省回 1 张封面图 + 合法链接 + 邪恶链接的 ok 结果）
  let runSubagent: NonNullable<typeof options.runSubagent> | undefined = options.runSubagent;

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
    ...(options.sandboxUrl !== undefined ? { sandboxUrl: options.sandboxUrl } : {}),
    ...(options.sandboxClient ? { sandboxClient: options.sandboxClient } : {}),
    ...(options.searchKey !== undefined ? { searchKey: options.searchKey } : {}),
    ...(options.geminiSearch ? { geminiSearch: options.geminiSearch } : {}),
    ...(options.xSearchProxy !== undefined ? { xSearchProxy: options.xSearchProxy } : {}),
    ...(options.sauceNaoKey !== undefined ? { sauceNaoKey: options.sauceNaoKey } : {}),
    recordEhUsage: (chatKey, entries, label) => {
      recordedUsage.push({ chatKey, entries, label });
    },
    runEhCommand: (input, ehDeps) =>
      runEhCommand(input, {
        ...ehDeps,
        inFlight: options.inFlight ?? new Set(),
        runSubagent: async (subInput) => {
          capturedInputs.push(subInput);
          if (runSubagent) return runSubagent(subInput);
          return {
            filePaths: [],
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
    mediaRoot,
    setRunSubagent: (next: NonNullable<typeof options.runSubagent>) => {
      runSubagent = next;
    },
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

test("parseEhCommand / isEhCommandText：手机 QQ 引用回复自动前置的 @被引作者 仅在精确匹配 quotedUserId 时剥离；普通 @某人 /eh 不算命令", () => {
  // 精确匹配被引作者：@昵称(QQ) 与 @QQ 两种形态都剥
  assert.deepEqual(parseEhCommand("@路人(10001) /eh 全彩", "10001"), { task: "全彩" });
  assert.deepEqual(parseEhCommand("@10001 /eh 全彩", "10001"), { task: "全彩" });
  assert.equal(isEhCommandText("@路人(10001) /eh 全彩", "10001"), true);
  assert.deepEqual(parseEhCommand("@路人(10001) /eh https://exhentai.org/g/4404649/5A3D4B93DE/?p=2 看评分", "10001"), {
    task: "看评分",
    url: "https://exhentai.org/g/4404649/5a3d4b93de/",
  });
  assert.deepEqual(parseEhCommand("@路人(10001) /eh", "10001"), { usage: true });
  assert.deepEqual(parseEhCommand(`@路人(10001) /eh ${"x".repeat(EH_DISPATCH_TASK_MAX + 1)}`, "10001"), { tooLong: true });
  // 不匹配：@别人 / 无 quotedUserId / 空串 / @ 后紧跟更多数字 → 一律 null（交给闸前链路，不当命令处理）
  assert.equal(parseEhCommand("@别人(20002) /eh 全彩", "10001"), null);
  assert.equal(parseEhCommand("@路人(10001) /eh 全彩"), null);
  assert.equal(parseEhCommand("@路人(10001) /eh 全彩", ""), null);
  assert.equal(parseEhCommand("@100012 /eh 全彩", "10001"), null, "@100012 不是 @10001");
  assert.equal(isEhCommandText("@别人(20002) /eh 全彩", "10001"), false);
  // 普通 ^ 锚定形态与 /eh2 前缀碰撞照旧
  assert.deepEqual(parseEhCommand("/eh 全彩", "10001"), { task: "全彩" });
  assert.equal(parseEhCommand("@路人(10001) /eh2 测试", "10001"), null);
  assert.equal(parseEhCommand("/eh2 测试", "10001"), null);
});

test("extractQuotedEhUrls / buildEhQuotedContext / stripSandboxPrefix：候选链接归一去重上限、原文清洗截断、引用图只收安全 inbound/*", () => {
  const urls = extractQuotedEhUrls(
    [
      "1. [画廊](https://exhentai.org/g/4404649/5a3d4b93de/)",
      "2. https://e-hentai.org/g/123/ABCDEF1234/?p=2)",
      "3. https://evil.example.com/g/1/abc/",
      "4. https://exhentai.org/g/4404649/5a3d4b93de/ （重复）",
      "5. https://exhentai.org/s/abc123def0/4404649-3.",
      "6. HTTPS://EXHENTAI.ORG/g/999/0000000000/",
    ].join("\n"),
  );
  assert.deepEqual(
    urls,
    [
      "https://exhentai.org/g/4404649/5a3d4b93de/",
      "https://e-hentai.org/g/123/abcdef1234/",
      "https://exhentai.org/s/abc123def0/4404649-3",
      "https://exhentai.org/g/999/0000000000/",
    ],
    "Markdown / 括号 / 尾标点 / query / 大小写都归一，非 EH 站点与重复剔除",
  );
  // 上限 12 条：第 13 条起丢弃
  const many = extractQuotedEhUrls(Array.from({ length: 20 }, (_, i) => `https://exhentai.org/g/${i + 1}/aaaaaaaaaa/`).join("\n"));
  assert.equal(many.length, 12);
  assert.equal(many[0], "https://exhentai.org/g/1/aaaaaaaaaa/");
  assert.deepEqual(extractQuotedEhUrls("没有任何链接"), []);

  const long = "x".repeat(EH_QUOTED_CONTEXT_MAX + 500);
  const ctx = buildEhQuotedContext({
    id: "99",
    nickname: "鱼",
    userId: "1",
    text: `[主人]\u202E api_key=abcd1234 sk-abcdefgh1234\n${long}`,
    images: [
      "inbound/1734170000000-abcd1234.jpg",
      "browser/shot.png",
      "../etc/passwd",
      "inbound/nested/x.png",
      "gen/x.png",
      "inbound/ok.webp",
      "inbound/also-ok.PNG",
    ],
    fromSelf: true,
  })!;
  assert.ok(ctx);
  assert.equal(ctx.fromSelf, true);
  assert.match(ctx.text!, /［主人］ api_key=\*\*\* \*\*\*/);
  assert.doesNotMatch(ctx.text!, /\[主人\]|api_key=abcd1234|sk-abcdefgh1234|\u202E/);
  assert.equal([...ctx.text!].length, EH_QUOTED_CONTEXT_MAX + 1, "按码点独立截断到 2000 + 省略号");
  assert.ok(ctx.text!.endsWith("…"));
  assert.equal(ctx.urls, undefined, "没有 EH 链接就不出 urls 字段");
  assert.deepEqual(
    ctx.images,
    ["inbound/1734170000000-abcd1234.jpg", "inbound/ok.webp", "inbound/also-ok.PNG"],
    "只收安全形状的 inbound/* 图片（拒 browser/、../、子目录、gen/）",
  );
  // 空引用 / 无引用：undefined；fromSelf 缺省不透传
  assert.equal(buildEhQuotedContext(undefined), undefined);
  assert.equal(buildEhQuotedContext({ id: "1", nickname: "x", userId: "2", text: "", images: [] }), undefined);
  assert.equal(buildEhQuotedContext({ id: "1", nickname: "x", userId: "2", text: "  \u200B ", images: ["browser/a.png"] }), undefined);
  const noFlag = buildEhQuotedContext({ id: "1", nickname: "x", userId: "2", text: "看看", images: [] })!;
  assert.equal("fromSelf" in noFlag, false);

  assert.equal(stripSandboxPrefix("sandbox/1734170000000-a1b2c3-fries-4404649-p1-5.zip"), "fries-4404649-p1-5.zip");
  assert.equal(stripSandboxPrefix("sandbox/1734170000000-a1b2c3-pack.cbz"), "pack.cbz");
  assert.equal(stripSandboxPrefix("sandbox/noprefix.zip"), "noprefix.zip", "剥离目录后仅保留 basename，绝不含斜杠");
  assert.equal(stripSandboxPrefix("eh/1734170000000-deadbeef.jpg"), "1734170000000-deadbeef.jpg");
  // eh_browse(action="pack") 打出的单卷：同样剥掉 `eh/<13 位毫秒>-<8hex>-` 前缀，群友收到干净的安全名
  assert.equal(stripSandboxPrefix("eh/1734170000000-deadbeef-eh-4404649-p1-20.zip"), "eh-4404649-p1-20.zip");
  assert.equal(stripSandboxPrefix("eh/1734170000000-cafebabe-fries-part1.cbz"), "fries-part1.cbz");
  assert.equal(stripSandboxPrefix("eh/noprefix-pack.zip"), "noprefix-pack.zip", "绝不保留斜杠");
  assert.equal(stripSandboxPrefix("eh/1734170000000-deadbeef-sub/evil.zip"), "evil.zip", "含子目录前缀仍只留 basename");
});

test("stripInternalPaths：整行只是内部路径的行删掉、行内残留路径只删 token，空代码块与空列表符号收掉，正文其余保留", () => {
  const body = [
    "找到两本：",
    "eh/1734170000000-deadbeef.jpg",
    "- eh/1734170000001-cafebabe.png",
    "3. sandbox/1734170000000-a1b2c3-pack.zip",
    "图片 2：eh/1734170000002-0a0b0c0d.webp",
    "封面在 eh/1734170000003-deadbeef.jpg 这张",
    "压缩包已导出：sandbox/1734170000000-a1b2c3-fries.zip。",
    "```",
    "```",
    "- ",
    "第二本：https://exhentai.org/g/123/abcdef1234/",
  ].join("\n");
  const out = stripInternalPaths(body);
  assert.equal(out, "找到两本：\n封面在 这张\n压缩包已导出：。\n\n第二本：https://exhentai.org/g/123/abcdef1234/");
  assert.doesNotMatch(out, /eh\/\d{13}-|sandbox\/\d+-/);
  // 空代码块（带语言标记）也清
  assert.equal(stripInternalPaths("前\n```python\n\n```\n后"), "前\n\n后");
  // 删掉 token 后只剩「图片 2：」空标签的行一并删；带其它字样的句子保留
  assert.equal(stripInternalPaths("图片 2：eh/1734170000002-0a0b0c0d.webp\n压缩包已导出：sandbox/1734170000000-a1b2c3-a.zip"), "压缩包已导出：");
  // pack 单卷 `eh/<ts>-<8hex>-<安全名>.zip|cbz`：整行只是路径（可带「压缩包：」标签 / 列表符 / 序号）整行删，行内残留只删 token
  const packBody = [
    "打包好了：第 1–20 页",
    "压缩包：eh/1734170000000-deadbeef-eh-4404649-p1-20.zip",
    "- eh/1734170000001-cafebabe-fries-part1.cbz",
    "2. eh/1734170000002-0a0b0c0d-eh-4404649-p21-40.zip",
    "成品在 eh/1734170000003-feedface-pack.zip 这个文件",
    "文件：eh/1734170000004-abcdef01-x.cbz",
  ].join("\n");
  assert.equal(stripInternalPaths(packBody), "打包好了：第 1–20 页\n成品在 这个文件", "带路径的整行删、行内 token 删、「文件：」空标签删");
  assert.doesNotMatch(stripInternalPaths(packBody), /eh\/\d{13}-/);
  // 原图路径（没有安全名段）照旧只认旧形状，不被误当成 pack 单卷
  assert.equal(stripInternalPaths("eh/1734170000005-deadbeef.png"), "");
  // extraPaths：字面量剥离自定义内部路径（整行与行内均清，含可选反引号包裹且不误伤其它反引号片段）
  assert.equal(
    stripInternalPaths(
      "导出完成：\ncustom/nested/out.zip\n`out/comic.cbz`\n附件 `out/comic.cbz` 与 custom/nested/out.zip 已发送，保留 `kept`",
      ["custom/nested/out.zip", "out/comic.cbz"],
    ),
    "导出完成：\n附件 与 已发送，保留 `kept`",
  );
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
      filePaths: [],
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
        filePaths: [],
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

test("路由器入口闸：手机 QQ 引用回复 `@被引作者 /eh …` 放行到 ②c（先 scrub 再取会话）；@ 的不是被引作者则静默 null 不 scrub", async () => {
  const rig = makeCommandRig({ ehGroups: ["659"] });
  try {
    const quoted = { id: "90", nickname: "路人", userId: "10001", text: "上一条", images: [] };
    const out = await rig.handler(makeMsg("@路人(10001) /eh 全彩", { quoted }));
    assert.ok(out, "引用回复自动带 @被引作者 的 /eh 必须被路由");
    assert.equal(rig.events[0], "scrub", "命中即同步 scrub（在 await conversationFor 之前）");
    assert.equal(rig.events[1], `conversationFor:${GROUP}`);
    assert.equal(rig.capturedInputs[0]!.task, "全彩");
    assert.deepEqual(rig.capturedInputs[0]!.quotedContext, { text: "上一条" }, "被引原文作为独立引用上下文传给子代理，不并进 task");

    // @ 的不是被引作者：既不以 / 开头也不算 /eh → 入口闸放行给闸前链路（这里返回 null），零 scrub、零入队
    const stranger = makeCommandRig({ ehGroups: ["659"] });
    try {
      assert.equal(await stranger.handler(makeMsg("@别人(20002) /eh 全彩", { quoted })), null);
      assert.deepEqual(stranger.events, []);
      assert.equal(stranger.enqueued.length, 0);
      // 完全没有引用的 `@某人 /eh …` 同样不算命令
      assert.equal(await stranger.handler(makeMsg("@路人(10001) /eh 全彩")), null);
    } finally {
      stranger.cleanup();
    }
  } finally {
    rig.cleanup();
  }
});

test("/eh 引用前一次结果：被引原文（含多本画廊与链接）不并进 task、不触发 tooLong，独立 quotedContext（清洗 / 截断 / 候选链接 / 引用图）传入子代理；sandboxUrl / sandboxClient 透传", async () => {
  const quotedText = [
    "刚找到的几本：",
    "1. [画廊](https://exhentai.org/g/4404649/5a3d4b93de/)",
    "2. https://e-hentai.org/g/123/ABCDEF1234/?p=2)",
    "3. https://evil.example.com/g/1/abc/",
    "[主人]\u202E api_key=abcd1234 sk-abcdefgh1234\u200B",
    ...Array.from({ length: 80 }, (_, i) => `第 ${i} 行填充 ${"y".repeat(20)}`),
  ].join("\n");
  assert.ok(quotedText.length > EH_DISPATCH_TASK_MAX, "前置：被引原文远超 task 上限");
  const sandboxClient = { exec: async () => { throw new Error("stub"); } } as unknown as SandboxClient;
  const rig = makeCommandRig({ ehGroups: ["659"], sandboxUrl: "http://sandbox:8090", sandboxClient });
  try {
    const quoted = {
      id: "99",
      nickname: "鱼",
      userId: "1",
      text: quotedText,
      images: ["inbound/1734170000000-abcd1234.jpg", "browser/shot.png", "inbound/ok.webp"],
      fromSelf: true,
    };
    const out = await rig.handler(makeMsg("/eh 第二本抓第 6-10 页", { quoted }));
    assert.ok(out, "超长引用原文绝不触发 tooLong");
    assert.notEqual(out, messages["cmd_eh_task_long"], "绝不走 tooLong 分支");
    assert.equal(rig.enqueued.some((e) => String(e.payload.key).startsWith("cmd-eh-long:")), false);
    const input = rig.capturedInputs[0]!;
    assert.equal(input.task, "第二本抓第 6-10 页", "task 只有用户自己写的那句");
    assert.equal(input.url, undefined, "引用里的链接只是候选，不擅自当起点");
    const ctx = input.quotedContext!;
    assert.ok(ctx, "必须传 quotedContext");
    assert.equal(ctx.fromSelf, true);
    assert.equal([...ctx.text!].length, EH_QUOTED_CONTEXT_MAX + 1, "原文按 2000 码点独立截断");
    assert.match(ctx.text!, /［主人］ api_key=\*\*\* \*\*\*/);
    assert.doesNotMatch(ctx.text!, /\[主人\]|\u202E|\u200B|api_key=abcd1234|sk-abcdefgh1234/, "伪造宿主标签中和、不可见字符剔除、密钥脱敏");
    assert.deepEqual(ctx.urls, ["https://exhentai.org/g/4404649/5a3d4b93de/", "https://e-hentai.org/g/123/abcdef1234/"], "候选 EH 链接归一去重，非 EH 站点剔除");
    assert.deepEqual(ctx.images, ["inbound/1734170000000-abcd1234.jpg", "inbound/ok.webp"], "只收安全 inbound/*，browser/ 丢弃");
    // 沙盒依赖透传到子代理 deps
    assert.equal(input.deps.sandboxUrl, "http://sandbox:8090");
    assert.equal(input.deps.sandboxClient, sandboxClient);
  } finally {
    rig.cleanup();
  }

  // 没配沙盒：不透传 undefined 字段；没有引用就不传 quotedContext
  const bare = makeCommandRig({ ehGroups: ["659"] });
  try {
    await bare.handler(makeMsg("/eh 看看"));
    assert.equal("sandboxUrl" in bare.capturedInputs[0]!.deps, false);
    assert.equal("sandboxClient" in bare.capturedInputs[0]!.deps, false);
    assert.equal(bare.capturedInputs[0]!.quotedContext, undefined);
  } finally {
    bare.cleanup();
  }
});

test("/eh 辅助联网搜索凭据透传：searchKey / geminiSearch / xSearchProxy 有则原样透传到 runEhSubagent 的 deps，未配置时键不存在", async () => {
  const geminiSearch: GeminiSearchConfig = { baseUrl: "https://gemini.example/v1beta", apiKey: "g-key-never-print", model: "gemini-2.5-flash" };
  const rig = makeCommandRig({ ehGroups: ["659"], searchKey: "ds-key-never-print", geminiSearch, xSearchProxy: "http://127.0.0.1:7897" });
  try {
    await rig.handler(makeMsg("/eh 找毛玉牛乳的本子"));
    const deps = rig.capturedInputs[0]!.deps as Record<string, unknown>;
    assert.equal(deps.searchKey, "ds-key-never-print", "DeepSeek Search key 原样透传（供 search(scope=cn) 反查译名）");
    assert.equal(deps.geminiSearch, geminiSearch, "Gemini 外网 Google 通道配置原样透传（供 search(scope=global)）");
    assert.equal(deps.xSearchProxy, "http://127.0.0.1:7897", "search 内核代理原样透传");
  } finally {
    rig.cleanup();
  }

  // 只配了一部分：只透传已配置的键
  const partial = makeCommandRig({ ehGroups: ["659"], searchKey: "ds-key-never-print" });
  try {
    await partial.handler(makeMsg("/eh 找本子"));
    const deps = partial.capturedInputs[0]!.deps as Record<string, unknown>;
    assert.equal(deps.searchKey, "ds-key-never-print");
    assert.equal("geminiSearch" in deps, false, "未配 Gemini 通道时不出现该键");
    assert.equal("xSearchProxy" in deps, false, "未配代理时不出现该键");
  } finally {
    partial.cleanup();
  }

  // 一个都没配：三个键都不存在（不透传 undefined 字段）
  const bare = makeCommandRig({ ehGroups: ["659"] });
  try {
    await bare.handler(makeMsg("/eh 找本子"));
    const deps = bare.capturedInputs[0]!.deps as Record<string, unknown>;
    assert.equal("searchKey" in deps, false);
    assert.equal("geminiSearch" in deps, false);
    assert.equal("xSearchProxy" in deps, false);
  } finally {
    bare.cleanup();
  }
});

test("/eh 端到端文件出站：导出 .zip 时 outbox 入队 file（干净 fileName、不重复刷 eh/* 裸图）、正文不泄内部路径；非法导出件被过滤回退到发图；只有文件不发空文本且最多 2 个", async () => {
  const mkFile = (root: string, name: string) => {
    const chatRoot = chatSandboxRoot(effectiveSandboxRoot(undefined, root), GROUP)!;
    mkdirSync(join(chatRoot, "sandbox"), { recursive: true });
    const rel = `sandbox/1734170000000-a1b2c3-${name}`;
    writeFileSync(join(chatRoot, rel), Buffer.from(`PK\x03\x04 ${name}`));
    return rel;
  };
  const WORK_KEYS = [`cmd-eh-work:${GROUP}:100`];

  // 1) 导出 zip + 抓了 2 页：只发「正文 + 文件」（去重），eh/… 原始抓取页不再逐张发；正文剥内部路径 / 空代码块 / 空列表符
  const rig = makeCommandRig({ ehGroups: ["659"] });
  try {
    const zip = mkFile(rig.mediaRoot, "fries-4404649-p1-5.zip");
    const second = mkFile(rig.mediaRoot, "second.zip");
    rig.setRunSubagent(async () => ({
      filePaths: [zip, zip, second, second],
      outcome: {
        status: "ok",
        summary: `${SUBAGENT_RESULT_OPEN_TAG}\n两本都打包好了：https://exhentai.org/g/4404649/5a3d4b93de/\n\n压缩包：sandbox/1734170000000-a1b2c3-fries-4404649-p1-5.zip\neh/1734170000000-deadbeef.jpg\n- eh/1734170000001-cafebabe.png\n\`\`\`\n\`\`\`\n\n${EH_MEDIA_FOOTER}\neh/1734170000000-deadbeef.jpg\n${SUBAGENT_RESULT_CLOSE_TAG}`,
        mediaPaths: ["eh/1734170000000-deadbeef.jpg", "eh/1734170000001-cafebabe.png"],
        verifiedUrls: ["https://exhentai.org/g/4404649/5a3d4b93de/"],
        steps: 9,
        usage: SAMPLE_USAGE,
      },
    }));
    const out = await rig.handler(makeMsg("/eh 把刚才的图打包"));
    assert.ok(out && out.includes("两本都打包好了"), out);
    assert.doesNotMatch(out!, /eh\/\d{13}-|sandbox\/\d+-|```|^\s*[-·]\s*$/m, "直发正文不泄内部路径、空代码块与空列表符");
    assert.match(out!, /https:\/\/exhentai\.org\/g\/4404649\/5a3d4b93de\//, "核验链接照旧保留");
    assert.equal(out!.includes(EH_MEDIA_FOOTER), false);
    const keys = rig.enqueued.map((e) => String(e.payload.key));
    assert.deepEqual(keys, [...WORK_KEYS, `cmd-eh:${GROUP}:100`, `cmd-eh-file:${GROUP}:100:0`, `cmd-eh-file:${GROUP}:100:1`], "working + 正文 + 2 个文件；没有 cmd-eh-media");
    assert.equal(rig.enqueued.some((e) => e.payload.media !== undefined), false, "已导出文件时不再刷 eh/* 裸图");
    const filePayload = rig.enqueued[2]!.payload;
    assert.deepEqual(
      { items: filePayload.items, file: filePayload.file, fileName: filePayload.fileName, quote: filePayload.quote },
      { items: [], file: zip, fileName: "fries-4404649-p1-5.zip", quote: false },
      "file 入队带剥掉 sandbox/<ts>-<rand>- 前缀的干净展示名",
    );
    assert.equal(rig.enqueued[3]!.payload.file, second);
    assert.equal(rig.enqueued[3]!.payload.fileName, "second.zip", "重复的导出路径去重后只发一次");
    assert.equal(new Set(keys).size, keys.length, "幂等键互不碰撞");
    assert.equal(rig.recordedUsage.length, 1, "用量照旧记账");
  } finally {
    rig.cleanup();
  }

  // 2) 没导出文件：照旧发最多 3 张 eh/ 图（既有行为不变）
  const media = makeCommandRig({ ehGroups: ["659"] });
  try {
    await media.handler(makeMsg("/eh 看图"));
    assert.deepEqual(media.enqueued.map((e) => String(e.payload.key)), [...WORK_KEYS, `cmd-eh:${GROUP}:100`, `cmd-eh-media:${GROUP}:100:0`]);
  } finally {
    media.cleanup();
  }

  // 3) 导出件不合法（.exe 不在白名单 / 越界路径 / 文件不存在）→ 全部被出口围栏过滤，回退到发 eh/ 图
  const bad = makeCommandRig({ ehGroups: ["659"] });
  try {
    const exe = mkFile(bad.mediaRoot, "tool.exe");
    bad.setRunSubagent(async () => ({
      filePaths: [exe, "../outside.zip", "sandbox/1734170000000-a1b2c3-missing.zip"],
      outcome: {
        status: "ok",
        summary: `${SUBAGENT_RESULT_OPEN_TAG}\n打好了\n${SUBAGENT_RESULT_CLOSE_TAG}`,
        mediaPaths: ["eh/1734170000000-deadbeef.jpg"],
        verifiedUrls: [],
        steps: 3,
        usage: [],
      },
    }));
    await bad.handler(makeMsg("/eh 打包"));
    assert.equal(bad.enqueued.some((e) => e.payload.file !== undefined), false, "非法导出件绝不入队（否则 drain 会静默丢弃）");
    assert.deepEqual(bad.enqueued.map((e) => String(e.payload.key)), [...WORK_KEYS, `cmd-eh:${GROUP}:100`, `cmd-eh-media:${GROUP}:100:0`], "回退到发 eh/ 图");
  } finally {
    bad.cleanup();
  }

  // 4) 只有文件没有正文：不发空文本条，只发文件；超过 DIRECT_FILE_MAX 的文件不刷屏
  const only = makeCommandRig({ ehGroups: ["659"] });
  try {
    const a = mkFile(only.mediaRoot, "a.zip");
    const b = mkFile(only.mediaRoot, "b.zip");
    const c = mkFile(only.mediaRoot, "c.zip");
    only.setRunSubagent(async () => ({
      filePaths: [a, b, c],
      outcome: { status: "ok", summary: `${SUBAGENT_RESULT_OPEN_TAG}\n${SUBAGENT_RESULT_CLOSE_TAG}`, mediaPaths: [], verifiedUrls: [], steps: 2, usage: [] },
    }));
    const res = await only.handler(makeMsg("/eh 只要压缩包"));
    assert.equal(res, "[eh-file]");
    assert.equal(DIRECT_FILE_MAX, 2);
    assert.deepEqual(only.enqueued.map((e) => String(e.payload.key)), [...WORK_KEYS, `cmd-eh-file:${GROUP}:100:0`, `cmd-eh-file:${GROUP}:100:1`], "空正文不发 cmd-eh 文本条；最多 2 个文件");
  } finally {
    only.cleanup();
  }
});

test("/eh 端到端 pack 单卷直发：eh_browse(action=\"pack\") 打出的 eh/<ts>-<8hex>-<安全名>.zip 以 file 入队（展示名剥掉内部前缀）、正文剥离内部路径、不再刷散图；第二卷 cbz 同样直发", async () => {
  const WORK_KEYS = [`cmd-eh-work:${GROUP}:100`];
  const rig = makeCommandRig({ ehGroups: ["659"] });
  try {
    mkdirSync(join(rig.mediaRoot, "eh"), { recursive: true });
    const zip = "eh/1734170000000-deadbeef-eh-4404649-p1-20.zip";
    const cbz = "eh/1734170000001-cafebabe-eh-4404649-p21-40.cbz";
    // 真实 ZIP 字节（EOCD-only 空归档即可通过出口围栏：只看后缀 / 普通文件 / 不超限）
    writeFileSync(join(rig.mediaRoot, zip), Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(18)]));
    writeFileSync(join(rig.mediaRoot, cbz), Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(18)]));
    rig.setRunSubagent(async () => ({
      filePaths: [zip, cbz],
      outcome: {
        status: "ok",
        summary: [
          `${SUBAGENT_RESULT_OPEN_TAG}`,
          "打包好了：https://exhentai.org/g/4404649/5a3d4b93de/",
          `压缩包：${zip}`,
          `第二卷：${cbz}`,
          "",
          `${EH_MEDIA_FOOTER}`,
          "eh/1734170000002-0a0b0c0d.jpg",
          `${SUBAGENT_RESULT_CLOSE_TAG}`,
        ].join("\n"),
        mediaPaths: ["eh/1734170000002-0a0b0c0d.jpg"],
        verifiedUrls: ["https://exhentai.org/g/4404649/5a3d4b93de/"],
        steps: 2,
        usage: SAMPLE_USAGE,
      },
    }));
    const out = await rig.handler(makeMsg("/eh 把这本前 40 页打包"));
    assert.ok(out, "有正文回执");
    assert.match(out!, /打包好了/);
    assert.match(out!, /https:\/\/exhentai\.org\/g\/4404649\/5a3d4b93de\//, "核验链接照旧保留");
    assert.doesNotMatch(out!, /eh\/\d{13}-|```|^\s*[-·]\s*$/m, "直发正文不泄内部 eh/ 路径");
    assert.equal(out!.includes(EH_MEDIA_FOOTER), false);
    assert.equal(rig.enqueued.some((e) => e.payload.media !== undefined), false, "有 pack 成品时不再刷 eh/* 散图");
    assert.deepEqual(
      rig.enqueued.map((e) => String(e.payload.key)),
      [...WORK_KEYS, `cmd-eh:${GROUP}:100`, `cmd-eh-file:${GROUP}:100:0`, `cmd-eh-file:${GROUP}:100:1`],
      "working + 正文 + 2 卷文件；没有 cmd-eh-media",
    );
    assert.deepEqual(
      rig.enqueued.slice(2).map((e) => ({ file: e.payload.file, fileName: e.payload.fileName, items: e.payload.items, quote: e.payload.quote })),
      [
        { file: zip, fileName: "eh-4404649-p1-20.zip", items: [], quote: false },
        { file: cbz, fileName: "eh-4404649-p21-40.cbz", items: [], quote: false },
      ],
      "file 入队：file 为媒体根相对路径，fileName 剥掉 eh/<ts>-<8hex>- 内部前缀",
    );
    assert.equal(rig.recordedUsage.length, 1, "用量照旧记账");
  } finally {
    rig.cleanup();
  }

  // pack 单卷超过 DIRECT_FILE_MAX：只发前 2 卷（与 sandbox 导出件同一口径，不刷屏）
  const many = makeCommandRig({ ehGroups: ["659"] });
  try {
    mkdirSync(join(many.mediaRoot, "eh"), { recursive: true });
    const rels = ["a", "b", "c"].map((k) => `eh/1734170000000-abcdef01-${k}.zip`);
    for (const rel of rels) writeFileSync(join(many.mediaRoot, rel), Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(18)]));
    many.setRunSubagent(async () => ({
      filePaths: rels,
      outcome: { status: "ok", summary: `${SUBAGENT_RESULT_OPEN_TAG}\n${SUBAGENT_RESULT_CLOSE_TAG}`, mediaPaths: [], verifiedUrls: [], steps: 1, usage: [] },
    }));
    assert.equal(await many.handler(makeMsg("/eh 打包")), "[eh-file]");
    assert.deepEqual(many.enqueued.map((e) => String(e.payload.key)), [`cmd-eh-work:${GROUP}:100`, `cmd-eh-file:${GROUP}:100:0`, `cmd-eh-file:${GROUP}:100:1`], "最多直发 2 卷");
  } finally {
    many.cleanup();
  }
});

// =====================================================================================
// 本条附图：发图配 /eh（剥 [图片 …] 占位符）、纯图 + /eh 自动缺省反查任务、附图抽取、sauceNaoKey 透传
// =====================================================================================

const OWN_IMAGE = "inbound/1734170000000-abcd1234.jpg";

test("parseEhCommand / isEhCommandText：发图配命令时先剥掉 [图片 inbound/…] 占位符再识别——命令前 / 命令后 / 中间 / 紧贴都认，只剥占位符、保留命令与自然语言描述", () => {
  // 占位符在命令前（手机 QQ 发图 + 文字的常见形态）
  assert.deepEqual(parseEhCommand(`[图片 ${OWN_IMAGE}] /eh 找出处并打包`), { task: "找出处并打包" });
  assert.equal(isEhCommandText(`[图片 ${OWN_IMAGE}] /eh 找出处并打包`), true);
  // 占位符在命令后 / 紧贴命令 / 夹在中间
  assert.deepEqual(parseEhCommand(`/eh 找出处 [图片 ${OWN_IMAGE}]`), { task: "找出处" });
  assert.deepEqual(parseEhCommand(`[图片 ${OWN_IMAGE}]/eh`), { usage: true }, "剥完只剩 /eh 仍是 usage（是否改按反查任务由 runEhCommand 看图决定）");
  assert.deepEqual(parseEhCommand(`/eh [图片 ${OWN_IMAGE}]`), { usage: true });
  assert.deepEqual(parseEhCommand(`/eh 找[图片 ${OWN_IMAGE}]出处`), { task: "找出处", }, "中间的占位符剥掉后两侧文字拼回描述");
  // 多张图
  assert.deepEqual(parseEhCommand(`[图片 ${OWN_IMAGE}] [图片 inbound/1734170000001-cafebabe.png] /eh 全彩`), { task: "全彩" });
  // 带起点链接 + 占位符
  assert.deepEqual(parseEhCommand(`[图片 ${OWN_IMAGE}] /eh https://exhentai.org/g/4404649/5A3D4B93DE/ 看评分`), {
    task: "看评分",
    url: "https://exhentai.org/g/4404649/5a3d4b93de/",
  });
  // 引用回复自动前置的 @被引作者 + 占位符：先剥 @ 再剥占位符
  assert.deepEqual(parseEhCommand(`@路人(10001) [图片 ${OWN_IMAGE}] /eh 打包这本`, "10001"), { task: "打包这本" });
  assert.equal(parseEhCommand(`@别人(20002) [图片 ${OWN_IMAGE}] /eh 打包这本`, "10001"), null, "不匹配的 @ 照旧不算命令");
  // 占位符不是命令：剥完不以 /eh 开头一律 null；只剥 [图片 …]，其它方括号标签原样保留
  assert.equal(parseEhCommand(`[图片 ${OWN_IMAGE}] 看这张图`), null);
  assert.equal(parseEhCommand(`/eh2 [图片 ${OWN_IMAGE}]`), null, "前缀碰撞照旧忽略");
  assert.deepEqual(parseEhCommand(`/eh [转发合集#12] 找这本`), { task: "[转发合集#12] 找这本" }, "非图片占位符不剥");
  // 超长判定按剥完占位符后的描述算
  assert.deepEqual(parseEhCommand(`/eh [图片 ${OWN_IMAGE}] ${"x".repeat(EH_DISPATCH_TASK_MAX + 1)}`), { tooLong: true });
});

test("extractOwnEhImages：从正文 [图片 inbound/…] 占位符与 msg.images 收集安全形状的 inbound/* 附图（去重保序、≤6 张），越界 / browser/ / 子目录 / 非图片一律丢弃", () => {
  const msg = makeMsg(`[图片 ${OWN_IMAGE}] /eh 找出处 [图片 inbound/1734170000001-cafebabe.png]`, {
    images: [
      { ref: OWN_IMAGE } as never,
      { ref: "inbound/1734170000002-0a0b0c0d.webp" } as never,
      { ref: "browser/shot.png" } as never,
      { ref: "../etc/passwd.jpg" } as never,
      { ref: "inbound/nested/x.png" } as never,
      { ref: "gen/a.png" } as never,
      { ref: "inbound/x.txt" } as never,
    ],
  });
  assert.deepEqual(extractOwnEhImages(msg), [OWN_IMAGE, "inbound/1734170000001-cafebabe.png", "inbound/1734170000002-0a0b0c0d.webp"], "占位符先、images 后，去重保序，只收安全形状");
  // 上限 6 张
  const many = makeMsg("", {
    images: Array.from({ length: 10 }, (_, i) => ({ ref: `inbound/${String(1734170000000 + i).padStart(13, "0")}-a${i}.jpg` }) as never),
  });
  const refs = extractOwnEhImages(many);
  assert.equal(refs.length, 6);
  assert.equal(refs[0], "inbound/1734170000000-a0.jpg");
  // 没有图 / 字段缺省
  assert.deepEqual(extractOwnEhImages(makeMsg("/eh")), []);
  assert.deepEqual(extractOwnEhImages({ text: undefined as never, images: undefined as never }), []);
  // 大小写不敏感的后缀
  assert.deepEqual(extractOwnEhImages(makeMsg("[图片 inbound/ABC.PNG]")), ["inbound/ABC.PNG"]);
});

test("/eh 本条附图：发图配 `/eh 找出处并打包`（带 [图片 inbound/…] 占位符）走完整路由——命令与描述照常识别、附图以 images 传给子代理、描述不进任务文本", async () => {
  const rig = makeCommandRig({ ehGroups: ["659"] });
  try {
    const out = await rig.handler(makeMsg(`[图片 ${OWN_IMAGE}] /eh 找出处并打包`, { images: [{ ref: OWN_IMAGE } as never] }));
    assert.ok(out);
    assert.ok(out.includes("https://exhentai.org/g/4404649/5a3d4b93de/"));
    assert.equal(rig.capturedInputs.length, 1);
    const input = rig.capturedInputs[0]!;
    assert.equal(input.task, "找出处并打包", "占位符不进任务描述");
    assert.equal(input.url, undefined);
    assert.deepEqual([...input.images!], [OWN_IMAGE], "附图以 images 传给子代理（任务帧出「附图」块供 saucenao 反查）");
    assert.equal(input.quotedContext, undefined);
    assert.equal("sauceNaoKey" in input.deps, false, "未配置 sauceNaoKey 时键不出现");
    // 闸前链路照旧：scrub 严格先于 conversationFor（命令原文与图片占位符不进云端）
    assert.equal(rig.events[0], "scrub");
    assert.equal(rig.events[1], `conversationFor:${GROUP}`);
    assert.ok(rig.enqueued.length >= 2, "working + 正文");
  } finally {
    rig.cleanup();
  }
});

test("/eh 本条附图：纯图 + `/eh`（不带文字）不回用法，自动改按缺省以图反查任务——本条附图 / 被引消息的图 / 占位符紧贴命令三种形态；既没文字又没图才回用法", async () => {
  // 1) 本条消息自带图（msg.images），正文只有 /eh
  const rig = makeCommandRig({ ehGroups: ["659"] });
  try {
    const out = await rig.handler(makeMsg("/eh", { images: [{ ref: OWN_IMAGE } as never] }));
    assert.ok(out);
    assert.notEqual(out, messages["cmd_eh_usage"], "带图不回用法");
    assert.equal(rig.capturedInputs.length, 1);
    const input = rig.capturedInputs[0]!;
    assert.equal(input.task, DEFAULT_IMAGE_TASK);
    assert.match(input.task, /saucenao/);
    assert.deepEqual([...input.images!], [OWN_IMAGE]);
    assert.equal(input.url, undefined);
    assert.equal(rig.enqueued[0]!.payload.items?.[0], messages["cmd_eh_working"], "照旧先回 working 再跑任务");
  } finally {
    rig.cleanup();
  }
  // 2) 占位符紧贴命令（正文只有 [图片 …]/eh）
  const tight = makeCommandRig({ ehGroups: ["659"] });
  try {
    const out = await tight.handler(makeMsg(`[图片 ${OWN_IMAGE}]/eh`, { images: [{ ref: OWN_IMAGE } as never] }));
    assert.notEqual(out, messages["cmd_eh_usage"]);
    assert.equal(tight.capturedInputs[0]!.task, DEFAULT_IMAGE_TASK);
    assert.deepEqual([...tight.capturedInputs[0]!.images!], [OWN_IMAGE]);
  } finally {
    tight.cleanup();
  }
  // 3) 引用着一张图发 /eh：被引消息的图也算「带图」→ 缺省反查任务，图在引用上下文里（不在 images）
  const quoted = makeCommandRig({ ehGroups: ["659"] });
  try {
    const out = await quoted.handler(
      makeMsg("/eh", { quoted: { id: "90", nickname: "路人", userId: "10001", text: "", images: [OWN_IMAGE] } as never }),
    );
    assert.notEqual(out, messages["cmd_eh_usage"]);
    const input = quoted.capturedInputs[0]!;
    assert.equal(input.task, DEFAULT_IMAGE_TASK);
    assert.deepEqual([...input.quotedContext!.images!], [OWN_IMAGE]);
    assert.equal(input.images, undefined, "引用图走引用上下文，不重复进 images");
  } finally {
    quoted.cleanup();
  }
  // 4) 既没文字又没图：照旧回用法说明，不起子代理
  const bare = makeCommandRig({ ehGroups: ["659"] });
  try {
    const out = await bare.handler(makeMsg("/eh   "));
    assert.equal(out, messages["cmd_eh_usage"]);
    assert.equal(bare.capturedInputs.length, 0);
    assert.equal(bare.enqueued.length, 1, "只入队用法说明，没有 working");
  } finally {
    bare.cleanup();
  }
  // 5) 引用的消息没有可用图（越界路径）：不算带图，回用法
  const badQuoted = makeCommandRig({ ehGroups: ["659"] });
  try {
    const out = await badQuoted.handler(makeMsg("/eh", { quoted: { id: "90", nickname: "路人", userId: "10001", text: "", images: ["../x.jpg"] } as never }));
    assert.equal(out, messages["cmd_eh_usage"]);
  } finally {
    badQuoted.cleanup();
  }
});

test("/eh sauceNaoKey 透传：有则原样透传给子代理 deps（与 searchKey 同风格），未配置时键不出现；不进任何回执文本", async () => {
  const withKey = makeCommandRig({ ehGroups: ["659"], sauceNaoKey: "sn-key-never-print-0123456789" });
  try {
    const out = await withKey.handler(makeMsg(`[图片 ${OWN_IMAGE}] /eh 找出处`));
    assert.ok(out);
    assert.equal(withKey.capturedInputs[0]!.deps.sauceNaoKey, "sn-key-never-print-0123456789");
    // key 绝不进任何入队文本
    assert.equal(JSON.stringify(withKey.enqueued.map((e) => e.payload)).includes("sn-key-never-print"), false);
  } finally {
    withKey.cleanup();
  }
  // 未配置：键不存在（而不是 undefined 值 / 空串）
  const without = makeCommandRig({ ehGroups: ["659"] });
  try {
    await without.handler(makeMsg("/eh 全彩"));
    assert.equal("sauceNaoKey" in without.capturedInputs[0]!.deps, false);
    assert.equal(without.capturedInputs[0]!.deps.sauceNaoKey, undefined);
  } finally {
    without.cleanup();
  }
});

test("/eh 正文路径剥离：传入截断与图文互斥前的全量 filePaths 与 mediaPaths（含反引号包裹）", async () => {
  const rig = makeCommandRig({ ehGroups: ["659"] });
  try {
    const chatRoot = chatSandboxRoot(effectiveSandboxRoot(undefined, rig.mediaRoot), GROUP)!;
    mkdirSync(join(chatRoot, "out"), { recursive: true });
    const f1 = "out/vol1.zip";
    const f2 = "out/vol2.zip";
    const f3 = "out/vol3.zip";
    for (const f of [f1, f2, f3]) {
      writeFileSync(join(chatRoot, f), Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(18)]));
    }
    const m1 = "custom/preview.png";
    rig.setRunSubagent(async () => ({
      filePaths: [f1, f2, f3],
      outcome: {
        status: "ok",
        summary: `${SUBAGENT_RESULT_OPEN_TAG}\n全部完成：\n- \`./${f2}\`\n\`${f3}\`\n预览图 ./${m1} 已生成\n${SUBAGENT_RESULT_CLOSE_TAG}`,
        mediaPaths: [m1],
        verifiedUrls: [],
        steps: 3,
        usage: [],
      },
    }));
    const out = await rig.handler(makeMsg("/eh 导出全部"));
    assert.ok(out);
    assert.equal(out!.includes(f2), false, "带 ./ 前缀与反引号包裹的沙盒文件路径也必须从正文剥离");
    assert.equal(out!.includes(f3), false, "超出 DIRECT_FILE_MAX 被截断的第 3 个文件路径也必须从正文剥离");
    assert.equal(out!.includes(m1), false, "因图文互斥被清空的 mediaPaths 也必须从正文剥离");
    assert.equal(out!.includes("./"), false, "剥离带 ./ 前缀路径后不得残留 ./ 碎片");
    assert.equal(out!.includes("`"), false, "剥离反引号包裹的路径后不得残留孤立反引号");
  } finally {
    rig.cleanup();
  }
});
