import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Message } from "@earendil-works/pi-ai/types";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openFish } from "../src/harness.ts";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { privateMemoryKeyOf } from "../src/memory/scope.ts";
import { historyInputProjection } from "../src/compact.ts";
import { formatLocalRoundTime, prependRoundTimeHint } from "../src/qq/round-input.ts";
import { MemoryDoc, MemoryPrivateDoc, WatchDoc } from "../src/store.ts";
import { GROUP_ONLY_TOOL_NAMES } from "../src/fish/prompt-inspect.ts";
import {
  buildDiagnostics,
  calibratePromptFromDb,
  defaultGroupProfileFixture,
  defaultMemoryFixture,
  defaultWatchedFixture,
  inspectInitialSessionPrompt,
  listDbConversations,
  readDbInspectFixtures,
} from "../src/fish/prompt-inspect.ts";
import * as promptInspect from "../src/fish/prompt-inspect.ts";
import type {
  CalibrationSectionDiff,
  CollapsedSectionInfo,
  DbConversationListResult,
  DbConversationSummary,
  DbInspectFixtures,
  DiagnosticSeverity,
  DurablePromptExtractResult,
  DurablePromptSectionInfo,
  DurablePromptToolInfo,
  DurablePromptView,
  InspectChatKind,
  InspectRoundKind,
  InspectStage,
  PromptCalibrationOptions,
  PromptCalibrationReport,
  PromptInspectDiagnostic,
  PromptInspectOptions,
  PromptInspectReport,
  PromptMatrixRow,
  RawMessageSummary,
  RatioEntry,
} from "../src/fish/prompt-inspect.ts";

/**
 * barrel 类型面编译期锁：20 个对外 type / interface 必须全部可经原路径解析（任一缺失即 TS2305）。
 * 纯类型别名在运行时被 strip，零开销；运行时导出面由下方「barrel 导出清单锁」用例锁定。
 */
type BarrelTypeSurface =
  | CalibrationSectionDiff
  | CollapsedSectionInfo
  | DbConversationListResult
  | DbConversationSummary
  | DbInspectFixtures
  | DiagnosticSeverity
  | DurablePromptExtractResult
  | DurablePromptSectionInfo
  | DurablePromptToolInfo
  | DurablePromptView
  | InspectChatKind
  | InspectRoundKind
  | InspectStage
  | PromptCalibrationOptions
  | PromptCalibrationReport
  | PromptInspectDiagnostic
  | PromptInspectOptions
  | PromptInspectReport
  | PromptMatrixRow
  | RawMessageSummary
  | RatioEntry;

const ctx = BACKGROUND_CONTEXT;

test("同源性：inspectInitialSessionPrompt 与直接拦截真实 openFish 逐字节一致", async () => {
  const chatKey = "qq:group:10001";
  const master = "2928390812";
  const profile = defaultGroupProfileFixture(chatKey, master);

  const report = await inspectInitialSessionPrompt({
    chatKey,
    kind: "group",
    engageMode: "free",
    uncensored: false,
    stage: "fresh",
    round: "custom",
    customUserText: "你好",
    master,
    includeRemind: false,
    groupProfile: profile,
  });

  // 独立构造真实 openFish + MemoryStorage 直接拦截 streamSimple
  const faux = fauxProvider({ id: "direct-cloud", name: "Direct Cloud" });
  faux.setResponses([fauxAssistantMessage("")]);
  const baseModels = createModels();
  baseModels.setProvider(faux.provider);
  let directMessages: readonly Message[] | undefined;
  const models = new Proxy(baseModels, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") {
        return (model: Parameters<typeof target.streamSimple>[0], context: Parameters<typeof target.streamSimple>[1], options?: Parameters<typeof target.streamSimple>[2]) => {
          if (directMessages === undefined) directMessages = context.messages.slice();
          return target.streamSimple(model, context, options);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

  const tempRoot = mkdtempSync(join(tmpdir(), "yg-direct-inspect-"));
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPT_ROOT,
    mediaRoot: join(tempRoot, "media"),
    workspaceRoot: join(tempRoot, "ws"),
    master,
    engagementOf: () => "free",
    emit: () => {},
    react: () => {},
    // 与 inspectInitialSessionPrompt 同款「生产恒有」的异步任务面：job_control + 4 个 dispatch_* 均为 eager，两边必须一致
    asyncJobs: { listForChat: () => [], cancel: () => false },
    asyncJobCoordinator: { enqueue: () => {
      throw new Error("test: 审查不派单");
    } },
  });
  try {
    const conv = await fish.group(chatKey, profile);
    await (await conv.submit({ type: "input", content: "你好" }, ctx)).wait(ctx);
  } finally {
    await fish.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }

  assert.ok(directMessages, "直接拦截应捕获到消息");
  assert.equal(report.collapsed.systemPrompt, getCurrentSystemPrompt(directMessages));
  assert.deepEqual(
    report.tools.eager.map((t) => t.name),
    getCurrentTools(directMessages).map((t) => t.name),
  );
});

