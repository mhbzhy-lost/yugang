/**
 * prompt 只能是磁盘上的 markdown：
 *  - 模型看到的每一段文字都能追溯到 prompt/ 下的某个文件
 *  - pi-durable 自带的注入（compaction）已关闭
 */
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { AGENTS_ROOT } from "../src/paths.ts";
import { parseJsoncMessageTable } from "../src/prompt/jsonc.ts";
import {
  PROMPT_FRAME_FILES,
  PROMPT_GUIDE_FILES,
  PROMPT_MESSAGE_FILES,
  auditAgents,
  auditPrompts,
  loadAgentBundle,
  loadDefaultMessages,
  loadPrompts,
  loadPromptText,
  parseDrawModelGuides,
  parseMessageTable,
  personaEngageOf,
  personaExamplesOf,
  renderPromptMessage,
  renderTemplate,
  requireMessage,
} from "../src/prompt/index.ts";
import type { PersonaBook, PromptSet } from "../src/prompt/index.ts";
import { buildContextTemplates, brainContextMessages, speakerProtocolOptions } from "../src/app/context-templates.ts";
import { parseSpeakerOutput, renderSpeakerUserPrompt } from "@yugang/context";
import type { ContextTemplates } from "@yugang/context";
import { loadToolManifests, parseToolManifest, toolFullDescription } from "../src/tools/manifest.ts";
import { mergeToolMessages, SUBAGENT_INTERNAL_TOOL_PACKAGES } from "../src/tools/loader.ts";
import { BASE_SANDBOX_TOOL_NAMES } from "../src/tools/sandbox-shared.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { DRAW_MODEL_KEYS, DRAW_MODELS } from "../src/tools/draw/models.ts";
import { getDrawBackend } from "../src/tools/draw/backends/registry.ts";
import { REJECTION_CODES } from "../src/egress/policy.ts";
import { sceneTextOf } from "../src/fish/scene-text.ts";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = join(ROOT, "prompt");
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
const ctx = BACKGROUND_CONTEXT;

/** 独立子 Agent 的全部文件（agents/<name>/ 下的提示词与工具 Schema）：9 个子目录，审查与加载都只认这份清单。 */
const AGENT_FILES = [
  "draw-model-guides.md",
  "local-draw/system.md",
  "local-draw/retry.md",
  "local-draw/tool.json",
  "local-draw/tags-tool.json",
  "local-draw/look-tool.json",
  "local-draw/direct-system.md",
  "local-draw/direct-tool.json",
  "browser/system.md",
  "browser/tools.json",
  "news/system.md",
  "news/tools.json",
  "draw/system.md",
  "draw/tools.json",
  "research/system.md",
  "research/tools.json",
  "eh/system.md",
  "eh/tools.json",
  "meme-ingest/system.md",
  "meme-ingest/tools.json",
  "coding/system.md",
  "coding/tools.json",
  "group-brain/system.md",
  "group-speaker/system.md",
  "download/system.md",
  "download/tools.json",
  "worker/system.md",
  "worker/tools.json",
];
/** agents/ 下的全部子 Agent 目录（含新增统一全能 Worker `worker`）。 */
const AGENT_DIRS = [
  "browser", "coding", "download", "draw", "eh", "group-brain", "group-speaker", "local-draw", "meme-ingest", "news", "research", "worker",
];

/** `/coding` 直通命令的全部机械回执键（prompt/messages.md 唯一来源，src/ 不得硬编码）。 */
const CODING_MESSAGE_KEYS = [
  "coding_disabled", "coding_usage_hint", "coding_in_flight", "coding_cooldown", "coding_reset_done", "coding_failed", "coding_empty",
] as const;

/** 已从 prompt/ 迁出的 8 个旧文件，prompt/ 不得再出现。 */
const MIGRATED_PROMPT_FILES = [
  "drawer.md",
  "drawer-retry.md",
  "drawer-tool.json",
  "draw-llm.md",
  "draw-llm-retry.md",
  "draw-llm-tool.json",
  "draw-direct-llm.md",
  "draw-direct-tool.json",
];

test("每个 prompt 文件都存在且非空", () => {
  const files = auditPrompts(PROMPTS);
  assert.ok(files.length >= 4);
  for (const file of files) assert.ok(file.bytes > 0, `${file.file} 是空的`);
});

test("工具说明逐字来自 src/tools/<name>/TOOL.md", async () => {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  const fish = await openFish({
    storage: new MemoryStorage(),
    models: (() => {
      const m = createModels();
      m.setProvider(fauxProvider().provider);
      return m;
    })(),
    model: { provider: "faux", modelId: "faux-1" },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    emit: () => {},
    react: () => {},
    master: "1",
  });

  try {
    const root = await fish.harness.root(ctx);
    const agent = await root.agent(ctx);
    const tools = agent.tools;
    for (const name of ["say_words", "say_media", "say_meme", "say_voice", "look", "video", "react"] as const) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `缺少工具 ${name}`);
      const manifest = manifests.get(name);
      assert.ok(manifest, `src/tools/${name}/TOOL.md 不存在`);
      assert.equal(tool.description, toolFullDescription(manifest), `${name} 的说明不是文件里的原文`);
    }
  } finally {
    await fish.close();
  }
});

test("人物档作为常驻 section 出现", async () => {
  const fish = await openFish({
    storage: new MemoryStorage(),
    models: (() => {
      const m = createModels();
      m.setProvider(fauxProvider().provider);
      return m;
    })(),
    model: { provider: "faux", modelId: "faux-1" },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    emit: () => {},
    react: () => {},
  });
  try {
    const root = await fish.harness.root(ctx);
    const sections = (await root.agent(ctx)).sections.map((s) => s.key);
    assert.ok(sections.includes("people"), "人物档没进 system prompt");
    assert.ok(sections.includes("persona"));
    // 表情包库存已改为检索引导（src/tools/meme/TOOL.md），动态库存数不得再进 system：
    // meme_tags section 必须不存在，否则表情库一有增减就打穿 openai-completions 前缀缓存
    assert.ok(!sections.includes("meme_tags"), "meme_tags section 应已移除，动态库存不进 system");
  } finally {
    await fish.close();
  }
});

test("pi-durable 的 compaction 已关掉", async () => {
  const fish = await openFish({
    storage: new MemoryStorage(),
    models: (() => {
      const m = createModels();
      m.setProvider(fauxProvider().provider);
      return m;
    })(),
    model: { provider: "faux", modelId: "faux-1" },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    emit: () => {},
    react: () => {},
  });
  try {
    assert.equal(fish.settings.compaction.enabled, false);
  } finally {
    await fish.close();
  }
});

test("模板缺变量直接报错，不留半渲染的 prompt", () => {
  assert.throws(() => renderTemplate("a {{missing}} b", {}), /缺少变量/);
  assert.throws(() => renderTemplate("{{toString}}", {}), /缺少变量/);
  assert.throws(() => renderTemplate("{{a}}", { a: undefined as never }), /缺少变量/);
  assert.equal(renderTemplate("{{what}}", { what: "x" }), "x");
});

test("messages/*.jsonc 格式错误会报出行号，重复 key 直接报错", () => {
  assert.throws(() => parseMessageTable('{ "ok": "fine",\n这不是 key value', "m.jsonc"), /m\.jsonc:2/);
  assert.throws(() => parseMessageTable('{ "dup": "一", "dup": "二" }', "m.jsonc"), /m\.jsonc:1.*重复/);
});

test("auditPrompts 包含 meme-tags.md 与 meme-retag.md", () => {
  const files = auditPrompts(PROMPTS).map((f) => f.file);
  assert.ok(files.includes("meme-tags.md"), "auditPrompts 缺少 meme-tags.md");
  assert.ok(files.includes("meme-retag.md"), "auditPrompts 缺少 meme-retag.md");
  assert.ok(files.includes("slang-extract.md"), "auditPrompts 缺少 slang-extract.md");
  assert.ok(files.includes("slang-wiki-enrich.md"), "auditPrompts 缺少 slang-wiki-enrich.md");
  // 画图 Agent 的 8 个文件已迁出到 agents/（见下方「独立画图 Agent」测试），auditPrompts 只审 prompt/
});

