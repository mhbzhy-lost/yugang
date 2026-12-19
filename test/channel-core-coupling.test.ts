/**
 * 核心业务层去 QQ 硬编码（Task 3）：记忆主体对齐、平台能力显式拒绝、多平台主人闸全链路、视频目录兼容。
 *
 * 这些模块原先把「主人 = 一个 QQ 号」「会话 = qq:group:<数字>」写死；改造后只配微信主人
 * （MASTER_QQ 为空）时全部主人工具照常注册并按平台放行，QQ 主人号在微信会话不算主人，
 * 能力缺失（如微信无表情回应）必须以工具错误显式拒绝而不是抛 TypeError。
 *
 * 说明：本测试穿过 compact / tools 等存量闭包（strict 历史告警尚未清理），故在 tsconfig 里排除于
 * 类型检查根集合之外；运行时由 node --test 覆盖。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";
import { buildShardRecallScope } from "../src/memory/scope.ts";
import { renderMemoryTranscriptFromView } from "../src/compact.ts";
import { createReactTool } from "../src/tools/react/tool.ts";
import { createConfigTool } from "../src/tools/config/tool.ts";
import { createWriteTool } from "../src/tools/write/tool.ts";
import { createRestartTool } from "../src/tools/restart/tool.ts";
import { createReadTool } from "../src/tools/read/tool.ts";
import { createGrepTool } from "../src/tools/grep/tool.ts";
import { createTreeTool } from "../src/tools/tree/tool.ts";
import { createWatchTool } from "../src/tools/watch/tool.ts";
import { createLookTool } from "../src/tools/look/tool.ts";
import { createMemeImportTool } from "../src/tools/meme_import/tool.ts";
import { createMemeAddTool } from "../src/tools/meme_add/tool.ts";
import { resolveReadable, SAND_ROOT } from "../src/tools/fs-shared.ts";
import { drawCommandAllowed } from "../src/commands/draw.ts";
import { InboundVideoStore } from "../src/media/inbound-video.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { DISABLED_TOOL_PACKAGES, SUBAGENT_INTERNAL_TOOL_PACKAGES, mergeToolMessages } from "../src/tools/loader.ts";
import type { AdapterCapabilities } from "../src/channel/types.ts";

const ctx = { span: () => ({}) } as never;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const WECHAT_CAPABILITIES: AdapterCapabilities = {
  groupChat: false,
  privateChat: true,
  react: false,
  quote: false,
  mention: false,
  image: true,
  voice: true,
  video: false,
  groupMembers: false,
  poke: false,
  forward: false,
};

function loadMergedManifests() {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

function masterApi(conversationId: string, round: unknown = "r1") {
  return {
    conversationId,
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    commit: async () => undefined,
  } as never;
}

test("记忆主体对齐：shard 召回与抽取按平台派生主体 id", () => {
  const items = [
    { userId: 10001, nickname: "阿蓝", text: "今天天气不错" },
    { userId: "wx_u1", nickname: "小威", text: "[图片 inbound/a.png] 看这个" },
  ];
  const clean = (raw: string) => raw;
  assert.deepEqual(buildShardRecallScope(items, clean).speakers, [
    { subject: "qq:wx_u1", name: "小威" },
    { subject: "qq:10001", name: "阿蓝" },
  ], "缺省平台仍为 qq（向后兼容）");
  const wechat = buildShardRecallScope(items, clean, "wechat");
  assert.deepEqual(wechat.speakers, [
    { subject: "wechat:wx_u1", name: "小威" },
    { subject: "wechat:10001", name: "阿蓝" },
  ]);
  assert.equal(wechat.text, "今天天气不错\n看这个", "召回查询文本按尾部门槛拼接并剥掉媒体占位");

  const view = (entries: unknown[]) => ({ entries }) as never;
  const wechatTranscript = renderMemoryTranscriptFromView(view([
    { kind: "fish.inbound", data: { chatKey: "wechat:private:wx_u1", userId: "wx_u1", nickname: "小威", text: "我叫小威" } },
  ]));
  assert.deepEqual(wechatTranscript.subjects, [{ subject: "wechat:wx_u1", name: "小威" }], "微信主体固定 wechat:<userId>，不落 name:昵称");
  assert.match(wechatTranscript.transcript, /小威\(wechat:wx_u1\): 我叫小威/);

  const qqNumeric = renderMemoryTranscriptFromView(view([
    { kind: "fish.inbound", data: { chatKey: "qq:group:42", userId: "10001", nickname: "阿蓝", text: "大家好" } },
  ]));
  assert.deepEqual(qqNumeric.subjects, [{ subject: "qq:10001", name: "阿蓝" }], "QQ 数字号保留既有主体");
  const qqNameFallback = renderMemoryTranscriptFromView(view([
    { kind: "fish.inbound", data: { chatKey: "qq:group:42", userId: "abc", nickname: "游客", text: "大家好" } },
  ]));
  assert.deepEqual(qqNameFallback.subjects, [{ subject: "name:游客", name: "游客" }], "QQ 非数字 id 保留 name: 兜底");
});

test("能力显式拒绝：react 在 capabilities.react=false 时返回 platform_unsupported_react 且不调用宿主 react", async () => {
  const { prompts, manifests } = loadMergedManifests();
  let reactCalls = 0;
  const deps = {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-react-")),
    masters: { wechat: "wx_master" } as const,
    triggerOf: () => ({ mentionsBot: true, messageId: "1", quoteIds: new Set(["1"]), userId: "wx_master" }),
    capabilitiesOf: () => WECHAT_CAPABILITIES,
    react: () => {
      reactCalls += 1;
    },
  };
  const react = createReactTool(manifests.get("react")!, deps as never);
  assert.ok(react, "react 工具本身照常注册");
  const unsupported = prompts.messages["platform_unsupported_react"] ?? "";
  assert.ok(unsupported.length > 0, "文案键必须定义在 prompt/messages.md");
  await assert.rejects(
    () => react.execute({ emoji: "124" } as never, masterApi("conv-wechat"), ctx),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, unsupported, "错误文案 = messages[\"platform_unsupported_react\"]");
      return true;
    },
  );
  assert.equal(reactCalls, 0, "能力为 false 时绝不调用宿主 react");

  // 能力为 true（或未声明）时照常委托
  const enabled = createReactTool(manifests.get("react")!, {
    ...deps,
    capabilitiesOf: () => ({ ...WECHAT_CAPABILITIES, react: true }),
  } as never)!;
  await enabled.execute({ emoji: "124" } as never, masterApi("conv-qq"), ctx);
  assert.equal(reactCalls, 1);
  const undeclared = createReactTool(manifests.get("react")!, { ...deps, capabilitiesOf: undefined } as never)!;
  await undeclared.execute({ emoji: "125" } as never, masterApi("conv-qq"), ctx);
  assert.equal(reactCalls, 2, "未声明能力的会话保持既有行为");
});

test("多平台主人闸：只配微信主人时全部主人工具照常注册", () => {
  const { prompts, manifests } = loadMergedManifests();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-master-"));
  const base = {
    prompts,
    mediaRoot,
    masters: { wechat: "wx_master" } as const,
    triggerOf: () => ({ mentionsBot: false, userId: "wx_master" }),
    chatKeyOf: () => "wechat:private:wx_master",
  };
  for (const [name, create] of [
    ["watch", createWatchTool],
    ["write", createWriteTool],
    ["tree", createTreeTool],
    ["config", createConfigTool],
    ["grep", createGrepTool],
    ["restart", createRestartTool],
    ["read", createReadTool],
    ["meme_import", createMemeImportTool],
    ["meme_add", createMemeAddTool],
    ["look", createLookTool],
  ] as const) {
    assert.ok(create(manifests.get(name)!, base as never), `${name} 在只有微信主人时也必须注册`);
  }
  const none = { ...base, masters: {} as Record<string, never> };
  assert.equal(createWriteTool(manifests.get("write")!, none as never), undefined, "没有任何主人配置时不注册主人工具");
  assert.equal(createReadTool(manifests.get("read")!, none as never), undefined);
  assert.equal(createWatchTool(manifests.get("watch")!, none as never), undefined);
});

test("多平台主人闸：config / write / restart 对微信主人私聊放行，跨平台冒用与非主人拒绝", async () => {
  const { prompts, manifests } = loadMergedManifests();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-gate-"));
  const modelsPath = join(mediaRoot, "models.json");
  writeFileSync(modelsPath, "{}");
  const masters = { qq: "1001", wechat: "wx_master" };
  const depsFor = (chatKey: string, userId: string | number) => ({
    prompts,
    mediaRoot,
    modelsPath,
    masters,
    triggerOf: () => ({ mentionsBot: false, userId }),
    chatKeyOf: () => chatKey,
  });
  // 工具抛出的是渲染后的文案（fs_locked / config_locked / watch_no_master 三个 key 之一）
  const lockedTexts = [prompts.messages["fs_locked"], prompts.messages["config_locked"], prompts.messages["watch_no_master"]].filter((t): t is string => typeof t === "string");
  const locked = (error: unknown): boolean => error instanceof Error && lockedTexts.some((text) => error.message.includes(text));

  // 放行：微信主人在微信私聊
  const config = createConfigTool(manifests.get("config")!, depsFor("wechat:private:wx_master", "wx_master") as never)!;
  const read = await config.execute({ action: "read" } as never, masterApi("conv-wx"), ctx);
  assert.ok(JSON.stringify(read).length > 0, "config read 对微信主人放行");
  const write = createWriteTool(manifests.get("write")!, depsFor("wechat:private:wx_master", "wx_master") as never)!;
  const scratch = `yg-wechat-master-${Date.now()}.txt`;
  try {
    await write.execute({ path: scratch, content: "ok" } as never, masterApi("conv-wx"), ctx);
    assert.ok(existsSync(join(SAND_ROOT, scratch)), "write 对微信主人放行并落在草稿区");
  } finally {
    rmSync(join(SAND_ROOT, scratch), { force: true });
  }

  // 拒绝：QQ 主人号出现在微信会话（平台隔离）
  for (const [create, manifest, action] of [
    [createConfigTool, "config", { action: "read" }],
    [createWriteTool, "write", { path: "x.txt", content: "x" }],
    [createRestartTool, "restart", {}],
    [createReadTool, "read", { path: "package.json" }],
    [createWatchTool, "watch", { action: "list" }],
  ] as const) {
    const tool = create(manifests.get(manifest)!, depsFor("wechat:private:1001", "1001") as never)!;
    await assert.rejects(() => tool.execute(action as never, masterApi("conv-impersonate"), ctx), locked, `${manifest} 拒绝 QQ 主人号冒用微信会话`);
  }

  // 拒绝：微信群聊——config 连主人也拒（只认主人私聊）；write / restart / watch 对非主人触发拒绝
  const configGroup = createConfigTool(manifests.get("config")!, depsFor("wechat:group:room_1", "wx_master") as never)!;
  await assert.rejects(() => configGroup.execute({ action: "read" } as never, masterApi("conv-wx-group"), ctx), locked);
  const writeStranger = createWriteTool(manifests.get("write")!, depsFor("wechat:group:room_1", "wx_other") as never)!;
  await assert.rejects(() => writeStranger.execute({ path: "x.txt", content: "x" } as never, masterApi("conv-wx-group"), ctx), locked);
  const restartStranger = createRestartTool(manifests.get("restart")!, depsFor("wechat:group:room_1", "wx_other") as never)!;
  await assert.rejects(() => restartStranger.execute({} as never, masterApi("conv-wx-group"), ctx), locked);
  const watchStranger = createWatchTool(manifests.get("watch")!, depsFor("wechat:group:room_1", "wx_other") as never)!;
  await assert.rejects(() => watchStranger.execute({ action: "list" } as never, masterApi("conv-wx-group"), ctx), locked);
});

test("config(action=restart)：群聊 / 非主人双闸拒绝，主人私聊触发 onLongWork、落盘 restart.notice.json 并回 ok: restarting（落盘目录经 restartDataDir 隔离，不触碰仓库 var/）", async (t) => {
  const { prompts, manifests } = loadMergedManifests();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-restart-"));
  const modelsPath = join(mediaRoot, "models.json");
  writeFileSync(modelsPath, "{}");
  const masters = { qq: "1001", wechat: "wx_master" };
  // 审查修复 F-04bf5b106cd5：restart.notice.json 落盘目录经 deps.restartDataDir 指向独立临时目录，绝不写仓库 var/restart.notice.json
  const restartDataDir = mkdtempSync(join(tmpdir(), "yg-restart-notice-"));
  const noticePath = join(restartDataDir, "restart.notice.json");
  const repoNotice = fileURLToPath(new URL("../var/restart.notice.json", import.meta.url));
  // 容器形态：不再 spawn 第二条鱼（测试进程里更不能）；退出走 onRestartExit 无副作用桩
  const prevContainer = process.env.YUGANG_CONTAINER;
  process.env.YUGANG_CONTAINER = "1";
  const repoNoticeBefore = existsSync(repoNotice);
  t.after(() => {
    if (prevContainer === undefined) delete process.env.YUGANG_CONTAINER;
    else process.env.YUGANG_CONTAINER = prevContainer;
    rmSync(restartDataDir, { recursive: true, force: true });
    rmSync(mediaRoot, { recursive: true, force: true });
  });
  assert.equal(repoNoticeBefore, false, "前置：仓库 var/restart.notice.json 不存在（存在说明别的测试污染了仓库）");

  // schema：action 枚举含 restart，且除 2026-12-19 新增的兜底链参数 fallbacks 外无其它新增属性（仍是 action / field / value / role / group / provider / model + fallbacks）
  const schema = manifests.get("config")!.parameters as { properties?: Record<string, unknown> };
  const action = schema.properties?.["action"] as { enum?: string[] };
  assert.ok(action.enum?.includes("restart"), "config 的 action 枚举必须含 restart");
  assert.deepEqual(
    Object.keys(schema.properties ?? {}).sort(),
    ["action", "fallbacks", "field", "group", "model", "provider", "role", "value"],
    "并入 restart 不得新增任何属性（fallbacks 是 models_fallbacks_set 的专用参数，不专属于 restart）",
  );

  const longWork: string[] = [];
  let exits = 0;
  const depsFor = (chatKey: string, userId: string | number) => ({
    prompts,
    mediaRoot,
    modelsPath,
    masters,
    triggerOf: () => ({ mentionsBot: false, userId }),
    chatKeyOf: () => chatKey,
    now: () => 1700000000000,
    onLongWork: (tool: string, round: unknown) => {
      longWork.push(`${tool}:${String(round)}`);
    },
    onRestartExit: (code: number) => {
      exits += code === 0 ? 1 : 0;
    },
    restartDataDir,
  });
  const lockedTexts = [prompts.messages["fs_locked"], prompts.messages["config_locked"]].filter((s): s is string => typeof s === "string");
  const locked = (error: unknown): boolean => error instanceof Error && lockedTexts.some((text) => error.message.includes(text));

  // 群聊会话：即使是主人也被私聊闸拒绝
  const configGroup = createConfigTool(manifests.get("config")!, depsFor("wechat:group:room_1", "wx_master") as never)!;
  await assert.rejects(() => configGroup.execute({ action: "restart" } as never, masterApi("conv-wx-group"), ctx), locked, "群聊里的 restart 被私聊闸拒绝");
  // 非主人在主人私聊：被主人闸拒绝
  const configStranger = createConfigTool(manifests.get("config")!, depsFor("wechat:private:wx_master", "wx_other") as never)!;
  await assert.rejects(() => configStranger.execute({ action: "restart" } as never, masterApi("conv-wx"), ctx), locked, "非主人的 restart 被主人闸拒绝");
  assert.deepEqual(longWork, [], "被闸拒绝的调用不触发宿主提示");
  assert.equal(existsSync(noticePath), false, "被闸拒绝的调用不落盘重启通知");

  // 主人私聊：放行
  const config = createConfigTool(manifests.get("config")!, depsFor("wechat:private:wx_master", "wx_master") as never)!;
  const result = await config.execute({ action: "restart" } as never, masterApi("conv-wx", "round-7"), ctx);
  assert.deepEqual(result, { output: [{ type: "text", text: "ok: restarting" }] });
  assert.deepEqual(longWork, ["restart:round-7"], "触发宿主「我去重启一下」机械提示");
  assert.ok(existsSync(noticePath), "落盘 restart.notice.json");
  assert.deepEqual(JSON.parse(readFileSync(noticePath, "utf8")), { conversationId: "conv-wx", key: "1700000000000" }, "只记会话定位信息，不保存模型文本");
  assert.equal(existsSync(repoNotice), false, "仓库 var/restart.notice.json 全程不被触碰（单测污染隔离，审查修复 F-04bf5b106cd5）");
  // 延迟退出走 onRestartExit 测试桩（不真退出）：给出口工具留的 1.5 秒窗口到期后触发一次
  await new Promise((resolve) => setTimeout(resolve, 1700));
  assert.equal(exits, 1, "延迟退出恰好经过一次 onRestartExit(0)");
  assert.equal(existsSync(repoNotice), false, "延迟退出后仓库 var/ 仍干净");

  // 宿主重启回执 restart_done 迁入中心 prompt/messages.md 且不退化；restart 包不再持有 messages.json（避免 47 包全量合并撞车）
  assert.equal(prompts.messages["restart_done"], "重启完成，配置已生效。");
  assert.equal(existsSync(join(TOOL_ROOT, "restart", "messages.json")), false);
  assert.equal(manifests.get("restart")!.messages["restart_done"], undefined);

  // 停用 / 内部包集合口径
  assert.equal(DISABLED_TOOL_PACKAGES.has("restart"), true);
  assert.equal(DISABLED_TOOL_PACKAGES.has("dispatch_repo"), true);
  assert.equal(DISABLED_TOOL_PACKAGES.has("react"), true);
  assert.equal(SUBAGENT_INTERNAL_TOOL_PACKAGES.has("slang_lookup"), true);
  // 停用的 restart 旧包只剩薄委托：仍按主人闸拒绝非主人
  const legacy = createRestartTool(manifests.get("restart")!, depsFor("wechat:private:wx_master", "wx_other") as never)!;
  await assert.rejects(() => legacy.execute({} as never, masterApi("conv-wx"), ctx), locked, "restart 旧包薄委托仍核主人");
});

test("config(action=restart) 拒绝混带改配参数（F-33f14c686544）：任一其它属性有值 → config_restart_alone，绝不静默丢弃并重启", async (t) => {
  const { prompts, manifests } = loadMergedManifests();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-restart-alone-"));
  const modelsPath = join(mediaRoot, "models.json");
  writeFileSync(modelsPath, JSON.stringify({ models: { main: { provider: "a", model: "m1" }, vision: { provider: "a", model: "v1" } } }));
  const restartDataDir = mkdtempSync(join(tmpdir(), "yg-restart-alone-notice-"));
  const noticePath = join(restartDataDir, "restart.notice.json");
  const prevContainer = process.env.YUGANG_CONTAINER;
  process.env.YUGANG_CONTAINER = "1";
  t.after(() => {
    if (prevContainer === undefined) delete process.env.YUGANG_CONTAINER;
    else process.env.YUGANG_CONTAINER = prevContainer;
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(restartDataDir, { recursive: true, force: true });
  });
  const aloneText = prompts.messages["config_restart_alone"];
  assert.equal(typeof aloneText, "string", "config_restart_alone 文案必须定义在 src/tools/config/messages.json");
  assert.match(aloneText!, /单独调用/);

  let longWork = 0;
  let exits = 0;
  const config = createConfigTool(manifests.get("config")!, {
    prompts,
    mediaRoot,
    modelsPath,
    masters: { qq: "1001" },
    triggerOf: () => ({ mentionsBot: false, userId: "1001" }),
    chatKeyOf: () => "qq:private:1001",
    now: () => 1700000000000,
    onLongWork: () => { longWork += 1; },
    onRestartExit: () => { exits += 1; },
    restartDataDir,
  } as never)!;
  const api = masterApi("conv-alone", "round-alone");
  const modelsBefore = readFileSync(modelsPath, "utf8");
  // fish.config.json 是真实路径（无注入点）：闸必须在任何写入之前拒绝，所以真实文件必须逐字节不变
  const fishConfigPath = fileURLToPath(new URL("../fish.config.json", import.meta.url));
  const fishConfigBefore = existsSync(fishConfigPath) ? readFileSync(fishConfigPath, "utf8") : undefined;

  // schema 里除 action 外的每一个属性（field / value / role / group / provider / model / fallbacks）单独或组合混带都拒
  for (const args of [
    { action: "restart", field: "engage.freeSeconds", value: 120 },
    { action: "restart", value: 120 },
    { action: "restart", role: "vision", provider: "a", model: "b" },
    { action: "restart", role: "vision" },
    { action: "restart", provider: "a" },
    { action: "restart", model: "b" },
    { action: "restart", group: "qq:group:1" },
    { action: "restart", group: "qq:group:1", role: "vision", provider: "a", model: "b" },
    { action: "restart", fallbacks: [] },
    { action: "restart", fallbacks: [{ provider: "a", model: "m1" }] },
    { action: "restart", role: "main", fallbacks: "[]" },
  ]) {
    await assert.rejects(
      () => config.execute(args as never, api, ctx),
      (error: unknown) => error instanceof Error && error.message === aloneText,
      `${JSON.stringify(args)} 应被 config_restart_alone 拒绝`,
    );
  }
  assert.equal(longWork, 0, "拒绝不触发 onLongWork");
  assert.equal(exits, 0, "拒绝不触发 onRestartExit");
  assert.equal(readFileSync(modelsPath, "utf8"), modelsBefore, "models.json 原样（没有先改配置）");
  assert.equal(existsSync(fishConfigPath) ? readFileSync(fishConfigPath, "utf8") : undefined, fishConfigBefore, "真实 fish.config.json 逐字节不变");
  assert.equal(existsSync(noticePath), false, "拒绝不落盘 restart.notice.json");

  // 其它 action 混带无关属性不属于本闸（由各自分支校验）；显式 undefined 视为没传，单独 restart 照常放行
  const allowed = await config.execute({ action: "restart", role: undefined, value: undefined } as never, api, ctx);
  assert.deepEqual(allowed, { output: [{ type: "text", text: "ok: restarting" }] }, "只传 action（其余 undefined）的 restart 放行");
  assert.equal(longWork, 1, "放行并触发 onLongWork");
  assert.ok(existsSync(noticePath), "放行后落盘到隔离目录");
  assert.equal(existsSync(fileURLToPath(new URL("../var/restart.notice.json", import.meta.url))), false, "仓库 var/ 仍干净");
  await new Promise((resolve) => setTimeout(resolve, 1700));
  assert.equal(exits, 1, "延迟退出恰好经过一次 onRestartExit(0)");
});

test("drawCommandAllowed：按会话平台判主人（跨平台值不匹配）、非主人按 QQ 群白名单", () => {
  const masters = { qq: "1001", wechat: "wx_master" };
  assert.equal(drawCommandAllowed("wx_master", undefined, masters, [], "wechat"), true, "微信主人在微信会话放行");
  assert.equal(drawCommandAllowed("wx_master", undefined, masters, [], "qq"), false, "微信主人的号出现在 QQ 会话不算主人（跨平台值不匹配）");
  assert.equal(drawCommandAllowed("1001", undefined, masters, [], "wechat"), false, "QQ 主人的号出现在微信会话不算主人");
  assert.equal(drawCommandAllowed("1001", undefined, masters, [], "qq"), true, "QQ 主人在 QQ 会话放行");
  assert.equal(drawCommandAllowed("wx_other", undefined, masters, [], "wechat"), false, "非主人不放行");
  assert.equal(drawCommandAllowed("2000", "42", masters, ["42"], "qq"), true, "QQ DRAW_GROUPS 白名单群成员放行");
  assert.equal(drawCommandAllowed("2000", "43", masters, ["42"], "qq"), false);
  // 平台不可判定（旧接线）：配了两个平台的主人时不猜平台（fail closed）；旧形态单字符串仍可传
  assert.equal(drawCommandAllowed("wx_master", undefined, masters, [], undefined), false, "多平台主人 + 平台未知不放行");
  assert.equal(drawCommandAllowed("1001", undefined, "1001", [], "qq"), true, "旧形态单字符串视作 QQ 主人");
  assert.equal(drawCommandAllowed("1001", undefined, "1001", [], undefined), true, "单平台主人 + 平台未知按它比对");
});

test("read / grep / tree 对 var/wechat 返回越界拒绝（与 .env 同列硬封禁；封禁是纯路径判定，不往真实仓库 var/ 写东西）", async (t) => {
  const { prompts, manifests } = loadMergedManifests();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-block-"));
  // 独立临时目录充当仓库根验证围栏：绝不直写并 rmSync 真实仓库的 var/wechat（那是线上微信状态目录）
  const fakeRoot = mkdtempSync(join(tmpdir(), "yg-block-root-"));
  t.after(() => {
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(fakeRoot, { recursive: true, force: true });
  });
  mkdirSync(join(fakeRoot, "var", "wechat"), { recursive: true });
  writeFileSync(join(fakeRoot, "var", "wechat", "state.json"), "{\"probe\":true}");
  const deps = {
    prompts,
    mediaRoot,
    masters: { wechat: "wx_master" } as const,
    triggerOf: () => ({ mentionsBot: false, userId: "wx_master" }),
    chatKeyOf: () => "wechat:private:wx_master",
  };
  const outside = (error: unknown) => error instanceof Error && error.message.includes(prompts.messages["fs_outside"]!);
  assert.equal(resolveReadable(fakeRoot, "var/wechat/state.json"), null, "fs 围栏直接拒绝");
  assert.equal(resolveReadable(fakeRoot, "var/wechat"), null);
  assert.equal(resolveReadable(fakeRoot, "var/wechat/../wechat/state.json"), null, "归一化后仍拒绝");
  // 工具内 root 钉死真实仓库：相对路径的封禁在 existsSync 之前，仓库里有没有 var/wechat 都同样拒绝
  const read = createReadTool(manifests.get("read")!, deps as never)!;
  assert.ok(prompts.messages["fs_outside"], "fs_outside 文案存在");
  await assert.rejects(() => read.execute({ path: "var/wechat/state.json" } as never, masterApi("c"), ctx), outside);
  const tree = createTreeTool(manifests.get("tree")!, deps as never)!;
  await assert.rejects(() => tree.execute({ path: "var/wechat" } as never, masterApi("c"), ctx), outside);
  await assert.rejects(() => tree.execute({ path: "var/wechat/state.json" } as never, masterApi("c"), ctx), outside);
  // grep：越界路径以 fs_outside 工具错误返回（而不是 JSON.stringify(Error) === "{}" 的恒真断言）
  const grep = createGrepTool(manifests.get("grep")!, deps as never)!;
  await assert.rejects(() => grep.execute({ pattern: "probe", path: "var/wechat" } as never, masterApi("c"), ctx), outside);
  await assert.rejects(() => grep.execute({ pattern: "probe", path: "var/wechat/state.json" } as never, masterApi("c"), ctx), outside);
  assert.ok(readFileSync(join(REPO_ROOT, "src/tools/read/TOOL.md"), "utf8").includes("var/wechat"), "read TOOL.md 同步列出封禁");
  assert.ok(readFileSync(join(REPO_ROOT, "src/tools/grep/TOOL.md"), "utf8").includes("var/wechat"), "grep TOOL.md 同步列出封禁");
  assert.equal(SAND_ROOT, join("/tmp", "yugang"));
});

test("视频目录兼容：QQ 群保持裸群号目录，其他平台用 <platform>_<sanitizedId>", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-video-"));
  const store = new InboundVideoStore(root);
  const qq = store.register("qq:group:12345", { kind: "video", fileId: "f1", name: "a.mp4" });
  assert.match(qq.ref, /^qqvideo:[a-f0-9-]{36}$/);
  assert.ok(existsSync(join(root, "inbound-video", "12345")), "QQ 群目录保持裸群号");
  const wechat = store.register("wechat:group:room_1", { kind: "video", fileId: "f2", name: "b.mp4" });
  assert.ok(existsSync(join(root, "inbound-video", "wechat_room_1")), "其他平台目录带平台前缀");
  assert.ok(!existsSync(join(root, "inbound-video", "room_1")));
  assert.equal(store.resolve("wechat:group:room_1", wechat.ref)?.fileId, "f2");
  assert.equal(store.resolve("wechat:group:room_1", qq.ref), undefined, "登记按会话隔离");
  assert.throws(() => store.register("qq:group:1/../x", { kind: "video", fileId: "f3", name: "c.mp4" }), /video_source_invalid/);
  assert.throws(() => store.register("worker:news", { kind: "video", fileId: "f3", name: "c.mp4" }), /video_source_invalid/);
  assert.throws(() => store.register("wechat:private:wx_u1", { kind: "video", fileId: "f3", name: "c.mp4" }), /video_source_invalid/, "私聊不登记视频");
});