test("人格书与 engage.md：群聊 system prompt 零人格残留、私聊拼人格书且不注入 engage：群聊 / 私聊 × 全部人格逐一核验", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const names = ["默认", ...Object.keys(prompts.personas)];
  assert.equal(names.length, 10);
  const matrix = await Promise.all(names.flatMap((persona) => (["group", "private"] as const).map(async (kind) => {
    const report = await inspectInitialSessionPrompt({ kind, persona, includeRemind: false, styleGuard: true });
    return { persona, kind, report };
  })));
  for (const { persona, kind, report } of matrix) {
    const label = `${persona}·${kind}`;
    assert.equal(report.route.effectivePersona, persona, `${label}：人格没有真正切过去`);
    const system = report.collapsed.systemPrompt;
    const personaBody = persona === "默认" ? prompts.persona : (prompts.personas[persona]?.body ?? "");
    assert.ok(personaBody.length > 0, `${label}：人格书为空`);
    assert.ok(system.includes(personaBody.slice(0, 40)), `${label}：必须拼入该人格的单文件档案`);
    assert.equal(report.collapsed.sections.some((s) => s.key === "scene"), false, `${label}：不得出现 scene section`);
    assert.equal(report.collapsed.sections.some((s) => s.key === "group_brain"), false, `${label}：不得出现 group_brain section`);
    if (kind === "group") {
      assert.ok(report.collapsed.sections.some((s) => s.key === "conduct"), `${label}：群聊应包含 conduct section`);
      assert.ok(report.collapsed.sections.some((s) => s.key === "anti_cliche"), `${label}：群聊应包含 anti_cliche section`);
      assert.ok(report.collapsed.sections.some((s) => s.key === "style_guard"), `${label}：群聊应包含 style_guard section`);
    } else {
      const privateConduct = report.collapsed.sections.find((s) => s.key === "conduct");
      assert.ok(privateConduct, `${label}：私聊应包含 conduct section`);
      assert.ok(privateConduct.text.includes(prompts.conduct.privateMaster), `${label}：主人私聊应注入 conduct/private.md`);
      assert.equal(report.collapsed.sections.some((s) => s.key === "anti_cliche"), false, `${label}：私聊不得包含 anti_cliche section`);
      assert.equal(report.collapsed.sections.some((s) => s.key === "style_guard"), false, `${label}：私聊不得包含 style_guard section`);
    }
    assert.equal(report.collapsed.sections.some((s) => /engage/i.test(s.key)), false, `${label}：不得出现独立 engage section`);
  }

  // 强模型（未命中 styleGuardModels）：群聊零 anti_cliche / style_guard，仅靠静态 prompt 发挥
  const strong = await inspectInitialSessionPrompt({ kind: "group", persona: "默认", includeRemind: false });
  assert.equal(strong.collapsed.sections.some((s) => s.key === "anti_cliche"), false, "未命中 styleGuardModels：群聊不注入 anti_cliche");
  assert.equal(strong.collapsed.sections.some((s) => s.key === "style_guard"), false, "未命中 styleGuardModels：群聊不注入 style_guard");
  assert.equal(strong.route.styleGuard, false, "route.styleGuard 应为 false");
});

test("root 路由审查视图与建会话同口径：套用 sessionToolChangeFor 剔除私聊专属 config，零 group_chat_exposes_private_tools", async () => {
  const report = await inspectInitialSessionPrompt({ kind: "root", includeRemind: false });
  const names = report.tools.eager.map((t) => t.name);
  assert.ok(!names.includes("config"), `root 路由工具面不得含 config，实际：${names.join(",")}`);
  assert.deepEqual([...report.tools.privateOnlyTools], [], "审查报告不得再把 config 计为暴露的私聊专属工具");
  assert.ok(!report.diagnostics.some((d) => d.code === "group_chat_exposes_private_tools"), `root 路由零 P0 工具面泄漏：${JSON.stringify(report.diagnostics.filter((d) => d.severity === "P0"))}`);
  assert.ok(names.includes("look") && names.includes("say_words") && names.includes("read_link"), "root / 群口径 7 个 Speaker 工具照常在册");
  const priv = await inspectInitialSessionPrompt({ kind: "private", includeRemind: false });
  assert.ok(priv.tools.eager.map((t) => t.name).includes("config"), "私聊仍含 config");
});

test("冷启动群聊与换页后（compacted）均零 P0/P1，GroupProfile 归入 group_profile section", async () => {
  const fresh = await inspectInitialSessionPrompt({
    kind: "group",
    engageMode: "free",
    uncensored: false,
    stage: "fresh",
  });
  assert.equal(fresh.collapsed.leadingContent.chars, 0, "fresh 群聊不应有前导非 section content");
  assert.equal(fresh.rawMessages[0]?.entryKind, "pi.system", "fresh 群聊首条应为 pi.system");
  assert.equal(fresh.diagnostics.filter((d) => d.severity === "P0").length, 0, "fresh 群聊 P0 应清零");
  assert.equal(fresh.diagnostics.filter((d) => d.severity === "P1").length, 0, "fresh 群聊 P1 应清零");
  assert.ok(fresh.collapsed.ratios.groupProfile.chars > 0, "fresh 群聊应通过 group_profile section 注入群档案");
  assert.equal(fresh.collapsed.sections.some((s) => s.key === "ops"), false, "群聊不应注入 ops section");
  assert.deepEqual(fresh.tools.privateOnlyTools, [], "群聊工具面不得暴露私聊专属工具 config");
  assert.deepEqual(fresh.tools.deferred, [], "全静态 eager：群聊不得有 deferred 残留");

  const compacted = await inspectInitialSessionPrompt({
    kind: "group",
    engageMode: "free",
    uncensored: false,
    stage: "compacted",
  });
  assert.equal(compacted.collapsed.leadingContent.chars, 0);
  assert.equal(compacted.rawMessages[0]?.entryKind, "pi.system", "compacted 重排后首条 system 应准确标注为 pi.system");
  assert.equal(compacted.rawMessages[1]?.entryKind, "pi.reset", "compacted 第二条应准确标注为 pi.reset");
  assert.ok(compacted.collapsed.ratios.groupProfile.chars > 0, "compacted 换页后 GroupProfileDoc 仍保留");
  assert.equal(compacted.diagnostics.filter((d) => d.severity === "P0").length, 0);
  assert.equal(compacted.diagnostics.filter((d) => d.severity === "P1").length, 0);
});