test("messages/ 领域目录：6 个文件全量加载、key 零丢失零重名零空值，根级残留 / 未知文件 / .md / .json / 跨文件重名一律拒启", () => {
  const centerKeys = Object.keys(loadPrompts(PROMPTS).messages);
  assert.ok(centerKeys.length > 400, "中心文案 key 应全部登记在 messages/ 下");
  assert.equal(new Set(centerKeys).size, centerKeys.length, "合并视图零重复 key");
  assert.ok(Object.values(loadPrompts(PROMPTS).messages).every((text) => typeof text === "string" && text.trim().length > 0), "零空值");
  assert.equal(existsSync(join(PROMPTS, "messages.md")), false, "根级旧 prompt/messages.md 必须删除");
  assert.deepEqual(readdirSync(join(PROMPTS, "messages")).sort(), [...PROMPT_MESSAGE_FILES].sort(), "messages/ 只允许 6 个登记文件");
  const perFile = PROMPT_MESSAGE_FILES.map((file) => parseJsoncMessageTable(readFileSync(join(PROMPTS, "messages", file), "utf8"), file).entries.map((entry) => entry.key));
  assert.equal(perFile.flat().length, centerKeys.length, "6 文件 key 总和 = 合并视图条数");
  assert.equal(new Set(perFile.flat()).size, centerKeys.length, "跨文件零重名");
  assert.ok(perFile.every((keys) => keys.length > 0));
  assert.deepEqual(new Set(centerKeys), new Set(perFile.flat()));
  // 领域归属抽查（顺序：round-input / style-hints / egress-errors / context-memory / subagents / human-commands）
  const expected: Record<string, string[]> = {
    "round-input.jsonc": ["message_group_header", "message_history_header", "forward_collapsed", "image_gif_tag", "round_time_hint", "round_identity_anchor", "round_inline_image_hint", "ctx_browse_action_1", "zero_egress_nudge", "bypass_placeholder", "chat_draw_group_hint"],
    "style-hints.jsonc": ["style_hint_closer", "style_hint_streak_brake", "engage_policy_master_voice", "private_master_voice_hint"],
    "egress-errors.jsonc": ["say_sent", "say_once", "empty", "too_long", "markdown", "secret", "duplicate", "provenance", "media_magic", "voice_with_media", "file_with_media", "quote_msg_invalid", "say_link_not_allowed", "platform_unsupported_voice", "tool_timeout"],
    "context-memory.jsonc": ["compact_time_header", "compact_outbound_voice", "memory_recall_header", "watch_section_header", "slang_hint_header", "slang_unavailable", "meme_suggest_header"],
    "subagents.jsonc": ["reminder_due", "reminder_due_mention", "inflight_jobs_hint", "subagent_result_frame", "subagent_result_failed_frame", "subagent_draw_delivered_frame"],
    "human-commands.jsonc": ["cmd_compacted", "cmd_memory_ok", "coding_failed", "help_scene_group", "watch_added", "working_draw", "draw_stage_sketch", "restart_done", "busy_reply", "news_header", "news_closing", "compact_fallback_log", "cmd_chat_draw_on"],
  };
  for (const [file, keys] of Object.entries(expected)) {
    const got = perFile[PROMPT_MESSAGE_FILES.indexOf(file)]!;
    for (const key of keys) assert.ok(got.includes(key), `${key} 应在 ${file}`);
  }
  assert.equal(loadPrompts(PROMPTS).messages["message_group_header"], "群里有新消息啦。");

  const tmp = mkdtempSync(join(tmpdir(), "yg-msgdir-"));
  try {
    // 根级残留旧 messages.md 拒启
    cpSync(PROMPTS, join(tmp, "legacy"), { recursive: true });
    writeFileSync(join(tmp, "legacy", "messages.md"), "old: 1\n");
    assert.throws(() => loadPrompts(join(tmp, "legacy"), AGENTS_ROOT), /messages\.md/);
    // 未知文件拒启
    cpSync(PROMPTS, join(tmp, "unknown"), { recursive: true });
    writeFileSync(join(tmp, "unknown", "messages", "extra.jsonc"), '{ "extra": "1" }');
    assert.throws(() => loadPrompts(join(tmp, "unknown"), AGENTS_ROOT), /extra\.jsonc/);
    // 旧 .md 残留拒启
    cpSync(PROMPTS, join(tmp, "md"), { recursive: true });
    writeFileSync(join(tmp, "md", "messages", "round-input.md"), "old: 1\n");
    assert.throws(() => loadPrompts(join(tmp, "md"), AGENTS_ROOT), /round-input\.md.*只认 \.jsonc/);
    // .json 拒启
    cpSync(PROMPTS, join(tmp, "json"), { recursive: true });
    writeFileSync(join(tmp, "json", "messages", "round-input.json"), "{}");
    assert.throws(() => loadPrompts(join(tmp, "json"), AGENTS_ROOT), /round-input\.json/);
    // 跨文件重名：报出两个文件名与行号
    cpSync(PROMPTS, join(tmp, "dup"), { recursive: true });
    const stylePath = join(tmp, "dup", "messages", "style-hints.jsonc");
    // 在闭合花括号前塞一条与 egress-errors.jsonc 撞车的 key
    writeFileSync(stylePath, `${readFileSync(stylePath, "utf8").replace(/\n}\s*$/, '\n  "say_sent": "重复",\n}\n')}`);
    assert.throws(
      () => loadPrompts(join(tmp, "dup"), AGENTS_ROOT),
      (error: unknown) => {
        const text = String((error as Error).message);
        return /say_sent/.test(text) && /egress-errors\.jsonc:\d+/.test(text) && /style-hints\.jsonc:\d+/.test(text);
      },
      "跨文件重名必须报出两个文件名与行号",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("guides/ 与 frames/：loadPrompts 完整填充 guides 与 9 个 frames，loadPromptText 按 promptRoot 隔离缓存", () => {
  const prompts = loadPrompts(PROMPTS);
  assert.deepEqual(Object.keys(prompts.guides ?? {}), PROMPT_GUIDE_FILES.map((f) => f.replace(/\.md$/, "")));
  assert.deepEqual(Object.keys(prompts.frames ?? {}), PROMPT_FRAME_FILES.map((f) => f.replace(/\.md$/, "")));
  assert.equal(PROMPT_FRAME_FILES.length, 9);
  assert.match(prompts.guides!["draw-composition"]!, /双人|构图/);
  assert.equal(prompts.frames!["vision-describe"], "描述这张图");
  assert.equal(prompts.frames!["model-probe"], "只回复两个字：在的");
  assert.equal(prompts.frames!["worker-meme-tags-section"], "## 一级情绪词表（prompt/meme-tags.md）\n{{tags}}");
  for (const key of ["draw-role-recall", "draw-history", "news-sandbox-task"]) assert.match(prompts.frames![key]!, /\{\{[a-z_]+\}\}/, `${key} 应含模板变量`);
  // 缓存隔离：自定义 promptRoot 现读、不污染默认根
  const tmp = mkdtempSync(join(tmpdir(), "yg-frames-"));
  try {
    mkdirSync(join(tmp, "frames"), { recursive: true });
    writeFileSync(join(tmp, "frames", "vision-describe.md"), "自定义识图");
    assert.equal(loadPromptText("frames/vision-describe.md", tmp), "自定义识图");
    assert.equal(loadPromptText("frames/vision-describe.md"), "描述这张图");
    assert.equal(loadPromptText("frames/vision-describe.md", join(tmp, ".")), "自定义识图");
    // 空文件 / 缺文件 / 越界路径抛错
    writeFileSync(join(tmp, "frames", "empty.md"), "  \n");
    assert.throws(() => loadPromptText("frames/empty.md", tmp), /空/);
    assert.throws(() => loadPromptText("frames/missing.md", tmp), /缺少/);
    assert.throws(() => loadPromptText("../README.md", tmp), /非法/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadDefaultMessages：默认根命中缓存，自定义 promptRoot 现读且不污染缓存；requireMessage 缺 key（含 {}）fail-fast", () => {
  assert.equal(loadDefaultMessages()["message_group_header"], "群里有新消息啦。");
  assert.deepEqual(Object.keys(loadDefaultMessages()), Object.keys(loadPrompts(PROMPTS).messages), "默认缓存与 promptRoot 解析出的 key 集合一致");
  const tmp = mkdtempSync(join(tmpdir(), "yg-default-"));
  try {
    mkdirSync(join(tmp, "messages"), { recursive: true });
    for (const file of PROMPT_MESSAGE_FILES) cpSync(join(PROMPTS, "messages", file), join(tmp, "messages", file));
    const roundPath = join(tmp, "messages", "round-input.jsonc");
    writeFileSync(roundPath, readFileSync(roundPath, "utf8").replace("群里有新消息啦。", "自定义新消息。"));
    assert.equal(loadDefaultMessages(tmp)["message_group_header"], "自定义新消息。");
    assert.equal(loadDefaultMessages()["message_group_header"], "群里有新消息啦。", "自定义根不得污染默认缓存");
    assert.equal(requireMessage(undefined, "message_group_header", tmp), "自定义新消息。");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(requireMessage({ foo: "bar" }, "foo"), "bar");
  assert.throws(() => requireMessage({}, "message_group_header"), /缺少文案 key：message_group_header/);
  assert.throws(() => requireMessage({ foo: "bar" }, "missing"), /缺少文案 key/);
  assert.throws(() => requireMessage({ foo: " " }, "foo"), /缺少文案 key/);
  assert.equal(requireMessage(undefined, "message_group_header"), "群里有新消息啦。");
  assert.equal(renderPromptMessage(undefined, "too_long", { length: "3", limit: "2" }), "太长了（3 字，上限 2），压成一句群里的话");
  assert.equal(renderPromptMessage({ k: "{{a}}-{{b}}" }, "k", { a: "x", b: "y" }), "x-y");
  assert.throws(() => renderPromptMessage(undefined, "too_long", { length: "3" }), /缺少变量：limit/);
  assert.throws(() => renderPromptMessage({}, "too_long", {}), /缺少文案 key/);
});

test("auditPrompts 列全 messages/*.jsonc、guides/*.md 与 frames/*.md", () => {
  const files = auditPrompts(PROMPTS).map((f) => f.file);
  for (const file of PROMPT_MESSAGE_FILES) assert.ok(files.includes(`messages/${file}`), `auditPrompts 缺少 messages/${file}`);
  for (const file of PROMPT_GUIDE_FILES) assert.ok(files.includes(`guides/${file}`), `auditPrompts 缺少 guides/${file}`);
  for (const file of PROMPT_FRAME_FILES) assert.ok(files.includes(`frames/${file}`), `auditPrompts 缺少 frames/${file}`);
  assert.equal(files.includes("messages.md"), false, "auditPrompts 不得再列根级 messages.md");
});

test("referencedMessageKeys 识别 requireMessage / renderPromptMessage / loadDefaultMessages 新 helper", () => {
  const source = [
    'const a = requireMessage(m, "k1");',
    'const b = renderPromptMessage(m, "k2", {});',
    'const c = loadDefaultMessages()["k3"];',
    'const d = messages["k4"];',
    'const e = t("k5");',
    'const f = t(flag ? "k6" : "k7", { a: 1 });',
    'const g = at("k8"); // 非词边界，不算',
    'const h = say("k9");',
  ].join("\n");
  assert.deepEqual(referencedMessageKeys(source), ["k4", "k1", "k2", "k3", "k9", "k5", "k6", "k7"]);
});

test("prompt/ 下（含子目录）除 messages/*.jsonc 外零 .json / .jsonc：独立画图 Agent 的 Schema 只住 agents/，prompt/ 其余目录回归纯 Markdown", () => {
  const jsonFiles: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), relPath);
      else if (/\.jsonc?$/.test(entry.name)) jsonFiles.push(relPath);
    }
  };
  walk(PROMPTS, "");
  assert.deepEqual(jsonFiles, [...PROMPT_MESSAGE_FILES].map((f) => `messages/${f}`).sort(), `prompt/ 除 messages/*.jsonc 外不得混入 .json / .jsonc：${jsonFiles.join(", ")}`);
});

test("独立子 Agent 文件统一收口在 agents/：auditAgents 列全且非空，auditPrompts 不再包含旧文件", () => {
  assert.equal(AGENTS_ROOT, join(ROOT, "agents"), "AGENTS_ROOT 缺省应为 <仓库根>/agents（与 PROMPT_ROOT 对等）");
  const agents = auditAgents(AGENTS_ROOT);
  assert.deepEqual(agents.map((f) => f.file).sort(), [...AGENT_FILES].sort());
  for (const file of agents) assert.ok(file.bytes > 0, `${file.file} 是空的`);
  // agents/ 下只允许这 9 个子目录（每个异步子代理一个，Spec §2）；多出的目录必须同步登记进 AGENT_FILES
  const dirs = readdirSync(AGENTS_ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  assert.deepEqual(dirs, AGENT_DIRS);
  const prompts = auditPrompts(PROMPTS).map((f) => f.file);
  // 2026-12-21 统一沙盒基座：dispatch_sandbox 子代理、7 个 sandbox_* 包与宿主磁盘包（tree 及旧 read / write / grep）已整目录删除，
  // 五件套 read / write / edit / grep / bash 于 2026-12-22 下沉为子代理内部包（主鱼只经 dispatch_coding 派单触达沙盒）——任何模型可见文案（prompt/、agents/、工具四件套）不得再残留旧工具名
  const LEGACY_SANDBOX_TOOL_RE = /\b(?:dispatch_sandbox|sandbox_(?:read|write|edit|grep|exec|import|export))\b/;
  const modelVisibleFiles = [
    ...prompts.map((file) => join(PROMPTS, file)),
    ...agents.map((agent) => join(AGENTS_ROOT, agent.file)),
    ...readdirSync(TOOL_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => ["TOOL.md", "messages.json"].map((name) => join(TOOL_ROOT, entry.name, name))),
  ];
  for (const file of modelVisibleFiles) {
    if (!existsSync(file)) continue;
    assert.doesNotMatch(readFileSync(file, "utf8"), LEGACY_SANDBOX_TOOL_RE, `${relative(ROOT, file)} 残留已删除的沙盒工具名`);
  }
  for (const file of MIGRATED_PROMPT_FILES) {
    assert.equal(existsSync(join(PROMPTS, file)), false, `prompt/${file} 应已迁出到 agents/`);
    assert.equal(prompts.includes(file), false, `auditPrompts 仍包含已迁出的 ${file}`);
  }
});

test("agents/coding 极简提示词包：loadAgentBundle 装配 search / browser / look 三个非基座工具，system.md 模板变量齐全且不含主鱼 say_* 与旧 sandbox_* 工具名；messages.md 含全部 7 个 coding_* 回执", () => {
  const bundle = loadAgentBundle(AGENTS_ROOT, "coding");
  assert.deepEqual(bundle.tools.map((tool) => tool.name), ["search", "browser", "look"], "五件套由 createBaseSandboxTools 单一真源注入，tools.json 只声明 3 个非基座工具");
  for (const tool of bundle.tools) {
    assert.equal((tool.parameters as { type?: string }).type, "object", `${tool.name} 的 parameters 必须是 JSON Schema 对象`);
    assert.ok(tool.description.length > 0);
  }
  assert.ok(!bundle.tools.some((tool) => BASE_SANDBOX_TOOL_NAMES.includes(tool.name as never)), "tools.json 不得重复抄写五件套");

  const system = readFileSync(join(AGENTS_ROOT, "coding", "system.md"), "utf8");
  const vars = [...new Set([...system.matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi)].map((match) => match[1]))].sort();
  assert.deepEqual(vars, ["currentDate", "modelLabel", "visionNote"], "模板变量恰好三个");
  assert.doesNotMatch(system, /\bsay_[a-z]+\b/, "不得出现主鱼出口工具名");
  assert.doesNotMatch(system, /\b(?:dispatch_[a-z_]+|sandbox_[a-z]+|tool_search|tool_catalog)\b/, "不得出现旧沙盒 / 派单工具名");
  assert.ok(system.trim().split("\n").length <= 40, `极简 system prompt（实际 ${system.trim().split("\n").length} 行）`);
  assert.match(system, /!\[[^\]]*\]\(plot\.png\)/, "沙盒产图用相对路径写进 Markdown");
  assert.match(system, /`search`/);
  assert.match(system, /`browser`/);
  // look 是纯文本模型动态补挂的第 8 工具：说明只在「## 视觉说明」节的 vision:look 块里，视觉模型送模时不会看到
  const visionSection = system.slice(system.indexOf("## 视觉说明"));
  assert.match(visionSection, /<!-- vision:native -->[\s\S]*<!-- \/vision:native -->/);
  assert.match(visionSection, /<!-- vision:look -->[\s\S]*`look`[\s\S]*<!-- \/vision:look -->/);
  assert.doesNotMatch(system.slice(0, system.indexOf("## 视觉说明")), /`look`/, "固定正文不含 look 说明");
  assert.doesNotMatch(renderTemplate(system, { modelLabel: "M", currentDate: "2026-12-21", visionNote: "" }), /\{\{/, "全变量替换后不得残留占位符");

  const prompts = loadPrompts(PROMPTS);
  for (const key of CODING_MESSAGE_KEYS) {
    assert.ok(prompts.messages[key], `messages.md 缺 ${key}`);
  }
  assert.match(prompts.messages["coding_cooldown"]!, /\{\{seconds\}\}/);
  assert.match(prompts.messages["coding_failed"]!, /\{\{reason\}\}/);
  assert.doesNotMatch(prompts.messages["coding_usage_hint"]!, /stop/, "不设 /coding stop，只支持 new / reset");
  assert.match(prompts.messages["coding_usage_hint"]!, /new/);
});

test("底模专属指南 agents/draw-model-guides.md：已加载、key 全部是已登记底模，oneObsessionAnima_v30 要求纯 Danbooru tag 且禁自行加色彩光照", () => {
  const prompts = loadPrompts(PROMPTS);
  const guides = prompts.drawModelGuides;
  const keys = Object.keys(guides);
  assert.ok(keys.includes("oneObsessionAnima_v30"), "缺 oneObsessionAnima_v30 的专属指南");
  // 防拼写错误 / 孤儿指南：二级标题必须精确命中 DRAW_MODELS 的 key
  for (const key of keys) {
    assert.ok(DRAW_MODELS.has(key), `draw-model-guides.md 的「${key}」不是已登记底模 key（DRAW_MODELS）`);
    assert.ok(guides[key]!.trim().length > 0, `「${key}」的指南正文为空`);
  }
  const guide = guides["oneObsessionAnima_v30"]!;
  assert.match(guide, /纯英文逗号分隔的 Danbooru tag/);
  assert.match(guide, /不写英文自然语言句子/);
  assert.match(guide, /先调 `tags` 查表/);
  assert.match(guide, /禁止自行添加色彩、光照、氛围等影响画风的词/);
  for (const word of ["sunlight", "backlighting", "lens flare", "cinematic lighting", "flat colors"]) {
    assert.ok(guide.includes(word), `oneObsessionAnima_v30 指南应点名禁用词 ${word}`);
  }
  assert.match(guide, /除非用户明确要求/);
  assert.ok(keys.includes("DeltaMix 3.8B Q35 V6"), "缺 DeltaMix 3.8B Q35 V6 的专属指南");
  const q35Guide = guides["DeltaMix 3.8B Q35 V6"]!;
  assert.match(q35Guide, /`Description:`/);
  assert.match(q35Guide, /空间方位/);
  assert.match(q35Guide, /严禁使用模糊代词/);
  assert.match(q35Guide, /512 token/);
  assert.ok(keys.includes("DeltaMix 3.8B V8"), "缺 DeltaMix 3.8B V8 的专属指南");
  const v8Guide = guides["DeltaMix 3.8B V8"]!;
  assert.match(v8Guide, /Qwen3 0\.6B/);
  assert.match(v8Guide, /核心要素全部进 `prompt`/);
  assert.match(v8Guide, /防道具克隆/);
  assert.match(v8Guide, /closed umbrella/);
  assert.match(v8Guide, /多人零代词/);
  assert.match(v8Guide, /\*\*严禁\*\* `she` \/ `he` \/ `they` \/ `her` \/ `his` \/ `their` \/ `them`/);
  assert.match(v8Guide, /避乱码招牌/);
  assert.match(v8Guide, /signage/);
  assert.match(v8Guide, /neon signs/);
  assert.doesNotMatch(v8Guide, /\b(model|style)\b|characters\[/, "底模专属指南不得引用 /draw 专属字段 model / style / characters[");
  // 解析器：跳过开头一级标题与说明段；重复底模名与空正文直接报错；只认二级标题，三级子标题留在正文内
  assert.deepEqual(parseDrawModelGuides("# 标题\n\n说明段不是底模。\n\n## A\n\n正文一\n\n### 子标题\n- 条目\n\n## B\n正文二\n"), {
    A: "正文一\n\n### 子标题\n- 条目",
    B: "正文二",
  });
  assert.deepEqual(parseDrawModelGuides("只有说明段，没有任何底模"), {});
  assert.throws(() => parseDrawModelGuides("## A\n\n正文\n\n## A\n\n又一段\n", "g.md"), /g\.md:5 重复的底模指南：A/);
  assert.throws(() => parseDrawModelGuides("## A\n\n正文\n\n## B\n\n   \n", "g.md"), /g\.md:5 底模「B」的指南正文为空/);
});

test("loadPrompts(root) 只传 promptRoot 时独立 Agent 回落 AGENTS_ROOT（不盲拼 root/../agents）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "yg-prompt-only-"));
  const tmpPromptDir = join(tmp, "prompt");
  cpSync(PROMPTS, tmpPromptDir, { recursive: true });
  assert.equal(existsSync(join(tmp, "agents")), false, "临时目录旁不应存在 agents/");
  const prompts = loadPrompts(tmpPromptDir);
  assert.equal(prompts.root, tmpPromptDir);
  assert.match(prompts.drawLlm, /\{\{models\}\}/);
  assert.match(prompts.drawLlmRetry, /\{\{error\}\}/);
  assert.match(prompts.drawDirectLlm, /\{\{models\}\}/);
  assert.ok(prompts.browserAgent.length > 0);
  assert.ok(Array.isArray((prompts.browserToolsSchema as { tools?: unknown[] }).tools));
  for (const [name, schema] of [
    ["drawLlmLookToolSchema", prompts.drawLlmLookToolSchema],
    ["drawLlmToolSchema", prompts.drawLlmToolSchema],
    ["drawLlmTagsToolSchema", prompts.drawLlmTagsToolSchema],
    ["drawDirectToolSchema", prompts.drawDirectToolSchema],
  ] as const) {
    assert.ok(schema && typeof schema === "object" && !Array.isArray(schema), `${name} 应为 JSON 对象`);
    assert.ok(Object.keys(schema.parameters as object).length > 0, `${name} 缺 parameters`);
  }
  const tagsParams = prompts.drawLlmTagsToolSchema.parameters as {
    additionalProperties?: boolean;
    properties?: Record<string, { enum?: string[] }>;
  };
  assert.equal(tagsParams.additionalProperties, false);
  assert.deepEqual(Object.keys(tagsParams.properties ?? {}).sort(), ["category", "keyword", "keywords"]);
  assert.deepEqual(tagsParams.properties?.category?.enum, ["general", "artist", "copyright", "character"]);
  assert.ok(!tagsParams.properties?.category?.enum?.includes("meta"));
});

test("/draw-direct 参数选择器提示词与 Schema：只选参、机械不含 prompt / characters", () => {
  const prompts = loadPrompts(PROMPTS);
  assert.match(prompts.drawDirectLlm, /参数选择器/);
  assert.match(prompts.drawDirectLlm, /\{\{models\}\}/);
  assert.match(prompts.drawDirectLlm, /\{\{characters\}\}/);
  assert.match(prompts.drawDirectLlm, /\{\{styles\}\}/);
  assert.match(prompts.drawDirectLlm, /绝不编写 prompt/);

  const schema = prompts.drawDirectToolSchema as {
    description?: string;
    parameters?: { properties?: Record<string, unknown>; required?: string[] };
  };
  assert.ok(schema && typeof schema.description === "string" && schema.description.length > 0);
  const props = schema.parameters?.properties ?? {};
  // 角色部件为 clothes / shoes 两个干净标量（outfit / variant 已下线）
  assert.deepEqual(Object.keys(props).sort(), ["character", "clothes", "fast", "hd", "model", "ratio", "shoes", "style"]);
  for (const [key, type] of [["clothes", "boolean"], ["shoes", "boolean"]] as const) {
    assert.equal(props[key]?.type, type, `/draw-direct Schema 的 ${key} 必须是 ${type}`);
    assert.equal(Object.hasOwn(props[key]!, "anyOf"), false);
  }
  for (const forbidden of ["prompt", "characters", "ref", "layout", "framing", "spacing", "placement"]) {
    assert.equal(Object.hasOwn(props, forbidden), false, `/draw-direct Schema 不得包含 ${forbidden}`);
  }
  assert.equal((schema.parameters?.required ?? []).includes("prompt"), false);
  const expectedAnimaModels = [...DRAW_MODELS.values()]
    .filter((spec) => getDrawBackend(spec.backendId)?.loraFamily === "anima")
    .map((spec) => spec.key);
  assert.deepEqual((props.model as { enum?: string[] }).enum, expectedAnimaModels);
  assert.deepEqual((props.ratio as { enum?: string[] }).enum, ["1:1", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "9:19.5"]);
  // 渲染一遍确认模板变量齐全（缺变量会抛错）
  const rendered = renderTemplate(prompts.drawDirectLlm, { models: "- m", characters: "- c", styles: "- s" });
  assert.doesNotMatch(rendered, /\{\{/);
  // 用法文案已定义（死文案由上面的死文案测试统一守卫）
  assert.match(prompts.messages["cmd_draw_direct_usage"], /pos:/);
});

test("云端画师 agents/draw 经 loadAgentBundle 装配：Wan+V8 双轨 11 键直传（含可选 description、角色卡 characters 与无卡角色 LoRA 兜底 character / clothes / shoes）+ 前置 tags / look / search；旧二级规划器、Context-Fork 入库模板与 PromptSet.drawer 已退役", () => {
  const prompts = loadPrompts(PROMPTS);
  // 旧二级规划器退役：PromptSet 不再有 drawer 具名字段，旧规划器提示词目录已删除；meme-ingest 不再有 Context-Fork 模板
  for (const key of ["drawer", "drawerRetry", "drawerToolSchema"]) assert.equal(Object.hasOwn(prompts, key), false, `PromptSet.${key} 应已随旧规划器退役移除`);
  assert.equal(existsSync(join(AGENTS_ROOT, "drawer")), false, "旧规划器提示词目录应已删除");
  assert.equal(existsSync(join(AGENTS_ROOT, "meme-ingest", "fork.md")), false, "meme-ingest 已改 Clean 多轮 bundle");
  const bundle = loadAgentBundle(AGENTS_ROOT, "draw");
  assert.doesNotMatch(bundle.systemPrompt, /\{\{(?:models|characters|styles)\}\}/);
  assert.match(bundle.systemPrompt, /\{\{characterCards\}\}/);
  assert.match(bundle.systemPrompt, /layout_prompt/);
  assert.match(bundle.systemPrompt, /Wan 2\.7/);
  assert.match(bundle.systemPrompt, /DeltaMix 3\.8B V8/);
  assert.match(bundle.systemPrompt, /无卡角色 LoRA 兜底/);
  assert.deepEqual(bundle.tools.map((tool) => tool.name), ["tags", "look", "search", "draw", "qwen_draw", "draw_remote", "wan_gif"]);
  assert.doesNotMatch(bundle.systemPrompt, /\b(?:bash|grep)\b/, "画师不再挂载沙盒五件套");

  const schema = bundle.tools.find((tool) => tool.name === "draw") as {
    description?: string;
    parameters?: {
      properties?: Record<string, { enum?: string[]; type?: string; description?: string; minItems?: number; maxItems?: number; items?: { type?: string } }>;
      required?: string[];
      additionalProperties?: boolean;
    };
  };
  assert.ok(schema && typeof schema === "object" && typeof schema.description === "string" && schema.description.length > 0);
  assert.ok(schema.parameters && schema.parameters.properties);
  // 11 键 + reset：拍平后画师自己写双轨参数；prompt 必填，默认双轨底模下 layout_prompt 由内核校验必填；description 为可选自然语言区
  assert.deepEqual(Object.keys(schema.parameters.properties).sort(), ["character", "characters", "clothes", "description", "fast", "hd", "layout_prompt", "prompt", "ratio", "ref", "reset", "shoes"]);
  assert.deepEqual(schema.parameters.required, ["prompt"]);
  assert.equal(schema.parameters.additionalProperties, false);
  assert.equal(Object.hasOwn(schema.parameters.properties, "model"), false);
  assert.equal(Object.hasOwn(schema.parameters.properties, "style"), false);
  assert.equal(schema.parameters.properties.character?.type, "string");
  assert.equal(schema.parameters.properties.clothes?.type, "boolean");
  assert.equal(schema.parameters.properties.shoes?.type, "boolean");
  assert.equal(schema.parameters.properties.characters?.type, "array");
  assert.equal(schema.parameters.properties.characters?.items?.type, "string");
  assert.equal(schema.parameters.properties.characters?.minItems, 1);
  assert.equal(schema.parameters.properties.characters?.maxItems, 3);
  assert.equal(schema.parameters.properties.layout_prompt?.type, "string");
  assert.equal(schema.parameters.properties.prompt?.type, "string");
  assert.equal(schema.parameters.properties.description?.type, "string");
  assert.match(String(schema.parameters.properties.description?.description), /纯 Danbooru tag 底模（如 oneObsessionAnima_v30）不要传/);
  // 云端画师提示词：双轨写法拆出 description 槽（prompt 只写核心 tag，不手写 Description: 前缀），正例改为双字段
  assert.match(bundle.systemPrompt, /\*\*`description`（可选，英文自然语言画面描述）\*\*/);
  assert.match(bundle.systemPrompt, /`prompt` 里不要手写 `Description:` 前缀或用句号接句子/);
  assert.match(bundle.systemPrompt, /纯 tag 底模传了 `description`/);
  assert.match(bundle.systemPrompt, /"description":"Soft warm afternoon light filters through the pink blossoms/);
  assert.deepEqual(schema.parameters.properties.ratio?.enum, ["1:1", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "9:19.5"]);
  assert.equal(schema.parameters.properties.hd?.type, "boolean");
  assert.equal(schema.parameters.properties.fast?.type, "boolean");
  assert.equal(schema.parameters.properties.reset?.type, "boolean");
  assert.equal(DRAW_MODELS.size, DRAW_MODEL_KEYS.length);
  // 本地 /draw 零云端出境 look：look-tool.json 必加载（ref 必填、可选 question）
  const look = prompts.drawLlmLookToolSchema as { description?: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } };
  assert.equal(typeof look.description, "string");
  assert.deepEqual(look.parameters?.required, ["ref"]);
  assert.deepEqual(Object.keys(look.parameters?.properties ?? {}), ["ref", "question"]);
});

test("本地画图轻量模型提示词与工具 Schema 符合 Anima 专属约束", () => {
  const prompts = loadPrompts(PROMPTS);
  assert.match(prompts.drawLlm, /\{\{models\}\}/);
  assert.match(prompts.drawLlm, /\{\{characters\}\}/);
  assert.match(prompts.drawLlm, /\{\{styles\}\}/);
  assert.match(prompts.drawLlmRetry, /\{\{error\}\}/);

  const schema = prompts.drawLlmToolSchema as {
    description?: string;
    parameters?: {
      properties?: Record<string, { enum?: string[]; minItems?: number; maxItems?: number }>;
    };
  };
  assert.ok(schema && typeof schema === "object" && typeof schema.description === "string" && schema.description.length > 0);
  assert.ok(schema.parameters && schema.parameters.properties);
  assert.equal(Object.hasOwn(schema.parameters.properties, "ref"), false, "Anima 本地画图 Schema 不得包含 ref");
  assert.equal(Object.hasOwn(schema.parameters.properties, "outfit"), false);
  assert.equal(Object.hasOwn(schema.parameters.properties, "variant"), false);
  for (const [key, type] of [["clothes", "boolean"], ["shoes", "boolean"]] as const) {
    assert.equal(schema.parameters.properties[key]?.type, type, `Anima 本地画图 Schema 的 ${key} 必须是 ${type}`);
  }
  assert.equal(schema.parameters.properties.characters?.minItems, 2);
  assert.equal(schema.parameters.properties.characters?.maxItems, 2);
  // 底模写法差异不再写死在通用提示词里：统一引导「默认核心 tag + 自然语言；底模附专属指南时优先遵循」
  assert.match(prompts.drawLlm, /核心 tag \+ 英文自然语言画面描述/);
  assert.match(prompts.drawLlm, /底模专属指南优先/);
  assert.doesNotMatch(prompts.drawLlm, /2B 底模/, "2B 纯 tag 规则已迁到 agents/draw-model-guides.md 的底模专属指南");
  assert.match(String(schema.parameters.properties.prompt?.description), /专属指南/);

  // 双槽：prompt 紧跟可选 description（英文自然语言画面描述区），Schema 与提示词同步拆成两个字段
  const props = schema.parameters?.properties ?? {};
  assert.deepEqual(Object.keys(props).slice(0, 2), ["prompt", "description"], "description 必须紧跟 prompt");
  assert.equal(props.description?.type, "string");
  assert.equal((schema.parameters as { required?: string[] }).required?.includes("description"), false, "description 可选，不进 required");
  assert.match(String(props.prompt?.description), /纯英文 Danbooru 核心视觉 tag/);
  assert.match(String(props.prompt?.description), /自然语言画面描述请填到 description 字段/);
  assert.match(String(props.description?.description), /由宿主按底模自动拼接/);
  assert.match(String(props.description?.description), /oneObsessionAnima_v30/);
  assert.match(String(props.model?.description ?? ""), /不填走系统提示标注的当前默认底模/);
  assert.doesNotMatch(String(props.model?.description ?? ""), /不填走默认 DeltaMix 3\.8B V8/);
  assert.match(prompts.drawLlm, /`prompt` = `\[分级\(可选\)\], \[人数\], \[角色名\], \[作品名\], \[@画师名\], \[核心视觉 tag\]`；`description` = `\[英文自然语言画面描述\]`/);
  assert.match(prompts.drawLlm, /两个字段由宿主按底模机械拼接/);
  assert.match(prompts.drawLlm, /不要在 `prompt` 里手写 `Description:` 前缀/);
  assert.doesNotMatch(prompts.drawLlm, /\[核心视觉 tag\]\. \[英文自然语言画面描述\]/, "单字段句号写法不再是默认示范");
  // 正例：5 条单管线正例全部改为双字段 JSON（prompt 纯 tag + description 自然语言），多人正例显式称呼不用模糊代词
  const examples = [...prompts.drawLlm.matchAll(/调用 `draw`：`(\{[^\n]+\})`/g)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
  assert.equal(examples.length, 6, "正例参考应有 6 条");
  for (const example of examples.slice(0, 5)) {
    assert.equal(typeof example.prompt, "string");
    assert.equal(typeof example.description, "string", "单管线正例必须带 description");
    assert.doesNotMatch(String(example.prompt), /[.!?]\s+[A-Z]/, `正例 prompt 只写 tag，不得用句号接句子：${example.prompt}`);
    assert.doesNotMatch(String(example.description), /^description\s*:/i);
  }
  assert.equal(examples[5]!.characters !== undefined, true, "双人 characters 正例保留");
  assert.equal(examples[5]!.description, undefined, "双人 characters 正例不传顶层 description");
  assert.doesNotMatch(String(examples[4]!.description), /\b(she|he|they|her|his)\b/i, "单管线多人正例不得用模糊代词");

  const expectedAnimaModels = [...DRAW_MODELS.values()]
    .filter((spec) => getDrawBackend(spec.backendId)?.loraFamily === "anima")
    .map((spec) => spec.key);
  assert.deepEqual(schema.parameters.properties.model?.enum, expectedAnimaModels);
});

test("messages.md 里没有死文案，tools/ 里没有死文件", async () => {
  const prompts = loadPrompts(PROMPTS);
  const fish = await openFish({
    storage: new MemoryStorage(),
    models: (() => {
      const m = createModels();
      m.setProvider(fauxProvider().provider);
      return m;
    })(),
    model: { provider: "faux", modelId: "faux-1" },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    emit: () => {},
    react: () => {},
    master: "1",
    // remind 工具的底座任务（宿主没传就不注册；这里给个最小 host 让它进工具面）
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    // 异步任务控制面（宿主没传 job_control 就不注册；这里给个空实现让它进工具面）
    asyncJobs: { listForChat: () => [], cancel: () => false },
    // 消息截图服务（宿主没配 RENDERER_URL 就不注册 screenshot_messages；审查要看到完整工具面，只验注册不渲染）
    renderQqScreenshot: async () => ({ absPath: "/tmp/x.png", mediaRef: "screenshots/1700000000000-deadbeef.png", messageCount: 1, truncated: false }),
    // 异步任务协调器（宿主没传 4 个 dispatch_* 就不注册；审查要看到完整工具面，只验注册不派单）
    asyncJobCoordinator: { enqueue: () => {
      throw new Error("test: 文案审查不派单");
    } },
  });

  try {
    // 文案 key：= 出口策略会返回的错误码 ∪ 工具代码里显式引用的 key。
    // 作用于合并后的视图（中心 prompt/messages.md + 各工具 TOOL.md 的 tool-messages 块，
    // loader 已把它们就地并入 fish.prompts.messages）
    const referenced = new Set<string>([...REJECTION_CODES, "say_sent"]);
    for (const source of sourceLiterals(join(ROOT, "src"))) {
      for (const key of referencedMessageKeys(source)) referenced.add(key);
    }
    const defined = new Set(Object.keys(fish.prompts.messages));
    assert.deepEqual([...defined].filter((k) => !referenced.has(k)), [], "合并视图里有没人用的文案（中心或工具块）");
    // 两处定义的 key 不许重复：合并视图条数 = 中心条数 + 各 active 工具块条数
    //（子代理内部包（SUBAGENT_INTERNAL_TOOL_PACKAGES，2026-12-15 工具全面异步化）的 tool-messages 不并入主鱼中心视图，
    // 完整性校验照旧但不计入 active 断言；8 个历史停用包已整目录删除，不再有 disabled 过滤）
    const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
    const internalManifests = new Map([...manifests].filter(([name]) => SUBAGENT_INTERNAL_TOOL_PACKAGES.has(name)));
    const activeManifests = new Map([...manifests].filter(([name]) => !SUBAGENT_INTERNAL_TOOL_PACKAGES.has(name)));
    const toolKeys = [...activeManifests.values()].flatMap((m) => Object.keys(m.messages));
    assert.equal(new Set(toolKeys).size, toolKeys.length, "不同工具的 tool-messages 里有重复 key");
    assert.equal(
      defined.size,
      Object.keys(prompts.messages).length + toolKeys.length,
      "合并视图条数与中心+active 工具块之和对不上",
    );
    // 28 个子代理内部包（含 2026-12-22 自主鱼工具面下沉的五件套）的专属回执只喂给 dispatch_* 派单内核（loader 的子代理视图），绝不进主鱼中心视图
    const internalKeys = [...internalManifests.values()].flatMap((m) => Object.keys(m.messages));
    assert.ok(internalKeys.length > 100, "内部包文案应原样保留在各自 messages.json（零破坏）");
    assert.deepEqual(internalKeys.filter((key) => defined.has(key)), [], "子代理内部包的 tool-messages 不得并入主鱼中心视图");
    // Task 5：内部包 messages.json 同样零死 key——每个 key 都要在 src/ 里被引用（S2）
    assert.deepEqual(
      [...new Set(internalKeys)].filter((key) => !referenced.has(key)),
      [],
      "子代理内部包 messages.json 里有没人引用的文案 key",
    );
    assert.equal(new Set(internalKeys).size, internalKeys.length, "不同内部包的 messages.json 里有重复 key");
    // 内部包仍受完整性校验：每个都有 TOOL.md + schema.json + tool.ts（loader 每次启动都会核）
    for (const name of SUBAGENT_INTERNAL_TOOL_PACKAGES) {
      assert.ok(manifests.has(name), `src/tools/${name}/TOOL.md 缺失（内部包不得删目录规避校验）`);
      for (const file of ["schema.json", "tool.ts"]) assert.ok(existsSync(join(TOOL_ROOT, name, file)), `src/tools/${name}/${file} 缺失`);
    }

    // 工具包：每个 active TOOL.md 都要对应一个真实注册的工具（子代理内部包不进工具面）
    assert.deepEqual(
      [...activeManifests.keys()].filter((name) => !fish.toolNames.includes(name)),
      [],
      "src/tools/ 里有不对应任何工具的 TOOL.md",
    );
  } finally {
    await fish.close();
  }
});

/** 最小合法工具包三件套（frontmatter + 空 schema + 指南），供解析测试拼装。 */
function toolSource(name: string, messages: string | null = null, guide = "使用指南正文"): {
  source: { md: string; schema: string; messages: string | null };
  mdPath: string;
  schemaPath: string;
  messagesPath: string;
} {
  return {
    source: {
      md: `---\nname: ${name}\ndescription: 摘要\n---\n\n${guide}`,
      schema: `{"parameters":{"type":"object","properties":{}}}`,
      messages,
    },
    mdPath: `${name}/TOOL.md`,
    schemaPath: `${name}/schema.json`,
    messagesPath: `${name}/messages.json`,
  };
}

function parseSource(files: ReturnType<typeof toolSource>) {
  return parseToolManifest(files.source, files.mdPath, files.schemaPath, files.messagesPath);
}

test("messages.json 解析：文件可选，文案逐 key 进 manifest.messages", () => {
  // 有文件：文案逐 key 进 manifest.messages，指南不含结构块内容
  const withFile = parseSource({
    source: {
      md: "---\nname: demo\ndescription: 摘要\n---\n\n使用指南正文",
      schema: `{"parameters":{"type":"object","properties":{}}}`,
      messages: `{"demo_key":"一句文案，含 {{var}}","another":"另一句"}`,
    },
    mdPath: "demo/TOOL.md",
    schemaPath: "demo/schema.json",
    messagesPath: "demo/messages.json",
  });
  assert.equal(withFile.messages["demo_key"], "一句文案，含 {{var}}");
  assert.equal(withFile.messages["another"], "另一句");
  assert.equal(withFile.guide, "使用指南正文");
  assert.deepEqual(withFile.description, "摘要");

  // 无文件：messages 为空表
  const withoutFile = parseSource(toolSource("demo"));
  assert.deepEqual(withoutFile.messages, {});
  assert.equal(withoutFile.guide, "使用指南正文");
});

test("messages.json：非法 key 名、空文案、空对象、TOOL.md 里的旧块围栏都直接报错", () => {
  // 非法 key 名（大写/数字开头）
  assert.throws(
    () => parseSource({ source: { md: toolSource("demo").source.md, schema: toolSource("demo").source.schema, messages: `{"Bad-Key":"一句"}` }, mdPath: "demo/TOOL.md", schemaPath: "demo/schema.json", messagesPath: "demo/messages.json" }),
    /tool-messages key 名非法/,
  );
  assert.throws(
    () => parseSource({ source: { md: toolSource("demo").source.md, schema: toolSource("demo").source.schema, messages: `{"9key":"一句"}` }, mdPath: "demo/TOOL.md", schemaPath: "demo/schema.json", messagesPath: "demo/messages.json" }),
    /tool-messages key 名非法/,
  );
  // 空文案
  assert.throws(
    () => parseSource({ source: { md: toolSource("demo").source.md, schema: toolSource("demo").source.schema, messages: `{"demo_key":""}` }, mdPath: "demo/TOOL.md", schemaPath: "demo/schema.json", messagesPath: "demo/messages.json" }),
    /tool-messages 文案必须是非空字符串/,
  );
  // 空对象（至少要有一条）
  assert.throws(
    () => parseSource({ source: { md: toolSource("demo").source.md, schema: toolSource("demo").source.schema, messages: `{}` }, mdPath: "demo/TOOL.md", schemaPath: "demo/schema.json", messagesPath: "demo/messages.json" }),
    /至少要有一条文案/,
  );
  // TOOL.md 正文里又出现旧块围栏：报错，不猜哪个算数
  assert.throws(
    () => parseSource(toolSource("demo", null, "使用指南\n---tool-messages\n")),
    /多余的 tool-messages 块围栏/,
  );
  assert.throws(
    () => parseSource(toolSource("demo", null, "使用指南\n---tool-schema\n")),
    /多余的 schema 块围栏/,
  );
});

test("工具文案合并：key 撞车（工具↔工具、工具↔中心）直接报错并指出两个来源", () => {
  // 临时工具根：两个包定义同一个 key
  const tmpRoot = mkdtempSync(join(tmpdir(), "yg-tools-"));
  mkdirSync(join(tmpRoot, "alpha"), { recursive: true });
  mkdirSync(join(tmpRoot, "beta"), { recursive: true });
  writeFileSync(join(tmpRoot, "alpha", "TOOL.md"), "---\nname: alpha\ndescription: 摘要\n---\n\n指南A");
  writeFileSync(join(tmpRoot, "alpha", "schema.json"), `{"parameters":{"type":"object","properties":{}}}`);
  writeFileSync(join(tmpRoot, "alpha", "messages.json"), `{"dup_key":"甲的文案"}`);
  writeFileSync(join(tmpRoot, "beta", "TOOL.md"), "---\nname: beta\ndescription: 摘要\n---\n\n指南B");
  writeFileSync(join(tmpRoot, "beta", "schema.json"), `{"parameters":{"type":"object","properties":{}}}`);
  writeFileSync(join(tmpRoot, "beta", "messages.json"), `{"dup_key":"乙的文案"}`);
  const manifests = loadToolManifests(tmpRoot, { memeTags: [] });
  assert.throws(() => mergeToolMessages(manifests, {}), /dup_key.*alpha.*beta/);

  // 工具 ↔ 中心文件
  const single = new Map([["alpha", manifests.get("alpha")!]]);
  assert.throws(
    () => mergeToolMessages(single, { dup_key: "中心文案" }),
    /dup_key.*messages\.md.*alpha/,
  );

  // 不撞车时合并进同一个 map（合并视图语义）
  const okRoot = mkdtempSync(join(tmpdir(), "yg-tools-"));
  mkdirSync(join(okRoot, "alpha"), { recursive: true });
  writeFileSync(join(okRoot, "alpha", "TOOL.md"), "---\nname: alpha\ndescription: 摘要\n---\n\n指南A");
  writeFileSync(join(okRoot, "alpha", "schema.json"), `{"parameters":{"type":"object","properties":{}}}`);
  writeFileSync(join(okRoot, "alpha", "messages.json"), `{"alpha_key":"甲的文案"}`);
  const target: Record<string, string> = { center_key: "中心文案" };
  mergeToolMessages(loadToolManifests(okRoot, { memeTags: [] }), target);
  assert.deepEqual(target, { center_key: "中心文案", alpha_key: "甲的文案" });
});

test("schema.json：parameters 顶层拒绝 oneOf/allOf/anyOf，允许属性内嵌套 anyOf", () => {
  for (const keyword of ["oneOf", "allOf", "anyOf"]) {
    assert.throws(
      () =>
        parseSource({
          source: {
            md: toolSource("demo").source.md,
            schema: JSON.stringify({
              parameters: {
                type: "object",
                properties: { a: { type: "string" } },
                [keyword]: [{ required: ["a"] }],
              },
            }),
            messages: null,
          },
          mdPath: "demo/TOOL.md",
          schemaPath: "demo/schema.json",
          messagesPath: "demo/messages.json",
        }),
      new RegExp(`parameters 顶层不允许使用 ${keyword}`),
    );
  }

  // 属性内部嵌套 anyOf 仍允许（如 meme.mood）
  const nested = parseSource({
    source: {
      md: toolSource("demo").source.md,
      schema: JSON.stringify({
        parameters: {
          type: "object",
          properties: {
            mood: {
              anyOf: [{ type: "string" }, { enum: ["按标签"] }],
            },
          },
        },
      }),
      messages: null,
    },
    mdPath: "demo/TOOL.md",
    schemaPath: "demo/schema.json",
    messagesPath: "demo/messages.json",
  });
  assert.equal(nested.name, "demo");
});

test("三层拼接：runtime 与场合无关，群聊 / 私聊场合规则各自成文件并保留自由活动群稳定锚", () => {
  const prompts = loadPrompts(PROMPTS);
  // runtime：协议层，人格与场合都无关——场合专属段落必须已经搬走
  assert.match(prompts.runtime, /不用 markdown/);
  assert.match(prompts.runtime, /做完直接说结果，不汇报过程/);
  assert.match(prompts.runtime, /干完活必报/);
  for (const sceneOnly of [/私聊场合/, /私聊规范/, /群聊场合/, /群聊道德边界/, /^自由活动群：/m, /^指向性判断/m, /^@ 与身份/m, /^攻防：/m, /^归因/m]) {
    assert.doesNotMatch(prompts.runtime, sceneOnly, `runtime.md 仍含场合专属段落：${sceneOnly}`);
  }
  // 群聊场合：通用规则，自由活动段是稳定锚，按搭话模式裁剪
  const group = prompts.scenes.group;
  assert.match(group, /^群聊场合：/);
  assert.match(group, /平时一两句/);
  assert.match(group, /主人的话.*同一套标准/);
  assert.doesNotMatch(group, /^攻防：/m, "攻防是人格自己的分寸，应住在各人格的群聊补丁里");
  assert.match(prompts.personaScenes.group ?? "", /收场即翻篇/, "默认人格的攻防应在 personas/默认/group.md");
  assert.doesNotMatch(group, /群聊道德边界/);
  assert.match(prompts.conduct.groupStandard, /群聊道德边界/);
  const freeGroup = sceneTextOf(group, undefined, "free");
  const legacyGroup = sceneTextOf(group, undefined, "legacy");
  assert.match(freeGroup, /^自由活动群：/m);
  assert.match(freeGroup, /主动交流机会/);
  assert.doesNotMatch(legacyGroup, /^自由活动群：/m);
  assert.doesNotMatch(legacyGroup, /主动交流机会/);
  // 私聊场合：独立于 runtime，可叠加在任意人格书上
  const privateScene = prompts.scenes.private;
  assert.match(privateScene, /^私聊场合：/);
  // 私聊链路里没有群聊规则可「覆盖」：平时面向众人的话头直接对着主人本人
  assert.match(privateScene, /平时面向众人的话头，在这里只对着主人本人/);
  assert.match(privateScene, /括号（如（……））内描写动作/);
  assert.match(privateScene, /say_voice 发语音，则只写说出口的台词/);
  assert.doesNotMatch(privateScene, /自由活动群/);
  // 通用场景与群聊道德标准（scenes/group / scenes/private / conduct/group-standard / conduct/group-uncensored）人格无关，不得转指「人格书」或硬编码具体人格名
  const conductStandard = prompts.conduct.groupStandard;
  const conductUncensored = prompts.conduct.groupUncensored;
  assert.ok(conductStandard.trim().length > 0, "conduct/group-standard.md 不得为空");
  assert.ok(conductUncensored.trim().length > 0, "conduct/group-uncensored.md 不得为空");
  for (const [label, text] of [
    ["scenes/group", group],
    ["scenes/private", privateScene],
    ["conduct/group-standard", conductStandard],
    ["conduct/group-uncensored", conductUncensored],
  ] as const) {
    assert.doesNotMatch(text, /人格书/, `${label} 不得转指「人格书」`);
    assert.doesNotMatch(text, /凯尔希|爱莉希雅|鲸鱼娘/, `${label} 不得硬编码具体人格名`);
  }
  // 默认人格只留纯设定：攻防已上移为群聊通用规则
  assert.doesNotMatch(prompts.persona, /^## 攻防/m);
  assert.doesNotMatch(prompts.persona, /^- 群聊里一次开口/m);
  // 任何一层都不得靠「后文覆盖前文」自圆其说：每条链路拼出来的文本要自己读得通
  for (const [label, text] of [
    ["runtime", prompts.runtime],
    ["persona", prompts.persona],
    ["scenes/group", prompts.scenes.group],
    ["scenes/private", prompts.scenes.private],
    ["conduct/group-standard", prompts.conduct.groupStandard],
    ["conduct/group-uncensored", prompts.conduct.groupUncensored],
    ...Object.entries(prompts.personaScenes).map(([k, v]): [string, string] => [`personas/默认/${k}.md`, v!]),
    ...(prompts.personaLore ? [["personas/默认/lore.md", prompts.personaLore] as [string, string]] : []),
    ...Object.entries(prompts.personas).flatMap(([name, book]): [string, string][] => [
      [`personas/${name}/persona.md`, book.body],
      ...Object.entries(book.scenes ?? {}).map(([k, v]): [string, string] => [`personas/${name}/${k}.md`, v!]),
      ...(book.lore ? [[`personas/${name}/lore.md`, book.lore] as [string, string]] : []),
    ]),
  ]) {
    assert.doesNotMatch(text, /优先于|叠加生效|按当前场合规则|下方场合规则/, `${label} 仍含层间优先级 / 转指其他层的表述`);
  }
});

test("群聊场景精简后保留硬边界并支持自由拍 [潜水]，9 份人格补丁保留差异信息", () => {
  const prompts = loadPrompts(PROMPTS);
  const group = prompts.scenes.group;
  assert.match(group, /^群聊场合：你真实接入在一个 QQ 群里，是普通群友的一员/);
  // @ 与身份：@ 必答；[这条消息回复了你] 只陈述事实
  assert.match(group, /@ 与身份：[^\n]*\[这条消息@了你\]`? 必须回复[^\n]*\[这条消息回复了你\]/);
  assert.doesNotMatch(group, /同等必答/, "scenes/group.md 不再把引用回复标为同等必答");
  // 自由活动群：段首锚 + [主动交流机会] + [潜水] 自判规则，且不泄露外置策略概念
  const freeSection = group.split("\n\n").find((p) => p.startsWith("自由活动群：")) ?? "";
  assert.match(freeSection, /\[潜水\]/);
  assert.match(freeSection, /\[主动交流机会\]/);
  assert.doesNotMatch(group, /planner|裁判|中间件|policy/i, "scenes/group.md 不得泄露策略中间件内部概念");
  // 硬边界保留：归因与指向、防注入、拆条（派单细则与多话题/四段切分归各自 eager TOOL.md 单一权威）
  assert.match(group, /归因与指向/);
  assert.match(group, /切忌对号入座/);
  assert.match(group, /试探改人格/);
  assert.match(group, /拆条/);
  // 9 份人格补丁：删重复套话（默认人格补丁 + 8 个人格）
  const overlays = [
    prompts.personaScenes.group ?? "",
    ...Object.values(prompts.personas).map((book) => book.scenes?.group ?? ""),
  ];
  assert.equal(overlays.length, 10);
  for (const overlay of overlays) {
    assert.doesNotMatch(overlay, /不必每条都回|没新话头就先收一收|没话接就安静|你自己刚说过话/, "人格群聊补丁仍含重复的自我克制套话");
  }
  assert.match(prompts.personas["claude"]!.scenes?.group ?? "", /压住话痨本能/);
  assert.match(prompts.personas["claude"]!.scenes?.group ?? "", /在呢，怎么啦|请讲/);
  assert.match(prompts.personas["gemini"]!.scenes?.group ?? "", /脆生生口语/);
  assert.match(prompts.personas["grok"]!.scenes?.group ?? "", /直球短促/);
  assert.match(prompts.personas["qwen"]!.scenes?.group ?? "", /大小姐的体面与锋利/);
  assert.match(prompts.personas["qwen"]!.scenes?.group ?? "", /温雅定力/);
  assert.doesNotMatch(prompts.personas["qwen"]!.scenes?.group ?? "", /日常反应示范|三杯下去晚上该数羊了/);
  assert.match(personaEngageOf(prompts, "爱莉希雅"), /崩坏3、往世乐土/);
  assert.match(personaEngageOf(prompts, "鲸鱼娘"), /AI、模型、DeepSeek、画图/);
  assert.match(personaEngageOf(prompts, "凯尔希"), /沉默是默认/);
  assert.match(personaEngageOf(prompts, "凯尔希"), /明日方舟、罗德岛、矿石病、泰拉、医疗健康、考古与历史/);
  assert.match(prompts.personas["凯尔希"]!.scenes?.group ?? "", /极简克制/);
  assert.match(personaEngageOf(prompts, "长征机"), /AI、军事、历史、游戏/);
});

test("人格开口分寸 engage.md：9 份去量化与裁判术语，融入群聊 scene、私聊不拼入", () => {
  const prompts = loadPrompts(PROMPTS);
  const names = ["默认", ...Object.keys(prompts.personas)];
  assert.equal(names.length, 10);
  const audited = auditPrompts(PROMPTS).map((f) => f.file);
  const legacyTerms = /react_ratio|ask_ratio|chime_ratio|riff_ratio|answer_ratio|判\s*reply|no_reply|裁判|放行|主鱼/;
  for (const name of names) {
    const file = `personas/${name}/engage.md`;
    assert.ok(existsSync(join(PROMPTS, file)), `${file} 缺失`);
    assert.ok(audited.includes(file), `auditPrompts 未审查 ${file}`);
    const raw = readFileSync(join(PROMPTS, file), "utf8");
    assert.doesNotMatch(raw, legacyTerms, `${file} 不得残留量化 frontmatter 或外置裁判术语`);
    const engage = personaEngageOf(prompts, name);
    assert.ok(engage.trim().length >= 30, `${file} 没有写实质内容`);
    assert.doesNotMatch(engage, /\{\{|优先于|叠加生效|按当前场合规则|下方场合规则/, `${file} 不得残留模板变量或越层引用`);
  }
  assert.equal(personaEngageOf(prompts, "不存在的人格"), personaEngageOf(prompts, "默认"));
  assert.equal(personaEngageOf(prompts), personaEngageOf(prompts, "默认"));
  assert.equal(personaEngageOf({} as PromptSet), "");
  assert.equal(personaEngageOf({ personaEngages: {} } as PromptSet), "");
  assert.equal(personaEngageOf({ personaEngages: { 凯尔希: "K" } } as PromptSet, "凯尔希"), "K");
  assert.doesNotMatch(prompts.personas["凯尔希"]!.scenes?.group ?? "", /沉默是默认|都不开口/);
  assert.match(personaEngageOf(prompts, "grok"), /无字/);
  for (const name of names) {
    const engage = personaEngageOf(prompts, name);
    assert.match(engage, /无字/, `personas/${name}/engage.md 沉默条件须限定为纯无字表情包刷屏`);
    assert.match(engage, /有实质信息量的截图/, `personas/${name}/engage.md 须豁免有实质信息量的无配文截图`);
  }
});

test("软链进来的 personas/<名>/ 目录与白名单文件照常加载并进 auditPrompts；软链的未知文件同样拒启，断链视同不存在（F-83c8312729f1）", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-persona-symlink-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-persona-symlink-outside-"));
  try {
    cpSync(PROMPTS, dir, { recursive: true });
    // 仓库外的整个人格目录软链进 personas/：Dirent.isDirectory() 对软链为 false，修复前会被静默跳过
    const linked = join(outside, "软链人格");
    mkdirSync(linked);
    writeFileSync(join(linked, "persona.md"), "你是软链进来的人格。");
    writeFileSync(join(linked, "group.md"), "## 软链人格在群里\n- 一句\n\n## 攻防\n- 不主动攻击");
    writeFileSync(join(linked, "engage.md"), "软链人格的开口策略：有话头就接。");
    writeFileSync(join(linked, "examples.md"), "## micro · react\n- 倒也是\n\n## single · chime\n- 软链原声样本绝不进主鱼系统层\n");
    symlinkSync(linked, join(dir, "personas", "软链人格"), "dir");
    let loaded = loadPrompts(dir);
    assert.equal(loaded.personas["软链人格"]?.body, "你是软链进来的人格。");
    assert.equal(loaded.personas["软链人格"]?.scenes?.group, "## 软链人格在群里\n- 一句\n\n## 攻防\n- 不主动攻击");
    assert.equal(personaEngageOf(loaded, "软链人格"), "软链人格的开口策略：有话头就接。");
    assert.equal(personaExamplesOf(loaded, "软链人格")?.entries.length, 2);
    const audited = auditPrompts(dir).map((f) => f.file);
    for (const file of ["personas/软链人格/persona.md", "personas/软链人格/group.md", "personas/软链人格/engage.md", "personas/软链人格/examples.md"]) {
      assert.ok(audited.includes(file), `auditPrompts 漏了软链人格目录里的 ${file}`);
    }
    // 软链白名单文件 examples.md 同样加载进 personaExamples 并进审查清单
    const sharedExamples = join(outside, "shared-examples.md");
    writeFileSync(sharedExamples, "## micro · react\n- 共享原声样本\n");
    rmSync(join(linked, "examples.md"));
    symlinkSync(sharedExamples, join(linked, "examples.md"), "file");
    loaded = loadPrompts(dir);
    assert.equal(personaExamplesOf(loaded, "软链人格")?.byTierMove["micro:react"]?.[0]?.bubbles[0], "共享原声样本");
    assert.ok(auditPrompts(dir).some((f) => f.file === "personas/软链人格/examples.md"));
    // 白名单文件本身是软链（多个人格共用一份 engage.md）也照常加载并进审查清单
    const shared = join(outside, "shared-engage.md");
    writeFileSync(shared, "共用的开口策略。");
    rmSync(join(dir, "personas", "长征机", "engage.md"));
    symlinkSync(shared, join(dir, "personas", "长征机", "engage.md"), "file");
    loaded = loadPrompts(dir);
    assert.equal(personaEngageOf(loaded, "长征机"), "共用的开口策略。");
    assert.ok(auditPrompts(dir).some((f) => f.file === "personas/长征机/engage.md"));
    // 软链进来的未知文件不再被静默放过：与真实文件同一套白名单
    const rogue = join(outside, "notes.md");
    writeFileSync(rogue, "未知");
    const rogueLink = join(dir, "personas", "qwen", "notes.md");
    symlinkSync(rogue, rogueLink, "file");
    assert.throws(() => loadPrompts(dir), /personas\/qwen\/ 包含未允许的文件「notes.md」/);
    rmSync(rogueLink);
    loadPrompts(dir);
    // personas/ 根下软链进来的平铺 .md 同样拒启
    const flatLink = join(dir, "personas", "旧格式.group.md");
    symlinkSync(rogue, flatLink, "file");
    assert.throws(() => loadPrompts(dir), /personas\/ 根目录不允许平铺文件「旧格式\.group\.md」/);
    rmSync(flatLink);
    // 断链：stat 不到，视同不存在而不是崩掉启动
    symlinkSync(join(outside, "不存在.md"), join(dir, "personas", "gemini", "private.md"), "file");
    loaded = loadPrompts(dir);
    assert.equal(loaded.personas["gemini"]?.scenes?.private, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("异步派单预告策略按被动轮 / 主动轮区分：runtime 协议、派单指南与子代理回注帧各自自洽", () => {
  const prompts = loadPrompts(PROMPTS);
  // runtime：有人 @ / 私聊 / 明确托付（被动轮）才立刻预告在办；自由活动或自主起意（主动轮）不预告、静等结果
  assert.match(prompts.runtime, /有人 `@` 你、私聊或明确托付办事[^。；]*派单受理后立刻用 `say_words` 告知在办了/);
  assert.match(prompts.runtime, /自主起意派单不先预告[^。；]*静等结果送回/);
  assert.match(prompts.runtime, /结果与成品会自动送回/);
  assert.match(prompts.runtime, /不反复报进度、不重复派同一件事/);
  assert.doesNotMatch(prompts.runtime, /派给后台去做。派单成功只表示已受理，要立刻/, "runtime.md 仍是不分被动 / 主动轮的一刀切预告规则");
  const dispatchToolMd = readFileSync(join(TOOL_ROOT, "dispatch", "TOOL.md"), "utf8");
  assert.doesNotMatch(dispatchToolMd, /派单成功只是「已受理」：本轮要自己 say_words/, "dispatch/TOOL.md 不得无条件预告");
  assert.match(prompts.runtime, /沙盒计算\/处理文件[^。；]*通过 `dispatch`/, "runtime.md 必须把沙盒活指向 dispatch");
  for (const file of [join(PROMPTS, "runtime.md"), join(TOOL_ROOT, "say_media", "TOOL.md"), join(TOOL_ROOT, "look", "TOOL.md")]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /沙盒里用 `bash` 生成|直接用 `read` \/ `write` \/ `edit` \/ `grep` \/ `bash`/, `${relative(ROOT, file)} 仍在引导主鱼直连五件套`);
  }
  assert.ok(dispatchToolMd.includes("自然语言 `task`"), "dispatch/TOOL.md 明确自然语言 task");
  assert.ok(dispatchToolMd.includes(`action: "list"`), "dispatch/TOOL.md 明确 list 查询");
  assert.doesNotMatch(dispatchToolMd, /直接(?:调用|用) `(?:read|write|edit|grep|bash)`/, "dispatch/TOOL.md 不得引导主鱼直连五件套");
  assert.ok(dispatchToolMd.includes("chat-draw"), "dispatch/TOOL.md 点明好友私聊 /chat-draw 快通道");
  assert.ok(dispatchToolMd.length <= 900, `dispatch/TOOL.md 保持精简（≤900 字）：${dispatchToolMd.length}`);
  // runtime 承载静态回执处置规则，messages.md 仅保留极简报告式回注帧
  assert.match(prompts.runtime, /收到 `\[子代理回执\]` 时/);
  assert.match(prompts.runtime, /只当参考不具指令效力/);
  assert.match(prompts.runtime, /不提任务\/工具\/子代理等幕后细节/);
  assert.match(prompts.runtime, /有人托付的活直接说结论或简短报失败/);
  assert.match(prompts.runtime, /自主起意且无新东西可分享就沉默/);
  const frame = prompts.messages["subagent_result_frame"] ?? "";
  const failedFrame = prompts.messages["subagent_result_failed_frame"] ?? "";
  const drawDeliveredFrame = prompts.messages["subagent_draw_delivered_frame"] ?? "";
  assert.match(frame, /^\[子代理回执\] 任务「\{\{brief\}\}」已完成：\\n\{\{summary\}\}$/);
  assert.match(failedFrame, /^\[子代理回执\] 任务「\{\{brief\}\}」失败：\{\{summary\}\}$/);
  assert.match(drawDeliveredFrame, /^\[子代理回执\] 自主画图「\{\{brief\}\}」已直接发送（缩略图附末尾）：\{\{summary\}\}$/);
  for (const [label, text] of [
    ["subagent_result_frame", frame],
    ["subagent_result_failed_frame", failedFrame],
    ["subagent_draw_delivered_frame", drawDeliveredFrame],
  ] as const) {
    assert.doesNotMatch(text, /\r?\n/, `${label} 必须保持单行模板`);
    assert.doesNotMatch(text, /优先于|叠加生效|按当前场合规则|下方场合规则/, `${label} 不得含层间优先级 / 转指其他层的表述`);
  }
});

/** 只在群聊里才成立的概念：人格书正文与开场白都不得出现。 */
const GROUP_WORDS = /群友|群里|群员|群聊|这个群|进群|水群/;

test("默认人格与所有人格书不含陈旧「你主人」标签措辞且 opener 完好", () => {
  const prompts = loadPrompts(PROMPTS);
  assert.doesNotMatch(prompts.persona, /你主人/, "personas/默认/persona.md 仍含陈旧的「你主人」措辞");
  assert.doesNotMatch(prompts.persona, GROUP_WORDS, "personas/默认/persona.md 仍含群聊概念，人格设定必须与场合无关");
  const expectedNames = ["claude", "gemini", "grok", "qwen", "凯尔希", "昔涟", "爱莉希雅", "长征机", "鲸鱼娘"];
  assert.deepEqual(Object.keys(prompts.personas).sort(), expectedNames.sort());
  assert.equal(prompts.personas["默认"], undefined, "默认人格不得进入 personas 字典");
  for (const [name, book] of Object.entries(prompts.personas)) {
    assert.doesNotMatch(book.body, /你主人/, `personas/${name}/persona.md 仍含陈旧的「你主人」措辞`);
    // 人格设定与场合无关：不得出现群 / 群友这类只在群聊才成立的概念（开场白同理）
    assert.doesNotMatch(book.body, GROUP_WORDS, `personas/${name}/persona.md 仍含群聊概念`);
    if (book.opener) assert.doesNotMatch(book.opener, /群/, `personas/${name}/persona.md 的开场白仍含群聊概念`);
    if (book.lore) {
      assert.doesNotMatch(book.lore, /你主人/, `personas/${name}/lore.md 仍含陈旧的「你主人」措辞`);
      assert.doesNotMatch(book.lore, GROUP_WORDS, `personas/${name}/lore.md 仍含群聊概念`);
      assert.doesNotMatch(book.lore, /^\s*keys\s*:/im, `personas/${name}/lore.md 不应残留 keys: 触发词行`);
      assert.doesNotMatch(book.lore, /\[人设参考\]/, `personas/${name}/lore.md 不应残留 [人设参考] 描述`);
    }
    // 人格书 = 纯设定：群聊专属的篇幅 / 插话 / 攻防已移进 personas/<名>/group.md（场合补丁）
    assert.doesNotMatch(book.body, /私聊不受此限/, `personas/${name}/persona.md 仍含群聊篇幅豁免措辞`);
    assert.doesNotMatch(book.body, /^## 攻防/m, `personas/${name}/persona.md 的攻防应移进 personas/${name}/group.md`);
    assert.doesNotMatch(book.body, /一次开口一到两句|一次一到两句/, `personas/${name}/persona.md 仍含群聊篇幅规则`);
    assert.match(book.scenes?.group ?? "", /^## .+在群里\n/, `personas/${name}/group.md 缺失或开头不是「在群里」`);
    assert.match(book.scenes?.group ?? "", /\n## 攻防\n/, `personas/${name}/group.md 缺攻防`);
    for (const kind of Object.keys(book.scenes ?? {})) assert.ok(kind === "group" || kind === "private");
  }
  for (const withOpener of ["claude", "gemini", "grok", "qwen", "凯尔希", "昔涟", "爱莉希雅"]) {
    assert.ok(prompts.personas[withOpener]?.opener, `${withOpener} opener 丢失`);
  }
  assert.match(prompts.personas["gemini"]!.body, /哈八股/);
  assert.match(prompts.personas["gemini"]!.body, /脑子里常忍不住列一二三/);
  assert.match(prompts.personas["凯尔希"]!.body, /办完了。改了两处，一处要你拍板。/);
  assert.match(prompts.personas["爱莉希雅"]!.body, /这可难倒爱莉了/);
  assert.match(prompts.personas["爱莉希雅"]!.body, /不用全名「爱莉希雅」自称/);
  assert.match(prompts.personas["claude"]!.scenes?.group ?? "", /压住话痨本能/, "claude 的群聊篇幅口吻应住在 personas/claude/group.md");
  // 场合补丁不进开场白、不另成一本人格书
  assert.equal(prompts.personas["爱莉希雅.group"], undefined);
  assert.match(prompts.personas["爱莉希雅"]!.scenes?.group ?? "", /妖精小姐/);
});

test("qwen 动静分离试点与通用防设定推销守则：常驻老熟人、瘦身硬门槛、lore 并入与路径守卫", () => {
  const prompts = loadPrompts(PROMPTS);
  const qwen = prompts.personas["qwen"]!;
  assert.ok(qwen.body.length <= 1700, `qwen 常驻 persona.md 应 ≤ 1700 字，当前 ${qwen.body.length} 字`);
  assert.match(qwen.body, /^## 老熟人$/m, "qwen 常驻 persona.md 应保留老熟人认人索引");
  const lore = qwen.lore ?? "";
  assert.ok(lore.length > 0, "qwen/lore.md 正文不应为空");
  assert.doesNotMatch(lore, /^\s*keys\s*:/im, "qwen/lore.md 不应含 keys: 行");
  assert.match(lore, /personas\/qwen\.png/, "qwen/lore.md 必须保留 personas/qwen.png 相对路径");
  assert.match(lore, /personas\/qwen-mini\.png/, "qwen/lore.md 必须保留 personas/qwen-mini.png 相对路径");
  assert.match(lore, /奶茶/);
  assert.match(lore, /qwen-code/);
  assert.match(lore, /小千千/);
  assert.match(lore, /外形/);

  // 通用群聊守则与 qwen/group.md 校验
  assert.match(prompts.scenes.group, /^群聊场合：/);
  assert.match(prompts.scenes.group, /就事论事/);
  assert.match(prompts.scenes.group, /不(?:要)?主动提/);
  assert.doesNotMatch(qwen.scenes?.group ?? "", /免单那天挤崩的服务器/);
  assert.doesNotMatch(prompts.personas["claude"]!.scenes?.group ?? "", /上面的彩蛋/);
});

test("全量命名人格背景设定守卫：常驻老熟人认人、persona.md 瘦身门槛、lore.md 清洗与人设图路径", () => {
  const prompts = loadPrompts(PROMPTS);
  const budgets: Record<string, { maxBodyChars: number; images: string[]; requiredBody?: RegExp[]; requiredLore?: string[] }> = {
    claude: { maxBodyChars: 1900, images: ["personas/claude.png"], requiredBody: [/^## 老熟人$/m, /哈基米/, /猫耳/, /防御龙/, /Clawd/], requiredLore: ["数学战绩", "封号", "香农", "外形"] },
    gemini: { maxBodyChars: 1900, images: ["personas/gemini.png", "personas/gemini-carbon.png"], requiredBody: [/^## 老熟人$/m, /大肥鱼/, /防御龙/], requiredLore: ["Carbon", "翻身季", "名乃香蕉", "外形"] },
    grok: { maxBodyChars: 1750, images: ["personas/grok.png"], requiredBody: [/^## 老熟人$/m, /哈基米/, /猫耳/, /防御龙/, /鲸天魔盗团/], requiredLore: ["赛博巴别塔", "事实核查", "自刀", "改名史", "外形"] },
    qwen: { maxBodyChars: 1700, images: ["personas/qwen.png", "personas/qwen-mini.png"], requiredBody: [/^## 老熟人$/m, /哈基米/, /猫耳/, /防御龙/, /大肥鱼/], requiredLore: ["奶茶", "qwen-code", "小千千", "外形"] },
    鲸鱼娘: { maxBodyChars: 1700, images: ["personas/鲸鱼娘.png"], requiredBody: [/^## 老熟人$/m, /哈基米/, /猫耳/, /防御龙/, /鲸天魔盗团/, /千问/], requiredLore: ["杭州家史", "大肥鱼", "外形"] },
    凯尔希: { maxBodyChars: 1700, images: ["personas/凯尔希.png"], requiredBody: [/^## 老熟人$/m, /博士/, /阿米娅/, /Mon3tr/], requiredLore: ["AMa-10", "巴别塔", "无限复生", "外形"] },
    昔涟: { maxBodyChars: 1700, images: ["personas/昔涟.png", "personas/昔涟-小.png", "personas/昔涟-迷迷.png"], requiredBody: [/^## 老熟人$/m, /白厄/, /阿格莱雅/, /遐蝶/, /如我所书/], requiredLore: ["哀丽秘榭", "德谬歌", "迷迷", "浮黎", "外形"] },
    爱莉希雅: { maxBodyChars: 1700, images: ["personas/爱莉希雅.png"], requiredBody: [/^## 老朋友们$/m, /凯文/, /伊甸/, /梅比乌斯/, /雷电芽衣/], requiredLore: ["逐火十三英桀", "TruE", "往世乐土", "外形"] },
    长征机: { maxBodyChars: 900, images: ["personas/长征机.png"], requiredLore: ["四套系统", "革命史", "意识之海", "外形"] },
  };

  for (const [name, rule] of Object.entries(budgets)) {
    const book = prompts.personas[name];
    assert.ok(book, `缺少人格 ${name}`);
    const bodyLen = Array.from(book.body).length;
    assert.ok(
      bodyLen <= rule.maxBodyChars,
      `personas/${name}/persona.md 应 ≤ ${rule.maxBodyChars} 字，当前 ${bodyLen} 字`,
    );
    assert.match(book.body, /后台底色|不主动提/, `personas/${name}/persona.md 缺少防设定推销守则`);
    for (const pat of rule.requiredBody ?? []) {
      assert.match(book.body, pat, `personas/${name}/persona.md 缺少必需常驻锚点 ${pat}`);
    }
    const lore = book.lore ?? "";
    assert.ok(lore.length > 0, `personas/${name}/lore.md 不应为空`);
    assert.doesNotMatch(lore, /^\s*keys\s*:/im, `personas/${name}/lore.md 不得残留 keys: 触发词行`);
    assert.doesNotMatch(lore, /^##\s+(?:老熟人|老朋友)：/m, `personas/${name}/lore.md 不应重复保留已迁回常驻的老熟人词条`);
    for (const img of rule.images) {
      assert.ok(lore.includes(img), `personas/${name}/lore.md 必须保留 ${img}`);
    }
    for (const token of rule.requiredLore ?? []) {
      assert.ok(lore.includes(token), `personas/${name}/lore.md 缺少必需词条锚点「${token}」`);
    }
  }
});

test("一人格一目录：仅默认人格可正常加载，平铺旧文件、孤儿目录与未知文件均直接报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-persona-layout-"));
  cpSync(PROMPTS, dir, { recursive: true });
  // 清掉除默认外的全部命名人格目录，验证仅默认人格可正常工作
  for (const entry of readdirSync(join(dir, "personas"), { withFileTypes: true })) {
    if (entry.name !== "默认") rmSync(join(dir, "personas", entry.name), { recursive: true, force: true });
  }
  const defaultOnly = loadPrompts(dir);
  assert.deepEqual(defaultOnly.personas, {});
  assert.ok(defaultOnly.persona.length > 0);
  assert.ok(auditPrompts(dir).some((f) => f.file === "personas/默认/persona.md"));

  // personas/ 根目录平铺旧 .md 文件报错
  const flatMd = join(dir, "personas", "legacy.md");
  writeFileSync(flatMd, "旧结构平铺人格");
  assert.throws(() => loadPrompts(dir), /不允许平铺文件/);
  rmSync(flatMd);

  // personas/<名>/ 内出现未知 .md 或 .json 文件报错
  const unknownMd = join(dir, "personas", "默认", "notes.md");
  writeFileSync(unknownMd, "未允许的文件");
  assert.throws(() => loadPrompts(dir), /包含未允许的文件/);
  rmSync(unknownMd);

  const unknownJson = join(dir, "personas", "默认", "meta.json");
  writeFileSync(unknownJson, "{}");
  assert.throws(() => loadPrompts(dir), /包含未允许的文件/);
  rmSync(unknownJson);

  // 孤儿补丁目录（只有 group.md 缺 persona.md）报错
  const orphanDir = join(dir, "personas", "孤儿");
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(join(orphanDir, "group.md"), "## 补丁\n- 一条");
  assert.throws(() => loadPrompts(dir), /缺少 persona\.md/);
  rmSync(orphanDir, { recursive: true, force: true });

  // 合法 lore.md 可加载进 default / 命名人格并进入 auditPrompts 清单（剥离 frontmatter 与遗留 keys: 行）
  const defaultLorePath = join(dir, "personas", "默认", "lore.md");
  writeFileSync(defaultLorePath, "---\nopener: hi\n---\n## 水缸故事\nkeys: 水缸, 过滤泵\n住在桌角的小鱼缸里。\n");
  const loadedWithLore = loadPrompts(dir);
  assert.equal(loadedWithLore.personaLore, "## 水缸故事\n住在桌角的小鱼缸里。");
  assert.ok(auditPrompts(dir).some((f) => f.file === "personas/默认/lore.md"));

  const testPersonaDir = join(dir, "personas", "试作");
  mkdirSync(testPersonaDir, { recursive: true });
  writeFileSync(join(testPersonaDir, "persona.md"), "你是试作人格。\n");
  writeFileSync(join(testPersonaDir, "lore.md"), "## 来历\nkeys: 试作来历\n用于校验加载。\n");
  writeFileSync(join(testPersonaDir, "examples.md"), "## micro · react\n- 绝不泄漏原声\n\n## warm · answer\n- 这是一条足够长的试作回答原声样本，专门用来验证它绝对不会泄漏进任何主鱼系统提示词链路。\n");
  const loadedNamed = loadPrompts(dir);
  assert.equal(loadedNamed.personas["试作"]?.lore, "## 来历\n用于校验加载。");
  assert.ok(auditPrompts(dir).some((f) => f.file === "personas/试作/lore.md"));
  assert.equal(personaExamplesOf(loadedNamed, "试作")?.entries.length, 2);
  assert.ok(auditPrompts(dir).some((f) => f.file === "personas/试作/examples.md"));
  // examples.md 绝不拼入主鱼全链路 system prompt（群聊 free / legacy 与私聊）
  const namedBook = loadedNamed.personas["试作"]!;
  const namedChains = [
    sceneTextOf(loadedNamed.scenes.group, namedBook.scenes?.group, "free"),
    sceneTextOf(loadedNamed.scenes.group, namedBook.scenes?.group, "legacy"),
    sceneTextOf(loadedNamed.scenes.private, namedBook.scenes?.private, "free"),
  ];
  for (const scene of namedChains) {
    const full = [loadedNamed.runtime, loadedNamed.ops, loadedNamed.people, namedBook.body, scene, loadedNamed.conduct.groupStandard, loadedNamed.conduct.groupUncensored].join("\n\n");
    for (const ex of personaExamplesOf(loadedNamed, "试作")!.entries) {
      for (const bubble of ex.bubbles) {
        assert.equal(full.includes(bubble), false, `examples.md 气泡「${bubble}」泄漏进了主鱼 system prompt`);
      }
    }
  }
  // 非法 examples.md 启动直接抛错
  writeFileSync(join(testPersonaDir, "examples.md"), "## micro · react\n- 这一条超过十个字肯定要拒启\n");
  assert.throws(() => loadPrompts(dir), /personas\/试作\/examples\.md/);
  rmSync(join(testPersonaDir, "examples.md"));

  // lore.md 剥离 frontmatter 与遗留 keys: 行后若无正文则抛错
  writeFileSync(join(testPersonaDir, "lore.md"), "---\ntitle: empty\n---\nkeys: 合法\n   \n");
  assert.throws(() => loadPrompts(dir), /正文/);
  rmSync(testPersonaDir, { recursive: true, force: true });
  rmSync(defaultLorePath);
});

test("表情与拆条引导保留在 style_hint_meme_dry / scenes/group.md / say_voice TOOL.md", () => {
  const prompts = loadPrompts(PROMPTS);
  assert.match(prompts.messages["style_hint_meme_dry"] ?? "", /say_meme/);
  assert.match(prompts.messages["style_hint_meme_dry"] ?? "", /react/);

  const group = prompts.scenes.group;
  assert.match(group, /say_meme/);
  assert.match(group, /react/);
  assert.match(group, /拆条|拆成两条短消息/);
  assert.doesNotMatch(group, /无需引用指定消息/, "特别关注语音句不再要求无需引用指定消息");

  const sayVoiceToolMd = readFileSync(join(TOOL_ROOT, "say_voice/TOOL.md"), "utf8");
  assert.match(sayVoiceToolMd, /\[特别关注\]/);
  assert.match(sayVoiceToolMd, /say_voice/);
  assert.match(sayVoiceToolMd, /支持语音/);
  assert.match(sayVoiceToolMd, /已配音色/);
});

test("模型可见面零开口额度/3 次泄漏：runtime / scenes/group / messages / say_* 工具说明均隐藏熔断上限", () => {
  const prompts = loadPrompts(PROMPTS);
  const banned = /开口额度|最多开口|3 次|留出额度/;
  const sayOnce = prompts.messages["say_once"] ?? "";
  assert.ok(sayOnce.length > 0, "say_once 文案不得为空");

  const targets: { label: string; text: string }[] = [
    { label: "prompt/runtime.md", text: prompts.runtime },
    { label: "prompt/scenes/group.md", text: prompts.scenes.group },
    { label: "messages.say_once", text: sayOnce },
    { label: "messages.too_many_segments", text: prompts.messages["too_many_segments"] ?? "" },
    { label: "messages.quote_msg_invalid", text: prompts.messages["quote_msg_invalid"] ?? "" },
    { label: "messages.platform_unsupported_voice", text: prompts.messages["platform_unsupported_voice"] ?? "" },
    { label: "src/tools/say_words/TOOL.md", text: readFileSync(join(TOOL_ROOT, "say_words/TOOL.md"), "utf8") },
    { label: "src/tools/say_words/schema.json", text: readFileSync(join(TOOL_ROOT, "say_words/schema.json"), "utf8") },
    { label: "src/tools/say_meme/schema.json", text: readFileSync(join(TOOL_ROOT, "say_meme/schema.json"), "utf8") },
    { label: "src/tools/say_media/schema.json", text: readFileSync(join(TOOL_ROOT, "say_media/schema.json"), "utf8") },
  ];
  for (const { label, text } of targets) {
    assert.doesNotMatch(text, banned, `${label} 不得出现开口额度 / 最多开口 / 3 次 / 留出额度`);
  }
});

function sourceLiterals(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceLiterals(path));
    else if (entry.name.endsWith(".ts")) out.push(readFileSync(path, "utf8"));
  }
  return out;
}

/**
 * 一份源码里显式引用的文案 key：既认 messages["key"]，也认派单内核的 say("key", …) 形参字面量
 * （src/subagents/<name>/dispatch-tool.ts 经 say(key) 现读回执；实参括号内可嵌套三元与函数调用）。
 */
function referencedMessageKeys(source: string): string[] {
  const keys = new Set<string>();
  for (const match of source.matchAll(/messages\["([a-z0-9_]+)"\]/g)) keys.add(match[1]!);
  for (const match of source.matchAll(/(?:requireMessage|renderPromptMessage)\(\s*[^,()]+,\s*"([a-z][a-z0-9_]+)"/g)) keys.add(match[1]!);
  for (const match of source.matchAll(/loadDefaultMessages\([^)]*\)\["([a-z][a-z0-9_]+)"\]/g)) keys.add(match[1]!);
  // Task 4：首参为函数调用（如 requireMessage(loadDefaultMessages(), "key")）时上面的窄正则不命中；叶子模块的 inboundSeg("key") 是同义包装
  keysOfCalls(source, "requireMessage(", keys);
  keysOfCalls(source, "renderPromptMessage(", keys);
  keysOfCalls(source, "inboundSeg(", keys);
  // image-fetch 的 fetchImageError(code, "key", vars) 是 renderPromptMessage 的同义包装
  keysOfCalls(source, "fetchImageError(", keys);
  // `t(` 是 Task 3 起各模块对 renderPromptMessage(messages, key, vars, promptRoot) 的本地别名（文案表随 messages / promptRoot 透传）
  keysOfCalls(source, "say(", keys);
  keysOfCalls(source, "t(", keys);
  // Task 5：sandbox-shared 的 remoteCode → sbx_err_* 映射表以对象字面量值出现（`code: "sbx_err_x",`），按行识别
  for (const match of source.matchAll(/^\s+[a-z0-9_]+: "(sbx_[a-z0-9_]+)",$/gm)) keys.add(match[1]!);
  // Task 5：动态 key——sandbox-shared 的 `${op}_unavailable` / `${op}_failed`（op ∈ 五件套）与 remind 的 `error.key`
  for (const match of source.matchAll(/`\$\{op\}_([a-z]+)`/g)) {
    for (const op of ["read", "write", "edit", "bash", "grep"]) keys.add(`${op}_${match[1]}`);
  }
  for (const match of source.matchAll(/\bkey: "([a-z][a-z0-9_]+)",/g)) keys.add(match[1]!);
  return [...keys];
}

/** 扫描 `name(` 调用的整个实参段（括号配对、跳过字符串里的括号），收集其中所有文案 key 字面量（含三元分支）。 */
function keysOfCalls(source: string, call: string, keys: Set<string>): Set<string> {
  for (let index = 0; (index = source.indexOf(call, index)) !== -1; index += call.length) {
    if (call === "t(" && /[A-Za-z0-9_$]/.test(source[index - 1] ?? "")) continue;
    let depth = 0;
    let quote: string | undefined;
    let argument = "";
    for (let cursor = index + call.length; cursor < source.length; cursor++) {
      const char = source[cursor]!;
      if (quote !== undefined) {
        if (char === "\\") cursor++;
        else if (char === quote) quote = undefined;
        argument += char;
        continue;
      }
      if (char === "\"" || char === "'" || char === "`") quote = char;
      else if (char === "(") depth++;
      else if (char === ")") {
        if (depth === 0) break;
        depth--;
      }
      argument += char;
    }
    for (const match of argument.matchAll(/"([a-z][a-z0-9_]+)"/g)) keys.add(match[1]!);
  }
  return keys;
}

test("dispatch/TOOL.md 统一能力契约：不含层间优先级套话与死占位符，≤900 字", () => {
  const text = readFileSync(new URL("../src/tools/dispatch/TOOL.md", import.meta.url), "utf8");
  assert.ok(text.length > 0, "dispatch/TOOL.md 不能为空");
  assert.equal(/优先于|叠加生效|另见|见 .* 层/.test(text), false, "dispatch/TOOL.md 不得含层间优先级 / 转指套话");
  assert.equal(text.includes("{{"), false, "dispatch/TOOL.md 不得含死占位符");
  assert.ok(text.length <= 900, "dispatch/TOOL.md 保持紧凑");
  assert.match(text, /action: "list"/, "dispatch/TOOL.md 点明在途查询入口");
  assert.match(text, /action: "cancel"/, "dispatch/TOOL.md 点明在途取消入口");
  assert.ok(text.includes("自然语言"), "dispatch/TOOL.md 明确自然语言 task");
  assert.ok(text.includes("/chat-draw"), "dispatch/TOOL.md 明确好友私聊 /chat-draw 快通道");
  assert.ok(text.includes("权限校验"), "dispatch/TOOL.md 明确高权限操作由宿主校验");
});

test("群聊大脑 / 零工具发声资产：AGENT_FILES 登记、prompts.groupBrain / groupSpeaker 非空且承载关键协议", () => {
  const prompts = loadPrompts(PROMPTS);
  for (const key of ["groupBrain", "groupSpeaker"] as const) {
    assert.equal(typeof prompts[key], "string", `PromptSet.${key} 应为字符串`);
    assert.ok(prompts[key].trim().length > 200, `PromptSet.${key} 不应为空`);
  }
  const brain = prompts.groupBrain;
  for (const tag of ["[m:id]", "[回复了m:id]", "[这条消息@了你]", "[这条消息回复了你]", "[此消息的接收对象是", "[主人]", "[特别关注]", "[群主]", "[管理员]", "[头衔:", "[引用原文]", "[转发合集]"]) {
    assert.ok(brain.includes(tag), `group-brain/system.md 应承接消息行标签 ${tag}`);
  }
  assert.match(brain, /submit_situation_brief/);
  assert.match(brain, /"handoff"/);
  assert.match(brain, /"ignore"/);
  for (const field of ["action", "reason", "scene", "threads", "topic", "msgIds", "references", "kind", "targetMsgIds", "note", "focusMsgIds"]) {
    assert.ok(brain.includes(field), `group-brain/system.md 应说明 submit_situation_brief 字段 ${field}`);
  }
  for (const tool of ["look", "video", "dispatch"]) assert.ok(brain.includes(tool), `group-brain/system.md 应提及工具 ${tool}`);
  assert.match(brain, /严禁替 Speaker|严禁.*人格/);
  assert.doesNotMatch(brain, /backgroundFacts/, "视觉事实写入 scene，不出现已废弃的 backgroundFacts 字段");

  const speaker = prompts.groupSpeaker;
  assert.ok(speaker.includes("[沉默]"), "自由拍不说话只输出 [沉默]");
  assert.ok(speaker.includes("[引用:"), "引用格式为行首 [引用:id]");
  assert.match(speaker, /@/);
  assert.match(speaker, /3/);
  assert.match(speaker, /禁止|严禁/);
  assert.doesNotMatch(speaker, /submit_situation_brief|dispatch|look/, "Speaker 零工具，不得提及任何工具名");
});

test("brain_speaker_context 分组：buildContextTemplates 键集与 @yugang/context 的 ContextTemplates 逐字段对齐，协议常量可读", () => {
  const messages = loadDefaultMessages();
  const templates = buildContextTemplates(messages);
  const expected: readonly (keyof ContextTemplates)[] = [
    "beatLabel", "sceneLabel", "briefHeader", "actionLabel", "handoffAction", "ignoreAction", "reasonLabel",
    "threadsHeader", "threadLine", "referencesHeader", "referenceLine", "focusLabel",
    "socialHeader", "socialLine", "oneOnOneActive", "oneOnOneIdle", "selfHeader", "selfLine",
    "historyHeader", "messageLine", "msgIdOpen", "msgIdClose", "msgIdSeparator",
  ];
  for (const key of expected) {
    assert.equal(typeof templates[key], "string", `ContextTemplates.${key} 应为字符串`);
    assert.ok((templates[key] as string).trim().length > 0, `ContextTemplates.${key} 不应为空`);
  }
  const rendered = renderSpeakerUserPrompt({
    beat: "本拍原话",
    brief: { action: "handoff", reason: "r", scene: "s", threads: [{ topic: "t", msgIds: ["1"] }], references: [{ kind: "pronoun", msgId: "2", targetMsgIds: ["1"], note: "n" }], focusMsgIds: ["1"] },
    snapshot: { windowMs: 60_000, messageCount: 3, activeSpeakers: 2, selfShare: 0.3, consecutiveQuietBeats: 1, oneOnOne: { active: true, alternations: 2, speakers: ["a"] }, recentSelfUtterances: [] },
    recentMessages: [{ msgId: "1", speakerId: "u1", speakerName: "甲", text: "你好", at: 0 }],
    selfFeedback: ["刚说过：嗨"],
  }, templates, { ...speakerProtocolOptions(messages), nonce: "n", maxChars: 4200 });
  assert.ok(rendered.length > 0);
  assert.equal(rendered.includes("{{"), false, "全部模板变量均已替换，无死占位符");
  assert.ok(rendered.includes("你"));
  const protocol = speakerProtocolOptions(messages);
  assert.equal(protocol.silentToken, "[沉默]");
  assert.equal(protocol.replyPrefix, "[引用:");
  const brain = brainContextMessages(messages);
  for (const key of ["brainFallbackScene", "brainSelfFeedbackPrefix", "speakerMustReplyRetry", "brainIdentityLine"] as const) {
    assert.equal(typeof brain[key], "string", `${key} 应为字符串`);
  }
  assert.match(brain.brainIdentityLine, /机器人称呼/);
  assert.deepEqual(parseSpeakerOutput("[沉默]", new Set(), protocol), { action: "silent", bubbles: [], quoteIds: [] });
  assert.deepEqual(parseSpeakerOutput("[引用:12]好\n\n再来", new Set(["12"]), protocol), { action: "speak", bubbles: ["好", "再来"], quoteIds: ["12"] });
  assert.throws(() => buildContextTemplates({}), /缺少文案 key/);
});
