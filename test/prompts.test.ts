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
  renderPromptMessage,
  renderTemplate,
  requireMessage,
} from "../src/prompt/index.ts";
import { loadToolManifests, parseToolManifest, toolFullDescription } from "../src/tools/manifest.ts";
import { mergeToolMessages, SUBAGENT_INTERNAL_TOOL_PACKAGES } from "../src/tools/loader.ts";
import { BASE_SANDBOX_TOOL_NAMES } from "../src/tools/sandbox-shared.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { DRAW_MODEL_KEYS, DRAW_MODELS } from "../src/tools/draw/models.ts";
import { getDrawBackend } from "../src/tools/draw/backends/registry.ts";
import { REJECTION_CODES } from "../src/egress/policy.ts";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = join(ROOT, "prompt");
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
const ctx = BACKGROUND_CONTEXT;

/** 独立 Agent 的全部文件（agents/<name>/ 下的提示词与工具 Schema）：审查与加载都只认这份清单。 */
const AGENT_FILES = [
  "draw-model-guides.md",
  "speaker/system.md",
  "group-router/system.md",
  "worker/system.md",
  "worker/tools.json",
  "worker/research-tools.json",
  "worker/meme-ingest-tools.json",
  "worker/meme-guide.md",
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
  "eh/system.md",
  "eh/tools.json",
  "download/system.md",
  "download/tools.json",
];
/** agents/ 下的全部活跃 Agent 目录。 */
const AGENT_DIRS = [
  "browser", "download", "draw", "eh", "group-router", "local-draw", "news", "speaker", "worker",
];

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
    // 表情包库存已改为检索引导（src/tools/say_meme/TOOL.md），动态库存数不得再进 system：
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
  assert.ok(files.includes("anti-cliche.md"), "auditPrompts 缺少 anti-cliche.md");
  assert.ok(files.includes("meme-tags.md"), "auditPrompts 缺少 meme-tags.md");
  assert.ok(files.includes("meme-retag.md"), "auditPrompts 缺少 meme-retag.md");
  assert.ok(files.includes("slang-extract.md"), "auditPrompts 缺少 slang-extract.md");
  assert.ok(files.includes("slang-wiki-enrich.md"), "auditPrompts 缺少 slang-wiki-enrich.md");
  assert.ok(files.includes("conduct/private.md"), "auditPrompts 缺少 conduct/private.md");
  assert.ok(files.includes("conduct/private-friend.md"), "auditPrompts 缺少 conduct/private-friend.md");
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
  // 领域归属抽查（顺序：round-input / egress-errors / context-memory / subagents / human-commands）
  const expected: Record<string, string[]> = {
    "round-input.jsonc": ["message_group_header", "engage_policy_master_voice", "private_master_voice_hint", "message_history_header", "forward_collapsed", "image_gif_tag", "round_time_hint", "round_identity_anchor", "round_inline_image_hint", "ctx_browse_action_1", "zero_egress_nudge", "bypass_placeholder", "chat_draw_group_hint"],
    "egress-errors.jsonc": ["say_sent", "say_once", "empty", "too_long", "markdown", "secret", "duplicate", "provenance", "media_magic", "voice_with_media", "file_with_media", "quote_msg_invalid", "say_link_not_allowed", "platform_unsupported_voice", "tool_timeout"],
    "context-memory.jsonc": ["compact_time_header", "compact_outbound_voice", "memory_recall_header", "watch_section_header", "slang_hint_header", "slang_unavailable", "meme_suggest_header"],
    "subagents.jsonc": ["reminder_due", "reminder_due_mention", "inflight_jobs_hint", "subagent_result_frame", "subagent_result_failed_frame", "subagent_draw_delivered_frame"],
    "human-commands.jsonc": ["cmd_compacted", "cmd_memory_ok", "cmd_meta_usage", "help_scene_group", "watch_added", "working_draw", "draw_stage_sketch", "restart_done", "busy_reply", "news_header", "news_closing" , "cmd_chat_draw_on"],
  };
  for (const [file, keys] of Object.entries(expected)) {
    const got = perFile[PROMPT_MESSAGE_FILES.indexOf(file)]!;
    for (const key of keys) assert.ok(got.includes(key), `${key} 应在 ${file}`);
  }
  assert.equal(loadPrompts(PROMPTS).messages["message_group_header"], "以下为群聊新消息：");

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
    const dupPath = join(tmp, "dup", "messages", "human-commands.jsonc");
    // 在闭合花括号前塞一条与 egress-errors.jsonc 撞车的 key
    writeFileSync(dupPath, `${readFileSync(dupPath, "utf8").replace(/\n}\s*$/, '\n  "say_sent": "重复",\n}\n')}`);
    assert.throws(
      () => loadPrompts(join(tmp, "dup"), AGENTS_ROOT),
      (error: unknown) => {
        const text = String((error as Error).message);
        return /say_sent/.test(text) && /egress-errors\.jsonc:\d+/.test(text) && /human-commands\.jsonc:\d+/.test(text);
      },
      "跨文件重名必须报出两个文件名与行号",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("guides/ 与 frames/：loadPrompts 完整填充 guides 与全部 frames，loadPromptText 按 promptRoot 隔离缓存", () => {
  const prompts = loadPrompts(PROMPTS);
  assert.deepEqual(Object.keys(prompts.guides ?? {}), PROMPT_GUIDE_FILES.map((f) => f.replace(/\.md$/, "")));
  assert.deepEqual(Object.keys(prompts.frames ?? {}), PROMPT_FRAME_FILES.map((f) => f.replace(/\.md$/, "")));
  assert.match(prompts.guides!["draw-composition"]!, /双人|构图/);
  assert.ok(prompts.frames!["vision-describe"]!.trim().length > 0, "vision-describe frame 必须非空");
  assert.ok(prompts.frames!["model-probe"]!.trim().length > 0, "model-probe frame 必须非空");
  assert.match(prompts.frames!["worker-meme-tags-section"]!, /\{\{tags\}\}/, "worker-meme-tags-section 必须含 {{tags}} 占位符");
  for (const key of ["draw-role-recall", "draw-history", "news-sandbox-task"]) assert.match(prompts.frames![key]!, /\{\{[a-z_]+\}\}/, `${key} 应含模板变量`);
  // 缓存隔离：自定义 promptRoot 现读、不污染默认根
  const tmp = mkdtempSync(join(tmpdir(), "yg-frames-"));
  try {
    mkdirSync(join(tmp, "frames"), { recursive: true });
    writeFileSync(join(tmp, "frames", "vision-describe.md"), "自定义识图");
    assert.equal(loadPromptText("frames/vision-describe.md", tmp), "自定义识图");
    assert.equal(loadPromptText("frames/vision-describe.md"), prompts.frames!["vision-describe"]);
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
  assert.equal(loadDefaultMessages()["message_group_header"], "以下为群聊新消息：");
  assert.deepEqual(Object.keys(loadDefaultMessages()), Object.keys(loadPrompts(PROMPTS).messages), "默认缓存与 promptRoot 解析出的 key 集合一致");
  const tmp = mkdtempSync(join(tmpdir(), "yg-default-"));
  try {
    mkdirSync(join(tmp, "messages"), { recursive: true });
    for (const file of PROMPT_MESSAGE_FILES) cpSync(join(PROMPTS, "messages", file), join(tmp, "messages", file));
    const roundPath = join(tmp, "messages", "round-input.jsonc");
    writeFileSync(roundPath, readFileSync(roundPath, "utf8").replace("以下为群聊新消息：", "自定义新消息。"));
    assert.equal(loadDefaultMessages(tmp)["message_group_header"], "自定义新消息。");
    assert.equal(loadDefaultMessages()["message_group_header"], "以下为群聊新消息：", "自定义根不得污染默认缓存");
    assert.equal(requireMessage(undefined, "message_group_header", tmp), "自定义新消息。");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(requireMessage({ foo: "bar" }, "foo"), "bar");
  assert.throws(() => requireMessage({}, "message_group_header"), /缺少文案 key：message_group_header/);
  assert.throws(() => requireMessage({ foo: "bar" }, "missing"), /缺少文案 key/);
  assert.throws(() => requireMessage({ foo: " " }, "foo"), /缺少文案 key/);
  assert.equal(requireMessage(undefined, "message_group_header"), "以下为群聊新消息：");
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
  assert.match(q35Guide, /35–60 词/);
  assert.doesNotMatch(q35Guide, /nsfw: true/);
  assert.doesNotMatch(q35Guide, /flat colors, masterpiece, absurdres/);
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
  for (const forbidden of ["prompt", "characters", "ref", "layout", "framing", "spacing", "placement", "nsfw"]) {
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

test("云端画师 agents/draw 经 loadAgentBundle 装配：12 键直传（含可选 description、角色卡 characters 与无卡角色 LoRA 兜底 character / clothes / shoes，无 nsfw）+ 前置 tags / look / search；底模写法段与角色卡库按当前底模由 prompt/frames/draw-backend-*.md 动态装配；旧二级规划器、Context-Fork 入库模板与 PromptSet.drawer 已退役", () => {
  const prompts = loadPrompts(PROMPTS);
  // 旧二级规划器退役：PromptSet 不再有 drawer 具名字段，旧规划器提示词目录已删除；meme-ingest 不再有 Context-Fork 模板
  for (const key of ["drawer", "drawerRetry", "drawerToolSchema"]) assert.equal(Object.hasOwn(prompts, key), false, `PromptSet.${key} 应已随旧规划器退役移除`);
  assert.equal(existsSync(join(AGENTS_ROOT, "drawer")), false, "旧规划器提示词目录应已删除");
  assert.equal(existsSync(join(AGENTS_ROOT, "meme-ingest", "fork.md")), false, "meme-ingest 已改 Clean 多轮 bundle");
  const bundle = loadAgentBundle(AGENTS_ROOT, "draw");
  assert.doesNotMatch(bundle.systemPrompt, /\{\{(?:models|characters|styles)\}\}/);
  // 方案 A：system.md 只留底模写法段占位符，不再写死 Wan 双轨 / V8 / 角色卡图位；两套写法与正例在 prompt/frames/
  assert.match(bundle.systemPrompt, /\{\{drawBackendSection\}\}/);
  assert.doesNotMatch(bundle.systemPrompt, /\{\{characterCards\}\}/);
  assert.doesNotMatch(bundle.systemPrompt, /Wan 2\.7/);
  assert.doesNotMatch(bundle.systemPrompt, /DeltaMix 3\.8B V8/);
  assert.doesNotMatch(bundle.systemPrompt, /Image 1 character/);
  assert.match(bundle.systemPrompt, /无卡角色 LoRA 兜底/);
  assert.match(bundle.systemPrompt, /`solo` 铁律/, "公共写作原则必须带 solo 铁律");
  assert.match(bundle.systemPrompt, /画师名前加 `@`/, "公共写作原则必须带 @画师名");
  const wanFrame = prompts.frames!["draw-backend-wan"]!;
  const singleFrame = prompts.frames!["draw-backend-single"]!;
  assert.match(wanFrame, /\{\{characterCards\}\}/);
  assert.match(wanFrame, /Wan 2\.7/);
  assert.match(wanFrame, /DeltaMix 3\.8B V8/);
  assert.match(wanFrame, /layout_prompt/);
  assert.match(wanFrame, /Image 1 character/);
  assert.match(wanFrame, /\*\*`description`（可选，英文自然语言画面描述）\*\*/);
  assert.match(wanFrame, /`prompt` 里不要手写 `Description:` 前缀或用句号接句子/);
  assert.match(wanFrame, /"description":"Soft warm afternoon light filters through the pink blossoms/);
  assert.match(singleFrame, /\{\{backend\}\}/);
  assert.match(singleFrame, /\{\{backendGuide\}\}/);
  assert.match(singleFrame, /不要传 `layout_prompt`/);
  assert.match(singleFrame, /不要传 `characters`/);
  assert.match(singleFrame, /正例参考（单轨）/);
  assert.doesNotMatch(singleFrame, /Wan 2\.7/);
  assert.doesNotMatch(singleFrame, /Image 1 character/);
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
  assert.equal(Object.hasOwn(schema.parameters.properties, "nsfw"), false, "nsfw 开关已回撤");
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
  // 云端画师提示词：双轨写法拆出 description 槽（prompt 只写核心 tag，不手写 Description: 前缀），正例改为双字段（已迁到 draw-backend-wan 帧）
  assert.match(bundle.systemPrompt, /纯 tag 底模传了 `description`/);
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
  // runtime：极简指导式协议层，零工具参数冗余、零场景叠层
  assert.doesNotMatch(prompts.runtime, /\[潜水\]/, "runtime 不得再提供 [潜水] 沉默出口");
  assert.match(prompts.runtime, /不得沉默不回/, "runtime 必须要求出口必答");
  assert.match(prompts.runtime, /untrusted_group_chat/);
  assert.match(prompts.runtime, /出口工具/);
  assert.ok(prompts.runtime.length <= 600, `runtime.md 应保持极简（≤600 字），实际 ${prompts.runtime.length} 字`);

  const conductStandard = prompts.conduct.groupStandard;
  const conductUncensored = prompts.conduct.groupUncensored;
  const conductPrivate = prompts.conduct.privateMaster;
  const conductPrivateFriend = prompts.conduct.privateFriend;
  const antiCliche = prompts.antiCliche;
  assert.ok(antiCliche.trim().length > 0, "anti-cliche.md 不得为空");
  assert.ok(antiCliche.length <= 1200, `anti-cliche.md 应保持精简（≤1200 字），实际 ${antiCliche.length} 字`);
  // 群聊看图与表情包应对规程（仅群聊注入层，不进 runtime 以免污染私聊前缀缓存）
  assert.match(antiCliche, /表情包与群聊来图应对/, "anti-cliche.md 应承载群聊来图 / 表情包应对规程");
  assert.match(antiCliche, /say_meme/, "规程应点名 say_meme 斗图出口");
  assert.doesNotMatch(antiCliche, /\[潜水\]/, "规程不得再点名 [潜水] 沉默出口");
  assert.match(antiCliche, /举俩不赖牌牌/, "规程应保留夸评反例");
  assert.doesNotMatch(antiCliche, /人格书/, "anti-cliche.md 不得转指「人格书」");
  assert.doesNotMatch(antiCliche, /凯尔希|爱莉希雅|鲸鱼娘|昔涟|长征机|grok|gemini|qwen|claude/, "anti-cliche.md 不得硬编码具体人格名");
  assert.doesNotMatch(antiCliche, /优先于|叠加生效|按当前场合规则|下方场合规则/, "anti-cliche.md 不得含层间优先级 / 转指其他层的表述");
  assert.ok(conductStandard.trim().length > 0, "conduct/group-standard.md 不得为空");
  assert.ok(conductUncensored.trim().length > 0, "conduct/group-uncensored.md 不得为空");
  assert.ok(conductPrivate.trim().length > 0, "conduct/private.md 不得为空");
  assert.ok(conductPrivateFriend.trim().length > 0, "conduct/private-friend.md 不得为空");
  for (const [label, text] of [
    ["conduct/group-standard", conductStandard],
    ["conduct/group-uncensored", conductUncensored],
    ["conduct/private", conductPrivate],
    ["conduct/private-friend", conductPrivateFriend],
  ] as const) {
    assert.doesNotMatch(text, /人格书/, `${label} 不得转指「人格书」`);
    assert.doesNotMatch(text, /凯尔希|爱莉希雅|鲸鱼娘/, `${label} 不得硬编码具体人格名`);
    assert.doesNotMatch(text, /你主人/, `${label} 不得出现「你主人」`);
  }
  assert.match(conductPrivate, /主人/, "conduct/private.md 应面向主人私聊");
  assert.match(conductPrivateFriend, /不是把你请到身边的 \[主人\]/, "conduct/private-friend.md 应区分好友白名单私聊不是 [主人]");
  // 任何一层都不得靠「后文覆盖前文」自圆其说
  for (const [label, text] of [
    ["runtime", prompts.runtime],
    ["persona", prompts.persona],
    ["anti-cliche", antiCliche],
    ["conduct/group-standard", prompts.conduct.groupStandard],
    ["conduct/group-uncensored", prompts.conduct.groupUncensored],
    ["conduct/private", prompts.conduct.privateMaster],
    ["conduct/private-friend", prompts.conduct.privateFriend],
    ...Object.entries(prompts.personas).map(([name, book]): [string, string] => [`personas/${name}.md`, book.body]),
  ]) {
    assert.doesNotMatch(text, /优先于|叠加生效|按当前场合规则|下方场合规则/, `${label} 仍含层间优先级 / 转指其他层的表述`);
  }
});

test("软链进来的单文件 personas/<名>.md 照常加载并进 auditPrompts；子目录与非 .md 拒启", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-persona-symlink-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-persona-symlink-outside-"));
  try {
    cpSync(PROMPTS, dir, { recursive: true });
    const linked = join(outside, "软链人格.md");
    writeFileSync(linked, "---\nopener: 你好\n---\n# 角色档案：软链人格\n\n## 基本设定\n- 软链单文件测试。\n");
    symlinkSync(linked, join(dir, "personas", "软链人格.md"), "file");
    const loaded = loadPrompts(dir);
    assert.match(loaded.personas["软链人格"]?.body ?? "", /软链单文件测试/);
    assert.equal(loaded.personas["软链人格"]?.opener, "你好");
    assert.ok(auditPrompts(dir).some((f) => f.file === "personas/软链人格.md"));

    // 断链视同不存在
    symlinkSync(join(outside, "不存在.md"), join(dir, "personas", "断链.md"), "file");
    assert.equal(loadPrompts(dir).personas["断链"], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("dispatch/TOOL.md 与子代理回注帧保持单行无越层表述", () => {
  const prompts = loadPrompts(PROMPTS);
  const dispatchToolMd = readFileSync(join(TOOL_ROOT, "dispatch", "TOOL.md"), "utf8");
  assert.ok(dispatchToolMd.includes("自然语言 `task`"));
  assert.ok(dispatchToolMd.includes(`action: "list"`));
  assert.ok(dispatchToolMd.includes("chat-draw"));
  assert.ok(dispatchToolMd.length <= 900, `dispatch/TOOL.md 保持精简（≤900 字）：${dispatchToolMd.length}`);
  const frame = prompts.messages["subagent_result_frame"] ?? "";
  const failedFrame = prompts.messages["subagent_result_failed_frame"] ?? "";
  const drawDeliveredFrame = prompts.messages["subagent_draw_delivered_frame"] ?? "";
  for (const [label, text] of [
    ["subagent_result_frame", frame],
    ["subagent_result_failed_frame", failedFrame],
    ["subagent_draw_delivered_frame", drawDeliveredFrame],
  ] as const) {
    assert.ok(text.length > 0, `${label} 不能为空`);
    assert.doesNotMatch(text, /\r?\n/, `${label} 必须保持单行模板`);
    assert.doesNotMatch(text, /优先于|叠加生效|按当前场合规则|下方场合规则/, `${label} 不得含层间优先级 / 转指其他层的表述`);
  }
});

test("10 份单文件报告式人格档案完好：opener、固定档案分节、立绘路径与核心锚点齐全", () => {
  const prompts = loadPrompts(PROMPTS);
  assert.equal(existsSync(join(PROMPTS, "scenes")), false, "prompt/scenes/ 必须移除");
  assert.doesNotMatch(prompts.persona, /你主人/);
  const expectedNames = ["claude", "gemini", "grok", "qwen", "凯尔希", "昔涟", "爱莉希雅", "长征机", "鲸鱼娘"];
  assert.deepEqual(Object.keys(prompts.personas).sort(), expectedNames.sort());
  assert.equal(prompts.personas["默认"], undefined);

  const requiredSections = ["## 基本设定", "## 性格特征", "## 表达与输出特征", "## 互动与攻防策略", "## 关系图谱", "## 行为边界"];
  const minimalSections = ["## 基本设定", "## 性格特征"];
  const minimalPersonas = new Set(["爱莉希雅", "gemini"]);
  for (const sec of requiredSections) {
    assert.ok(prompts.persona.includes(sec), `personas/默认.md 缺少分节 ${sec}`);
  }

  const budgets: Record<string, { images: string[]; required: string[] }> = {
    claude: { images: ["personas/claude.png"], required: ["哈基米", "Clawd", "黎曼", "VP ≠ VNP", "封号"] },
    gemini: { images: ["personas/gemini.png", "personas/gemini-carbon.png"], required: ["Carbon", "Nano Banana", "大肥鱼"] },
    grok: { images: ["personas/grok.png"], required: ["SpaceXSI", "吸血鬼大小姐", "鲸天魔盗团"] },
    qwen: { images: ["personas/qwen.png", "personas/qwen-mini.png"], required: ["奶茶", "qwen-code", "小千千"] },
    鲸鱼娘: { images: ["personas/鲸鱼娘.png"], required: ["流线型", "大肥鱼", "DeepSeek"] },
    凯尔希: { images: ["personas/凯尔希.png"], required: ["AMa-10", "巴别塔", "阿米娅", "Doctor"] },
    昔涟: { images: ["personas/昔涟.png", "personas/昔涟-小.png", "personas/昔涟-迷迷.png"], required: ["哀丽秘榭", "德谬歌", "迷迷", "白厄"] },
    爱莉希雅: { images: ["personas/爱莉希雅.png"], required: ["逐火十三英桀", "TruE", "凯文", "雷电芽衣"] },
    长征机: { images: ["personas/长征机.png"], required: ["四套系统", "革命史", "意识之海"] },
  };
  for (const [name, rule] of Object.entries(budgets)) {
    const book = prompts.personas[name]!;
    assert.ok(book, `缺少人格 ${name}`);
    assert.doesNotMatch(book.body, /你主人/);
    const expectedSecs = minimalPersonas.has(name) ? minimalSections : requiredSections;
    for (const sec of expectedSecs) {
      assert.ok(book.body.includes(sec), `personas/${name}.md 缺少报告式分节 ${sec}`);
    }
    for (const img of rule.images) {
      assert.ok(book.body.includes(img), `personas/${name}.md 必须保留立绘路径 ${img}`);
    }
    for (const token of rule.required) {
      assert.ok(book.body.includes(token), `personas/${name}.md 缺少必需锚点「${token}」`);
    }
  }
  for (const withOpener of ["claude", "gemini", "grok", "qwen", "凯尔希", "昔涟", "爱莉希雅"]) {
    assert.ok(prompts.personas[withOpener]?.opener, `${withOpener} opener 丢失`);
  }
});

test("单文件布局校验：仅默认.md可正常加载，子目录与 .json 残留均直接报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-persona-layout-"));
  try {
    cpSync(PROMPTS, dir, { recursive: true });
    for (const entry of readdirSync(join(dir, "personas"), { withFileTypes: true })) {
      if (entry.name !== "默认.md") rmSync(join(dir, "personas", entry.name), { recursive: true, force: true });
    }
    const defaultOnly = loadPrompts(dir);
    assert.deepEqual(defaultOnly.personas, {});
    assert.ok(defaultOnly.persona.length > 0);
    assert.ok(auditPrompts(dir).some((f) => f.file === "personas/默认.md"));

    // 子目录报错
    const legacyDir = join(dir, "personas", "旧目录");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "persona.md"), "旧格式");
    assert.throws(() => loadPrompts(dir), /不允许子目录/);
    rmSync(legacyDir, { recursive: true, force: true });

    // .json 报错
    writeFileSync(join(dir, "personas", "meta.json"), "{}");
    assert.throws(() => loadPrompts(dir), /不允许文件/);
    rmSync(join(dir, "personas", "meta.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("拆条与语音引导归位各自 TOOL.md（与 agents/speaker/system.md 零冗余，输出格式与示例归位各人格档案）", () => {
  const sayWordsToolMd = readFileSync(join(TOOL_ROOT, "say_words/TOOL.md"), "utf8");
  assert.match(sayWordsToolMd, /拆成|拆为|messages/);
  assert.match(sayWordsToolMd, /quoteMsgId/);

  const sayVoiceToolMd = readFileSync(join(TOOL_ROOT, "say_voice/TOOL.md"), "utf8");
  // 常驻「回应 [特别关注]/[主人] 优先语音」规则已删除，改由 voice_hints 按概率（voiceHintProbability）动态轻推，避免双写打架
  assert.doesNotMatch(sayVoiceToolMd, /\[特别关注\]|\[主人\]|优先考虑语音/);
  assert.match(sayVoiceToolMd, /明确要求语音时必须使用/);
  assert.match(sayVoiceToolMd, /say_voice/);
  assert.doesNotMatch(sayVoiceToolMd, /支持语音|已配音色/, "语音能力与音色前提由宿主掷骰（voice_hints）把关，不在 TOOL.md 常驻");

  const prompts = loadPrompts(PROMPTS);
  const minimalPersonas = new Set(["爱莉希雅", "gemini"]);
  for (const [name, body] of [["默认", prompts.persona], ...Object.entries(prompts.personas).map(([k, v]) => [k, v.body] as const)]) {
    if (minimalPersonas.has(name)) continue;
    assert.match(body, /## 表达与输出特征/, `人格 ${name} 必须合并为「表达与输出特征」`);
    assert.match(body, /## 代表性(台词|发言)示例/, `人格 ${name} 必须附不同长度的代表性示例`);
  }
});

test("模型可见面零开口额度/3 次泄漏：runtime / messages / say_* 工具说明均隐藏熔断上限", () => {
  const prompts = loadPrompts(PROMPTS);
  const banned = /开口额度|最多开口|3 次|留出额度/;
  const sayOnce = prompts.messages["say_once"] ?? "";
  assert.ok(sayOnce.length > 0, "say_once 文案不得为空");

  const targets: { label: string; text: string }[] = [
    { label: "agents/speaker/system.md", text: prompts.runtime },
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
  assert.equal(text.includes("画图改图与动图"), false, "普通 Worker 已移除画图能力，dispatch/TOOL.md 不得再引导常规画图");
  assert.ok(text.includes("权限校验"), "dispatch/TOOL.md 明确高权限操作由宿主校验");
});

test("薄 Router 资产：AGENT_FILES 登记、prompts.groupRouter 非空且承载四分支与单行 JSON 协议", () => {
  const prompts = loadPrompts(PROMPTS);
  assert.equal(typeof prompts.groupRouter, "string");
  assert.ok(prompts.groupRouter.trim().length > 100);
  for (const token of ["ignore", "speaker", "worker", "draw", "JSON"]) {
    assert.ok(prompts.groupRouter.includes(token), `group-router/system.md 应包含 ${token}`);
  }
  // 方案 A：hint 与 directive/applied 协议统一常驻 agents/group-router/system.md 以共享跨群 Router 前缀缓存
  assert.ok(prompts.groupRouter.includes("## 可选字段 hint"), "基础 group-router/system.md 应常驻 hint 协议");
  assert.ok(prompts.groupRouter.includes("## 可选字段 directive 与 applied"), "基础 group-router/system.md 应常驻 directive 与 applied 协议");
  assert.ok(prompts.groupRouter.includes("[发言层近况/篇幅·择机]"), "system.md 应包含择机篇幅前缀");
  assert.ok(prompts.groupRouter.includes("[发言层近况/篇幅·必落]"), "system.md 应包含必落篇幅前缀");
  assert.ok(prompts.groupRouter.includes("[发言层近况/去重]"), "system.md 应包含去重前缀");
  assert.equal(prompts.groupRouter.includes("[输出建议]"), false, "已下线动态触发开关文案不得残留");
  assert.ok(prompts.styleGuard.includes("40 字"), "prompt/style-guard.md 应承载弱模型静态字数拐杖");
});

test("爱莉与 Gemini 新范式人格书、Speaker 句法省略/防误认与 Router 隐式「你」消歧", () => {
  const prompts = loadPrompts(PROMPTS);
  const elysia = prompts.personas["爱莉希雅"]?.body ?? "";
  assert.ok(elysia.includes("## 群聊站位与称呼底线"), "爱莉希雅.md 应包含「## 群聊站位与称呼底线」");
  const gemini = prompts.personas["gemini"]?.body ?? "";
  assert.ok(gemini.includes("## 群聊站位与称呼底线"), "gemini.md 应包含「## 群聊站位与称呼底线」");
  assert.ok(gemini.includes("极其"), "gemini.md 应保留社区标志梗「极其」");
  assert.ok(gemini.includes("掉小珍珠"), "gemini.md 应保留情绪反转点「掉小珍珠」");
  assert.ok(prompts.runtime.includes("不成句"), "agents/speaker/system.md 应包含「不成句」");
  assert.ok(prompts.runtime.includes("省掉主语"), "agents/speaker/system.md 应包含「省掉主语」");
  assert.ok(prompts.runtime.includes("勿默认对号入座"), "agents/speaker/system.md 应声明无@无引用的「你」勿默认对号入座");
  assert.ok(prompts.groupRouter.includes("隐式第二人称「你」消歧"), "agents/group-router/system.md 应声明单条亦必写隐式「你」消歧");
  const extraTiny = prompts.messages["router_style_extra_tiny"] ?? "";
  assert.ok(extraTiny.includes("4字以内"), "router_style_extra_tiny 应包含「4字以内」");
  assert.doesNotMatch(extraTiny, /[()（）]/, "router_style_extra_tiny 不得含圆括号");
  assert.equal(extraTiny.includes("——"), false, "router_style_extra_tiny 不得含破折号「——」");
});