test("路由差异：群聊单轨 group_brain 不随 engage / conduct 模式变、私聊 ops / 记忆隔离、memory 置于 watched 之后（绝对最末）", async () => {
  const [freeStd, legacyStd, freeUnc, priv, privNoMaster, withMemAndWatch] = await Promise.all([
    inspectInitialSessionPrompt({ kind: "group", engageMode: "free", uncensored: false, styleGuard: true }),
    inspectInitialSessionPrompt({ kind: "group", engageMode: "legacy", uncensored: false, styleGuard: true }),
    inspectInitialSessionPrompt({ kind: "group", engageMode: "free", uncensored: true, styleGuard: true }),
    inspectInitialSessionPrompt({ kind: "private", memoryPublic: defaultMemoryFixture() }),
    inspectInitialSessionPrompt({ kind: "private", master: null }),
    inspectInitialSessionPrompt({
      kind: "group",
      styleGuard: true,
      watched: defaultWatchedFixture(),
      memoryPublic: defaultMemoryFixture(),
      withMemoryRecall: true,
    }),
  ]);

  const sceneOf = (r: typeof freeStd) => r.collapsed.sections.find((s) => s.key === "scene")?.text ?? "";
  const conductOf = (r: typeof freeStd) => r.collapsed.sections.find((s) => s.key === "conduct")?.text ?? "";
  const prompts = loadPrompts(PROMPT_ROOT);
  assert.equal(sceneOf(freeStd), "", "群聊零 scene");
  assert.equal(sceneOf(legacyStd), "", "群聊零 scene（legacy）");
  assert.ok(conductOf(freeStd).includes("标准模式"), "群聊标准模式应注入 group-standard");
  assert.ok(conductOf(freeUnc).includes("开放模式"), "群聊开放模式应注入 group-uncensored");
  assert.equal(freeStd.collapsed.sections.some((s) => s.key === "group_brain"), false, "群聊已移除 group_brain section");
  assert.ok(conductOf(priv).includes(prompts.conduct.privateMaster), "主人私聊应注入 conduct/private.md");
  assert.ok(conductOf(privNoMaster).includes(prompts.conduct.privateFriend), "无主私聊应注入 conduct/private-friend.md");
  assert.equal(priv.collapsed.sections.some((s) => s.key === "anti_cliche"), false, "私聊不应注入 anti_cliche section");

  assert.equal(priv.collapsed.leadingContent.chars, 0, "私聊不应有 GroupProfile");
  assert.equal(priv.rawMessages[0]?.entryKind, "pi.system", "私聊 leadWithSystem 重排后首条应标注为 pi.system");
  assert.equal(priv.rawMessages[1]?.entryKind, "pi.user", "私聊第二条应标注为 pi.user");
  assert.equal(priv.collapsed.sections.some((s) => s.key === "ops"), true, "有主私聊应包含 ops section");
  assert.deepEqual(priv.tools.privateOnlyTools, ["config"], "有主私聊工具面应包含私聊专属工具 config");
  assert.equal(privNoMaster.collapsed.sections.some((s) => s.key === "ops"), false, "无主私聊不应包含 ops section");
  assert.equal(
    priv.collapsed.sections.some((s) => s.key === "memory"),
    false,
    "私聊严禁出现 memory section",
  );
  assert.equal(
    priv.diagnostics.some((d) => d.code === "private_chat_has_memory_section"),
    false,
  );

  const memSections = withMemAndWatch.collapsed.sections.map((s) => s.key);
  assert.ok(memSections.includes("group_profile"), "应包含 group_profile section");
  assert.ok(memSections.includes("memory"), "应包含 memory section");
  assert.ok(memSections.includes("watched"), "应包含 watched section");
  assert.deepEqual(
    memSections,
    ["runtime", "people", "conduct", "anti_cliche", "style_guard", "persona", "group_profile", "watched", "memory"],
    `群聊 section 顺序应为 runtime → people → conduct → anti_cliche → style_guard → persona → group_profile → watched → memory，实际：${memSections.join(" -> ")}`,
  );
  assert.equal(
    memSections[memSections.length - 1],
    "memory",
    `群聊 memory 应位于 system prompt 最末尾，实际：${memSections.join(" -> ")}`,
  );
  assert.deepEqual(
    freeUnc.collapsed.sections.map((s) => s.key),
    ["runtime", "people", "conduct", "anti_cliche", "style_guard", "persona", "group_profile"],
    "无 watched/memory 时群聊拼 runtime → people → conduct → anti_cliche → style_guard → persona → group_profile",
  );
  assert.deepEqual(
    priv.collapsed.sections.map((s) => s.key),
    ["runtime", "people", "conduct", "ops", "persona"],
    "主人私聊 section 顺序应为 runtime -> people -> conduct -> ops -> persona",
  );
  assert.equal(
    withMemAndWatch.diagnostics.some((d) => d.code === "section_after_tail_memory"),
    false,
    "memory 位于最末尾不应触发 section_after_tail_memory",
  );
  assert.ok(
    withMemAndWatch.userMessage.text.includes("[记忆参考]"),
    "开启 withMemoryRecall 且有匹配记忆时 userMessage 应含 [记忆参考]",
  );
});

test("单文件人格档案直接并入群聊与私聊 system prompt persona section，且零 [人设参考] 与零 scene", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-inspect-single-persona-"));
  try {
    cpSync(PROMPT_ROOT, dir, { recursive: true });
    writeFileSync(
      join(dir, "personas", "qwen.md"),
      "---\nopener: 你好\n---\n# 角色档案：千问\n\n## 基本设定\n- 春节免单活动背景备忘。\n",
    );

    const groupReport = await inspectInitialSessionPrompt({
      persona: "qwen",
      promptRoot: dir,
    });
    const groupPersona = groupReport.collapsed.sections.find((s) => s.key === "persona");
    assert.ok(groupPersona, "群聊应包含单文件 persona section");
    assert.match(groupPersona.text, /春节免单活动背景备忘/, "单文件人格正文应注入群聊 persona section");
    assert.equal(groupReport.userMessage.text.includes("[人设参考]"), false, "群聊 userMessage.text 不应再含 [人设参考]");
    assert.ok(groupReport.userMessage.text.includes("以下为群聊新消息："), "群聊 burst 观测应含群聊窗口头 message_group_header");
    assert.equal(groupReport.diagnostics.filter((d) => d.severity === "P0" || d.severity === "P1").length, 0);

    const privReport = await inspectInitialSessionPrompt({
      kind: "private",
      persona: "qwen",
      promptRoot: dir,
    });
    const privPersona = privReport.collapsed.sections.find((s) => s.key === "persona");
    assert.ok(privPersona, "私聊缺少 persona section");
    assert.match(privPersona.text, /春节免单活动背景备忘/, "单文件人格正文应注入私聊 persona section");
    assert.equal(privReport.userMessage.text.includes("[人设参考]"), false, "私聊 userMessage.text 不应再含 [人设参考]");

    const shardInspect = await inspectInitialSessionPrompt({ persona: "qwen", round: "shard" });
    assert.ok(shardInspect.userMessage.text.includes("以下为群聊新消息："), "群聊 shard 观测应含群聊窗口头");
    assert.ok(!shardInspect.userMessage.text.includes("自由旁听：") && !shardInspect.userMessage.text.includes("[潜水]"), "群聊 shard 单轨后零自由旁听自判提示");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("双向静态隔离：私聊保留 9 工具（含 config & dispatch），群聊 7 个 Speaker 工具零 P0；好友私聊剔除 config 保留 dispatch", async () => {
  const priv = await inspectInitialSessionPrompt({ kind: "private", includeRemind: false });
  const names = priv.tools.eager.map((t) => t.name);
  assert.deepEqual([...GROUP_ONLY_TOOL_NAMES].sort(), ["read_link"]);
  for (const name of GROUP_ONLY_TOOL_NAMES) {
    assert.ok(!names.includes(name), `私聊工具面不得含群聊专属工具 ${name}，实际：${names.join(",")}`);
  }
  assert.equal(names.length, 9, `私聊工具面必须恰好 9 个（8 共用 + config），实际：${names.join(",")}`);
  assert.ok(names.includes("config"), "私聊工具面必须保留 config");
  assert.ok(names.includes("react"), "react 贴表情对私聊开放");
  assert.ok(names.includes("dispatch"), `私聊工具面必须含统一派单入口 dispatch，实际：${names.join(",")}`);
  for (const name of ["read", "write", "edit", "grep", "bash"]) {
    assert.ok(!names.includes(name), `沙盒五件套 ${name} 已下沉，不得出现在私聊工具面，实际：${names.join(",")}`);
  }
  assert.ok(!names.includes("dispatch_sandbox"), "dispatch_sandbox 已随统一沙盒基座删除，不得回到私聊工具面");
  const grp = await inspectInitialSessionPrompt({ kind: "group" });
  const groupNames = grp.tools.eager.map((t) => t.name);
  assert.deepEqual([...groupNames].sort(), ["look", "react", "read_link", "say_meme", "say_voice", "say_words", "video"], `群聊工具面必须恰好 7 个 Speaker 社交/感官工具，实际：${groupNames.join(",")}`);
  for (const name of ["dispatch", "say_media", "read_stream", "grep_stream", "submit_situation_brief"]) {
    assert.ok(!groupNames.includes(name), `群聊 Speaker 不得暴露 ${name}，实际：${groupNames.join(",")}`);
  }
  for (const name of ["read", "write", "edit", "grep", "bash"]) {
    assert.ok(!groupNames.includes(name), `沙盒五件套 ${name} 已下沉，不得出现在群聊工具面，实际：${groupNames.join(",")}`);
  }
  assert.ok(!groupNames.includes("dispatch_sandbox") && !groupNames.includes("config"), "群聊工具面不得含 dispatch_sandbox 与私聊专属 config");
  assert.equal(grp.diagnostics.filter((d) => d.severity === "P0").length, 0, `群聊路由 P0 应清零：${JSON.stringify(grp.diagnostics)}`);
  assert.deepEqual([...priv.tools.privateOnlyTools], ["config"]);
  assert.deepEqual([...priv.tools.groupOnlyTools], [], "私聊送模工具面里不得出现群聊专属工具");
  assert.deepEqual(priv.tools.deferred, [], "群聊专属工具是会话级静态剔除，不得被计为 deferred 残留");
  assert.equal(priv.diagnostics.filter((d) => d.severity === "P0").length, 0, `私聊路由 P0 应清零：${JSON.stringify(priv.diagnostics)}`);

  // buildDiagnostics 向后兼容：不传 groupOnlyTools 时既有调用零变化；群聊 / root 带群聊专属工具是预期
  const base = { rawMessages: [], leadingContentChars: 0, sections: [], privateOnlyTools: [] as string[] };
  assert.deepEqual(buildDiagnostics({ kind: "private", ...base }), []);
  assert.deepEqual(buildDiagnostics({ kind: "group", ...base, groupOnlyTools: ["watch", "remind"] }), [], "群聊允许群聊专属工具");
  assert.deepEqual(buildDiagnostics({ kind: "root", ...base, groupOnlyTools: ["watch"] }), [], "worker / root 路由不剔除群聊专属工具");
  // 私聊泄露门禁：与 group_chat_exposes_private_tools 对称的 P0
  const leak = buildDiagnostics({ kind: "private", ...base, groupOnlyTools: ["remind", "watch"] });
  assert.equal(leak.length, 1);
  assert.equal(leak[0]?.code, "private_chat_exposes_group_tools");
  assert.equal(leak[0]?.severity, "P0");
  assert.ok(leak[0]?.message.includes("remind, watch"), leak[0]?.message);
});

test("buildDiagnostics 回归守卫：准确检出全部 P0/P1 诊断（含全静态 eager 与私聊专属工具隔离）", () => {
  const groupDiags = buildDiagnostics({
    kind: "group",
    rawMessages: [
      { index: 0, role: "system", entryKind: "fish.group-profile", contentChars: 50, sectionKeys: [], toolsAddedNames: [], preview: "" },
      { index: 1, role: "user", entryKind: "pi.user", contentChars: 10, sectionKeys: [], toolsAddedNames: [], preview: "" },
      { index: 2, role: "system", entryKind: "pi.system", contentChars: 0, sectionKeys: ["runtime"], toolsAddedNames: [], preview: "" },
    ],
    leadingContentChars: 50,
    sections: [
      { key: "runtime", chars: 100, sharePct: 50, tagged: false, text: "" },
      { key: "ops", chars: 50, sharePct: 25, tagged: true, text: "" },
      { key: "memory", chars: 30, sharePct: 15, tagged: true, text: "" },
      { key: "watched", chars: 20, sharePct: 10, tagged: true, text: "" },
    ],
    privateOnlyTools: ["config"],
  });
  const groupCodes = new Set(groupDiags.map((d) => d.code));
  assert.ok(groupCodes.has("baseline_displaced_by_prior_system"));
  assert.ok(groupCodes.has("system_content_precedes_sections"));
  assert.ok(groupCodes.has("group_chat_has_ops_section"));
  assert.ok(groupCodes.has("group_chat_exposes_private_tools"));
  assert.ok(groupCodes.has("section_after_tail_memory"));
  assert.equal(groupDiags.find((d) => d.code === "group_chat_exposes_private_tools")?.severity, "P0");

  // 全静态 eager 守卫：deferred 残留 / tool_catalog section 都是 P0；worker / root 路由暴露私聊专属工具同样是 P0
  const eagerDiags = buildDiagnostics({
    kind: "root",
    rawMessages: [],
    leadingContentChars: 0,
    sections: [{ key: "tool_catalog", chars: 10, sharePct: 100, tagged: true, text: "" }],
    privateOnlyTools: ["config"],
    deferredToolCount: 2,
  });
  const eagerCodes = new Set(eagerDiags.map((d) => d.code));
  assert.ok(eagerCodes.has("deferred_tools_present"));
  assert.ok(eagerCodes.has("tool_catalog_section_present"));
  assert.ok(eagerCodes.has("group_chat_exposes_private_tools"));
  assert.ok(eagerDiags.filter((d) => eagerCodes.has(d.code)).every((d) => d.severity === "P0"));

  const privDiags = buildDiagnostics({
    kind: "private",
    rawMessages: [],
    leadingContentChars: 0,
    sections: [{ key: "memory", chars: 30, sharePct: 100, tagged: true, text: "" }],
    privateOnlyTools: ["config"],
  });
  assert.ok(privDiags.some((d) => d.code === "private_chat_has_memory_section"));
  assert.equal(privDiags.some((d) => d.code === "group_chat_exposes_private_tools"), false, "私聊允许出现 config");
});

test("readDbInspectFixtures 只读水合 SQLite 临时库且不写库", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "yg-db-inspect-"));
  const dbPath = join(tempDir, "fish.db");
  const chatKey = "qq:group:55555";
  const persona = "默认";

  try {
    const storage = await openNodeSqliteStorage(dbPath);
    const faux = fauxProvider({ id: "db-test-cloud", name: "DB Test Cloud" });
    faux.setResponses([fauxAssistantMessage("")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const fish = await openFish({
      storage,
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
      promptRoot: PROMPT_ROOT,
      mediaRoot: join(tempDir, "media"),
      workspaceRoot: join(tempDir, "ws"),
      emit: () => {},
      react: () => {},
    });
    const conv = await fish.group(chatKey, undefined, persona);

    await fish.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, persona, persona);
      pub.people["100001"] = {
        subject: "100001",
        names: ["张三"],
        facts: [{ id: "f1", subject: "100001", text: "喜欢喝美式", at: 1, source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 1,
      };

      const privKey = privateMemoryKeyOf(persona, chatKey);
      const priv = await tx.doc(MemoryPrivateDoc, privKey, privKey);
      priv.lore = [{ id: "l1", keys: ["暗号", "加班"], text: "群里管加班叫修行", kind: "word", at: 1, hits: 1 }];

      const watch = await tx.doc(WatchDoc, conv.id);
      watch.people = [{ userId: "100001", name: "张三", note: "老熟人", at: 1 }];
    }, ctx);
    await fish.close();

    const beforeMtime = statSync(dbPath).mtimeMs;
    const fixtures = readDbInspectFixtures(dbPath, chatKey);
    const afterMtime = statSync(dbPath).mtimeMs;

    assert.equal(fixtures.found, true);
    assert.equal(fixtures.persona, persona);
    assert.equal(fixtures.conversationId, conv.id);
    assert.equal(Object.keys(fixtures.memoryPublic?.people ?? {}).length, 1);
    assert.equal(fixtures.memoryPrivate?.lore.length, 1);
    assert.equal(fixtures.watched.length, 1);
    assert.equal(fixtures.watched[0]?.userId, "100001");
    assert.equal(afterMtime, beforeMtime, "只读水合不得修改数据库文件");

    const missing = readDbInspectFixtures(join(tempDir, "nope.db"), chatKey);
    assert.equal(missing.found, false);
    assert.ok(missing.warnings.length > 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("CLI scripts/inspect-prompt.ts --json 与 --matrix --json 可正常输出合法 JSON", () => {
  const singleOut = execFileSync(process.execPath, ["scripts/inspect-prompt.ts", "--json"], {
    encoding: "utf8",
  });
  const singleJson = JSON.parse(singleOut) as { route: { kind: string }; collapsed: { totalChars: number } };
  assert.equal(singleJson.route.kind, "group");
  assert.ok(singleJson.collapsed.totalChars > 0);

  const matrixOut = execFileSync(process.execPath, ["scripts/inspect-prompt.ts", "--matrix", "--json"], {
    encoding: "utf8",
  });
  const matrixJson = JSON.parse(matrixOut) as { label: string; totalChars: number }[];
  assert.ok(Array.isArray(matrixJson) && matrixJson.length >= 5);
  assert.ok(matrixJson.every((r) => typeof r.label === "string" && r.totalChars > 0));
});

test("每轮用户输入头部携带本地时间锚点且不进 system prompt 与换页尾巴", async () => {
  const fixedTs = new Date(2026, 11, 14, 17, 7, 0).getTime();
  const formatted = formatLocalRoundTime(fixedTs);
  assert.equal(formatted, "2026-12-14 周一 17:07");

  const once = prependRoundTimeHint("以下为群聊新消息：\n> 消息起始\n[m:1] 张三(1): 吃啥\n> 消息结束", { round_time_hint: "[当前时间 {{time}}]" }, fixedTs);
  assert.ok(once.startsWith("[当前时间 2026-12-14 周一 17:07]\n以下为群聊新消息："));
  assert.equal(prependRoundTimeHint(once, { round_time_hint: "[当前时间 {{time}}]" }, fixedTs), once, "重复调用应幂等");

  const projected = historyInputProjection(once);
  assert.deepEqual(projected.messages, ["[m:1] 张三(1): 吃啥"], "换页尾巴投影必须自动剥离 > 消息起始 之前的时间锚点");

  const report = await inspectInitialSessionPrompt({ kind: "group", now: fixedTs });
  assert.ok(report.userMessage.text.startsWith("[当前时间 2026-12-14 周一 17:07]\n"));
  assert.equal(report.collapsed.systemPrompt.includes("2026-12-14 周一 17:07"), false, "动态时间绝不进 system prompt");
});

test("round=shard：引用夹具带 images，inspectInitialSessionPrompt 不抛错且正常渲染 [引用原文]", async () => {
  // 回归：shard 夹具的 quoted 曾缺 images，renderQuotedOriginal 在 quoted.images.map 上抛 TypeError，
  // `npm run prompt:inspect -- --round shard --full` 直接崩溃（2026-12-16 修复：夹具补 images + 渲染层防御）
  const report = await inspectInitialSessionPrompt({ kind: "group", round: "shard" });
  assert.equal(report.route.round, "shard");
  const userText = report.userMessage.text;
  assert.ok(userText.includes("[引用原文]"), `shard 用户输入应渲染 [引用原文]：${userText.slice(0, 240)}`);
  assert.ok(userText.includes("周五晚上有人一起看新番吗？"), "被引原文照常渲染");
  assert.ok(userText.includes("可以啊，几点开始？"), "回复消息正文照常渲染");
  assert.ok(report.collapsed.sections.length > 0 && report.collapsed.systemPrompt.length > 0, "system prompt 四层照常拼装");
});

test("DB 只读校准：冷启动精确一致（match）、listDbConversations 与零写入验证", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "yg-cal-fresh-"));
  const dbPath = join(tempDir, "fish.db");
  const chatKey = "qq:group:77701";
  const master = "2928390812";

  try {
    const storage = await openNodeSqliteStorage(dbPath);
    const faux = fauxProvider({ provider: "cal-cloud" });
    faux.setResponses([fauxAssistantMessage("")]);
    const models = createModels();
    models.setProvider(faux.provider);

    const fish = await openFish({
      storage,
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
      promptRoot: PROMPT_ROOT,
      mediaRoot: join(tempDir, "media"),
      workspaceRoot: join(tempDir, "ws"),
      master,
      engagementOf: () => "free",
      emit: () => {},
      react: () => {},
      // 与 inspectInitialSessionPrompt 同款「生产恒有」的异步任务面（job_control + dispatch_* 均为 eager），两边必须一致
      asyncJobs: { listForChat: () => [], cancel: () => false },
      asyncJobCoordinator: { enqueue: () => {
        throw new Error("test: 审查不派单");
      } },
    });

    const conv = await fish.group(chatKey, defaultGroupProfileFixture(chatKey, master));
    await (await conv.submit({ type: "input", content: "大家好" }, ctx)).wait(ctx);
    await fish.close();

    const beforeStat = statSync(dbPath);
    const listed = listDbConversations(dbPath);
    assert.equal(listed.found, true);
    const foundConv = listed.conversations.find((c) => c.conversationId === conv.id);
    assert.ok(foundConv, "listDbConversations 应找到该会话");
    assert.equal(foundConv.chatKey, chatKey);
    assert.equal(foundConv.kind, "group");
    assert.ok(foundConv.systemEntryCount >= 1);

    const cal = await calibratePromptFromDb({
      dbPath,
      chatKey,
      master,
      engageMode: "free",
      includeRemind: false,
    });
    const afterStat = statSync(dbPath);

    assert.equal(cal.status, "match");
    assert.equal(cal.diff?.systemPromptExactMatch, true);
    assert.equal(cal.diff?.sectionOrderMatch, true);
    assert.equal(cal.diff?.totalCharsDelta, 0);
    assert.ok(cal.diff?.sections.every((s) => s.status === "match"), "所有 section 应为 match");
    assert.deepEqual(cal.diff?.tools.addedInCode, []);
    assert.deepEqual(cal.diff?.tools.removedInCode, []);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "只读校准不得修改 DB 文件");
    assert.equal(afterStat.size, beforeStat.size, "只读校准不得改变 DB 文件大小");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("DB 只读校准：动态 WatchDoc patch 与 conv.reset 换页后仍精确一致（match）", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "yg-cal-reset-"));
  const dbPath = join(tempDir, "fish.db");
  const chatKey = "qq:group:77702";
  const master = "2928390812";

  try {
    const storage = await openNodeSqliteStorage(dbPath);
    const faux = fauxProvider({ provider: "cal-cloud-reset" });
    faux.setResponses([fauxAssistantMessage(""), fauxAssistantMessage(""), fauxAssistantMessage("")]);
    const models = createModels();
    models.setProvider(faux.provider);

    const fish = await openFish({
      storage,
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
      promptRoot: PROMPT_ROOT,
      mediaRoot: join(tempDir, "media"),
      workspaceRoot: join(tempDir, "ws"),
      master,
      engagementOf: () => "free",
      emit: () => {},
      react: () => {},
      // 与 inspectInitialSessionPrompt 同款「生产恒有」的异步任务面（job_control + dispatch_* 均为 eager），两边必须一致
      asyncJobs: { listForChat: () => [], cancel: () => false },
      asyncJobCoordinator: { enqueue: () => {
        throw new Error("test: 审查不派单");
      } },
    });

    const conv = await fish.group(chatKey, defaultGroupProfileFixture(chatKey, master));
    // 第 1 轮
    await (await conv.submit({ type: "input", content: "第一轮" }, ctx)).wait(ctx);
    // 写入 WatchDoc 跑第 2 轮触发 pi.system 增量 patch
    await fish.harness.commit(async (tx) => {
      const watch = await tx.doc(WatchDoc, conv.id);
      watch.people = defaultWatchedFixture();
    }, ctx);
    await (await conv.submit({ type: "input", content: "第二轮" }, ctx)).wait(ctx);
    // 换页 reset 跑第 3 轮触发新 head marker + 完整基线
    await conv.reset("【交接摘要】前两轮聊了日常。", ctx);
    await (await conv.submit({ type: "input", content: "第三轮" }, ctx)).wait(ctx);
    await fish.close();

    const cal = await calibratePromptFromDb({
      dbPath,
      chatKey,
      master,
      engageMode: "free",
      includeRemind: false,
    });

    assert.equal(cal.db?.headMarkerKind, "pi.reset");
    assert.ok((cal.db?.systemEntryCount ?? 0) >= 1);
    assert.equal(cal.status, "match");
    assert.equal(cal.diff?.systemPromptExactMatch, true);
    assert.equal(cal.diff?.sectionOrderMatch, true);
    assert.ok(cal.diff?.sections.some((s) => s.key === "watched" && s.status === "match"));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("DB 只读校准：检出 prompt 漂移（drift）并定位变更 section 与 firstDiff", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "yg-cal-drift-"));
  const dbPath = join(tempDir, "fish.db");
  const patchedPromptRoot = join(tempDir, "prompt");
  const chatKey = "qq:group:77703";
  const master = "2928390812";

  try {
    const storage = await openNodeSqliteStorage(dbPath);
    const faux = fauxProvider({ provider: "cal-cloud-drift" });
    faux.setResponses([fauxAssistantMessage("")]);
    const models = createModels();
    models.setProvider(faux.provider);

    const fish = await openFish({
      storage,
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
      promptRoot: PROMPT_ROOT,
      mediaRoot: join(tempDir, "media"),
      workspaceRoot: join(tempDir, "ws"),
      master,
      engagementOf: () => "free",
      emit: () => {},
      react: () => {},
    });

    const conv = await fish.group(chatKey, defaultGroupProfileFixture(chatKey, master));
    await (await conv.submit({ type: "input", content: "测试漂移" }, ctx)).wait(ctx);
    await fish.close();

    cpSync(PROMPT_ROOT, patchedPromptRoot, { recursive: true });
    const conductPath = join(patchedPromptRoot, "conduct", "group-standard.md");
    const extraLine = "\n<!-- drift-calibration-probe -->";
    writeFileSync(conductPath, `${readFileSync(conductPath, "utf8").trimEnd()}${extraLine}\n`, "utf8");

    const cal = await calibratePromptFromDb({
      dbPath,
      chatKey,
      master,
      engageMode: "free",
      promptRoot: patchedPromptRoot,
      includeRemind: false,
    });

    assert.equal(cal.status, "drift");
    assert.equal(cal.diff?.systemPromptExactMatch, false);
    const conductDiff = cal.diff?.sections.find((s) => s.key === "conduct");
    assert.ok(conductDiff, "应包含 conduct section diff");
    assert.equal(conductDiff.status, "changed");
    assert.equal(conductDiff.charsDelta, extraLine.length);
    assert.ok(conductDiff.firstDiff, "变更 section 应提供 firstDiff");
    assert.ok(conductDiff.firstDiff.reconstructedLine.includes("drift-calibration-probe"));

    const runtimeDiff = cal.diff?.sections.find((s) => s.key === "runtime");
    const personaDiff = cal.diff?.sections.find((s) => s.key === "persona");
    assert.equal(runtimeDiff?.status, "match", "群聊 runtime section 应比对为 match");
    assert.equal(personaDiff?.status, "match", "群聊 persona section 应比对为 match");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("DB 只读校准：边界容错（不存在 DB / 空库 / 不存在 chatKey / 无 system entry）", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "yg-cal-edge-"));
  const missingDb = join(tempDir, "missing.db");
  const emptyDb = join(tempDir, "empty.db");
  const noSysDb = join(tempDir, "nosys.db");

  try {
    // 1. 不存在的 DB
    const resMissing = await calibratePromptFromDb({ dbPath: missingDb, chatKey: "qq:group:1" });
    assert.equal(resMissing.status, "conversation_not_found");
    assert.ok(resMissing.notes.length > 0);

    // 2. 空 SQLite 文件（无任何表）
    const rawEmpty = new DatabaseSync(emptyDb);
    rawEmpty.close();
    const resEmpty = await calibratePromptFromDb({ dbPath: emptyDb, chatKey: "qq:group:1" });
    assert.equal(resEmpty.status, "conversation_not_found");
    const listEmpty = listDbConversations(emptyDb);
    assert.equal(listEmpty.found, true);
    assert.deepEqual(listEmpty.conversations, []);

    // 3. 有会话但未跑过任何一轮（无 pi.system entry）+ 不存在的 chatKey
    const storage = await openNodeSqliteStorage(noSysDb);
    const faux = fauxProvider({ provider: "cal-cloud-nosys" });
    const models = createModels();
    models.setProvider(faux.provider);
    const fish = await openFish({
      storage,
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
      promptRoot: PROMPT_ROOT,
      mediaRoot: join(tempDir, "media"),
      workspaceRoot: join(tempDir, "ws"),
      emit: () => {},
      react: () => {},
    });
    await fish.group("qq:group:88801");
    await fish.close();

    const resNotFound = await calibratePromptFromDb({ dbPath: noSysDb, chatKey: "qq:group:99999" });
    assert.equal(resNotFound.status, "conversation_not_found");

    const resNoSys = await calibratePromptFromDb({ dbPath: noSysDb, chatKey: "qq:group:88801" });
    assert.equal(resNoSys.status, "no_system_entry");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("barrel 导出清单锁：原路径零破坏重导全部既有符号，子模块内部 helper 不外泄", () => {
  const functions = [
    "buildDiagnostics",
    "calibratePromptFromDb",
    "defaultGroupProfileFixture",
    "defaultMemoryFixture",
    "defaultWatchedFixture",
    "estimateApproxTokens",
    "extractDurablePromptFromDb",
    "inspectInitialSessionPrompt",
    "inspectPromptMatrix",
    "listDbConversations",
    "readDbInspectFixtures",
  ];
  const constants = ["GROUP_ONLY_TOOL_NAMES", "PRIVATE_ONLY_TOOL_NAMES"];
  const surface = promptInspect as Record<string, unknown>;

  // 既不能少（外部调用方零改 import），也不能多（pct / textFromContent / sha256Short / 四个常量等内部符号不得经 barrel 泄出）
  assert.deepEqual(Object.keys(promptInspect).sort(), [...functions, ...constants].sort());
  for (const name of functions) assert.equal(typeof surface[name], "function", `${name} 应为函数导出`);
  for (const name of constants) assert.ok(surface[name] instanceof Set, `${name} 应为 Set 导出`);
});
