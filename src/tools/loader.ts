/**
 * 最终工具 loader：一次性发现并注册全部工具包。
 *
 * 一个工具包 = src/tools/<name>/ 下的 TOOL.md + tool.ts，两者缺一不可、目录名 = manifest
 * name = 注册名。这里做五层机械校验（任何一层不符都直接启动失败，不静默降级）：
 *   1. loadToolManifests：每个目录都有合法 TOOL.md（含可选的 tool-messages 第三块），
 *      name 与目录名一致、不重复；
 *   2. factory 名单与 manifest 名单双向一一对应——多出的 manifest（没实现的文档）和
 *      名单里没有 manifest 的 factory（没文档的实现）都算孤儿，报错；
 *   3. 每个包目录里必须真的有 tool.ts（文档在、实现丢了同样起不来）；
 *   4. factory 产出的注册名必须等于 manifest name；
 *   5. 工具专属文案合并进 deps.prompts.messages 时任何 key 撞车
 *      （工具 ↔ 工具、工具 ↔ 中心文件）直接报错，报出 key 与两个来源。
 *
 * Node 实现启动时全部静态 import、全部注册进内存，主鱼工具面全静态 eager（没有 deferred /
 * tool_search / tool_catalog）：每个会话能看到的工具由建会话时落盘的 AgentDoc.tools 决定
 * （src/tools/catalog.ts 的 sessionToolChangeFor）。依赖不满足时 factory 返回 undefined，
 * 该工具直接跳过：不进 agent.tools、不进 manifests。
 *
 * 停用工具包（DISABLED_TOOL_PACKAGES，2026-11-04 模型输入计划 T3）：四件套完整性校验
 * 照旧全部执行（manifest 解析、manifest ↔ factory 双向一一对应、tool.ts 存在性、
 * messages.json 格式），但不进 tools / manifests，factory 不调用，disabled 包的
 * tool-messages 也不并入 active messages 合并视图；目录与源码保留作兼容，不得删目录规避校验。
 *
 * 子代理内部包（SUBAGENT_INTERNAL_TOOL_PACKAGES，2026-12-15 工具全面异步化 Spec §2.4）：24 个已下沉为
 * 异步子代理内核的旧主鱼工具包（draw / search / browser / sandbox_* / read / meme_import / slang_lookup …），与 disabled 包
 * 同款待遇——完整性校验照旧、不进主鱼 tools / manifests / 中心 messages、factory 不调用；区别是它们的目录、
 * 内核与单测仍是 /draw 命令、画图工作流 JSON 与各子代理 bundle 的事实源，且 tool-messages 经下面单独构造的
 * 「子代理视图」只喂给 4 个 dispatch_* 派单内核（它们转调的内核从 deps.prompts.messages 现读回执）。
 *
 * 全部已启用工具一律 eager：四个出口 say_*、4 个 dispatch_*、job_control 与 6 个同步直通工具（look / meme / video /
 * remind / watch / config）在每个会话里都静态可见（factory 本体不写 deferred，loader 也不加）；群聊 / 私聊的可见差异
 * 由 sessionToolChangeFor 在建会话时静态落盘（2026-12-16 工具面瘦身：群聊 14 / 私聊 10）。
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { loadToolManifests } from "./manifest.ts";
import type { ToolPackageDeps, ToolPackageFactory, ToolManifest } from "./types.ts";
import { createAmmoListTool } from "./ammo_list/tool.ts";
import { createAmmoSubmitTool } from "./ammo_submit/tool.ts";
import { createBiliSearchTool } from "./bili_search/tool.ts";
import { createBiliVideoTool } from "./bili_video/tool.ts";
import { createBrowserTool } from "./browser/tool.ts";
import { createConfigTool } from "./config/tool.ts";
import { createDrawTool } from "./draw/tool.ts";
import { createQwenDrawTool } from "./qwen_draw/tool.ts";
import { createDrawRemoteTool } from "./draw_remote/tool.ts";
import { createDispatchDrawTool } from "./dispatch_draw/tool.ts";
import { createDispatchEhTool } from "./dispatch_eh/tool.ts";
import { createDispatchMemeIngestTool } from "./dispatch_meme_ingest/tool.ts";
import { createDispatchRepoTool } from "./dispatch_repo/tool.ts";
import { createDispatchResearchTool } from "./dispatch_research/tool.ts";
import { createDispatchSandboxTool } from "./dispatch_sandbox/tool.ts";
import { createEhBrowseTool } from "./eh_browse/tool.ts";
import { createGrepTool } from "./grep/tool.ts";
import { createJobControlTool } from "./job_control/tool.ts";
import { createLookTool } from "./look/tool.ts";
import { createMemeTool } from "./meme/tool.ts";
import { createMemeAddTool } from "./meme_add/tool.ts";
import { createMemeImportTool } from "./meme_import/tool.ts";
import { createNowTool } from "./now/tool.ts";
import { createReactTool } from "./react/tool.ts";
import { createReadTool } from "./read/tool.ts";
import { createRemindTool } from "./remind/tool.ts";
import { createRestartTool } from "./restart/tool.ts";
import { createSandboxEditTool } from "./sandbox_edit/tool.ts";
import { createSandboxExecTool } from "./sandbox_exec/tool.ts";
import { createSandboxExportTool } from "./sandbox_export/tool.ts";
import { createSandboxGrepTool } from "./sandbox_grep/tool.ts";
import { createSandboxImportTool } from "./sandbox_import/tool.ts";
import { createSandboxReadTool } from "./sandbox_read/tool.ts";
import { createSandboxWriteTool } from "./sandbox_write/tool.ts";
import { createScreenshotMessagesTool } from "./screenshot_messages/tool.ts";
import { createSayMediaTool } from "./say_media/tool.ts";
import { createSayMemeTool } from "./say_meme/tool.ts";
import { createSayVoiceTool } from "./say_voice/tool.ts";
import { createSayWordsTool } from "./say_words/tool.ts";
import { createSearchTool } from "./search/tool.ts";
import { createSlangLookupTool } from "./slang_lookup/tool.ts";
import { createTagsTool } from "./tags/tool.ts";
import { createTreeTool } from "./tree/tool.ts";
import { createVideoTool } from "./video/tool.ts";
import { createWatchTool } from "./watch/tool.ts";
import { createWriteTool } from "./write/tool.ts";
import { createWanGifTool } from "./wan_gif/tool.ts";
import { createXSearchTool } from "./x_search/tool.ts";

/** 全部工具包的 Node factory（主鱼 15 + 按需 1 + 子代理内部 24 + 停用 8 = 48）；与 src/tools/<name>/TOOL.md 一一对应，两边都不允许孤儿。
 *  screenshot_messages 按宿主是否注入 renderQqScreenshot 取舍（未注入时 factory 返回 undefined，不进工具面）。 */
const FACTORIES: Readonly<Record<string, ToolPackageFactory>> = {
  ammo_list: createAmmoListTool,
  ammo_submit: createAmmoSubmitTool,
  bili_search: createBiliSearchTool,
  bili_video: createBiliVideoTool,
  browser: createBrowserTool,
  config: createConfigTool,
  draw: createDrawTool,
  draw_remote: createDrawRemoteTool,
  dispatch_draw: createDispatchDrawTool,
  dispatch_eh: createDispatchEhTool,
  dispatch_meme_ingest: createDispatchMemeIngestTool,
  dispatch_repo: createDispatchRepoTool,
  dispatch_research: createDispatchResearchTool,
  dispatch_sandbox: createDispatchSandboxTool,
  eh_browse: createEhBrowseTool,
  grep: createGrepTool,
  job_control: createJobControlTool,
  look: createLookTool,
  meme: createMemeTool,
  meme_add: createMemeAddTool,
  meme_import: createMemeImportTool,
  now: createNowTool,
  qwen_draw: createQwenDrawTool,
  react: createReactTool,
  read: createReadTool,
  remind: createRemindTool,
  restart: createRestartTool,
  sandbox_edit: createSandboxEditTool,
  sandbox_exec: createSandboxExecTool,
  sandbox_export: createSandboxExportTool,
  sandbox_grep: createSandboxGrepTool,
  sandbox_import: createSandboxImportTool,
  sandbox_read: createSandboxReadTool,
  sandbox_write: createSandboxWriteTool,
  screenshot_messages: createScreenshotMessagesTool,
  say_media: createSayMediaTool,
  say_meme: createSayMemeTool,
  say_voice: createSayVoiceTool,
  say_words: createSayWordsTool,
  search: createSearchTool,
  slang_lookup: createSlangLookupTool,
  tags: createTagsTool,
  tree: createTreeTool,
  video: createVideoTool,
  watch: createWatchTool,
  write: createWriteTool,
  wan_gif: createWanGifTool,
  x_search: createXSearchTool,
};


/**
 * 停用工具包（完整性校验照旧：孤儿 manifest / 孤儿 factory / 缺 tool.ts / messages.json 非法都仍报错，
 * 但不进 active/deferred/catalog，factory 不调用，tool-messages 不并入 active messages 合并视图；
 * 目录与源码保留作兼容，不得删目录规避校验）：
 *  - ammo_list / ammo_submit：弹药管线停用（2026-11-04 T3）
 *  - now：已改为每轮用户输入头部直接注入 `[当前时间 YYYY-MM-DD 周X HH:mm]` 本地时间锚点，无需再占目录与工具轮次
 *  - bili_video：2026-12-16 工具面瘦身并入 video 的 `mode: "card"`（内核 buildBiliVideoReport 仍被 video 复用，目录保留）
 *  - dispatch_eh：2026-12-16 工具面瘦身作为薄分流并入 dispatch_research 的 `mode: "eh"`（EH 内核 src/subagents/eh 仍被复用，目录保留）
 *  - restart：2026-12-16 工具面瘦身并入 config 的 `action: "restart"`（实现迁至 src/tools/config/restart.ts，本包 tool.ts 只剩薄委托）
 *  - dispatch_repo：2026-12-16 停用（主人代码助理无需求；内核 src/subagents/repo 与单测原样保留）
 *  - react：2026-12-16 停用（主鱼不再挂载贴表情；宿主 FishOptions.react 回调保留给协议层直接调用）
 */
export const DISABLED_TOOL_PACKAGES: ReadonlySet<string> = new Set([
  "ammo_list", "ammo_submit", "now", "bili_video", "dispatch_eh", "restart", "dispatch_repo", "react",
]);

/**
 * 子代理内部包（2026-12-15 工具全面异步化 Spec §2.4，24 个）：已下沉为异步子代理内核的旧主鱼工具包。
 * 完整性校验照旧（孤儿 manifest / 孤儿 factory / 缺 tool.ts / messages.json 非法都仍报错），但不进主鱼
 * tools / manifests / 中心 messages 合并视图、factory 不调用；目录、内核与单测原样保留，不得删目录规避校验。
 * 主鱼经 4 个 dispatch_*（SUBAGENT_DISPATCH_TOOL_PACKAGES）间接触达；tool-messages 只喂给派单内核的「子代理视图」。
 *  - 画师：draw / qwen_draw / draw_remote / wan_gif / tags（54 份工作流 JSON 与角色词表仍是 /draw 与内核单测的事实源）
 *  - 调研：search / x_search / bili_search / browser / slang_lookup（梗百科只由 dispatch_research 内部调用，每轮 [梗参考] 预匹配注入不受影响）
 *  - EH：eh_browse
 *  - 沙盒：sandbox_exec / sandbox_read / sandbox_write / sandbox_edit / sandbox_grep / sandbox_import / sandbox_export
 *  - 代码助理：read / grep / tree / write
 *  - 表情入库：meme_import / meme_add
 */
export const SUBAGENT_INTERNAL_TOOL_PACKAGES: ReadonlySet<string> = new Set([
  "draw", "qwen_draw", "draw_remote", "wan_gif", "tags",
  "search", "x_search", "bili_search", "browser", "slang_lookup",
  "eh_browse",
  "sandbox_exec", "sandbox_read", "sandbox_write", "sandbox_edit", "sandbox_grep", "sandbox_import", "sandbox_export",
  "read", "grep", "tree", "write",
  "meme_import", "meme_add",
]);

/** 异步派单入口（极薄四件套壳，转调 src/subagents/<name>/dispatch-tool.ts）：唯一能看到子代理视图文案的主鱼工具（dispatch_eh 已并入 dispatch_research 的 EH 分支，dispatch_repo 已停用）。 */
export const SUBAGENT_DISPATCH_TOOL_PACKAGES: ReadonlySet<string> = new Set([
  "dispatch_draw", "dispatch_research", "dispatch_sandbox", "dispatch_meme_ingest",
]);

/** loader 的产出：已启用工具的注册对象与 manifest（同序，按工具名排序）。 */
export interface ToolSurface {
  /** 全部已启用工具（全静态 eager），按 name 排序；不含 disabled 与子代理内部包。 */
  readonly tools: readonly ToolRegistration[];
  /** 与 tools 同集合、同序的 manifest（审查脚本的 trusted 数据源）。 */
  readonly manifests: readonly ToolManifest[];
}

/**
 * 扫描 src/tools 包根、校验一一对应、逐个调 factory 注册。
 * 动态词表（meme 的 mood enum）在 loadToolManifests 里按 deps.prompts.memeTags 解析；
 * 各工具的 tool-messages 在注册前合并进 deps.prompts.messages（主鱼中心视图，
 * 消费侧零改动）。子代理内部包的 tool-messages 另起一份「子代理视图」只喂给 dispatch_* 派单内核。
 */
export async function loadToolSurface(deps: ToolPackageDeps): Promise<ToolSurface> {
  // manifest 与工具实现同住源码包根，按模块自身路径定位（不依赖 cwd 或 promptRoot）
  const root = fileURLToPath(new URL("./", import.meta.url));
  const manifests = loadToolManifests(root, { memeTags: deps.prompts.memeTags });
  // 中心视图：active 工具包（不含 disabled / 子代理内部包）的专属文案就地并入 deps.prompts.messages，工具执行代码、
  // 宿主 section 与 scripts 都只认这一个 map。撞车（工具 ↔ 工具、工具 ↔ 中心）在 mergeToolMessages 里直接抛错，
  // 绝不静默覆盖。disabled 包与子代理内部包的 tool-messages 都不并入这里（内部包文案不是主鱼模型可见面）。
  // 唯一例外是测试专用开关 exposeSubagentInternalTools：内部包照旧进工具面与中心视图（旧主鱼面内核集成单测零搬迁），
  // 此时不再另起子代理视图。
  const exposeInternal = deps.exposeSubagentInternalTools === true;
  const hidden = (name: string): boolean =>
    DISABLED_TOOL_PACKAGES.has(name) || (!exposeInternal && SUBAGENT_INTERNAL_TOOL_PACKAGES.has(name));
  const activeManifests = new Map([...manifests].filter(([name]) => !hidden(name)));
  mergeToolMessages(activeManifests, deps.prompts.messages);
  // 子代理视图：中心视图的拷贝 + 24 个内部包的 tool-messages，只喂给 4 个 dispatch_* 的 factory（薄壳转调的
  // src/subagents/<name>/dispatch-tool.ts 内核从 deps.prompts.messages 现读自己与底层内核的回执）。与中心视图同样
  // 禁止 key 撞车；主鱼任何代码都拿不到这份 map（防内部回执泄进主鱼模型可见面）。
  const subagentManifests = new Map([...manifests].filter(([name]) => !exposeInternal && SUBAGENT_INTERNAL_TOOL_PACKAGES.has(name)));
  const subagentMessages: Record<string, string> = { ...deps.prompts.messages };
  mergeToolMessages(subagentManifests, subagentMessages);
  const subagentDeps: ToolPackageDeps = { ...deps, prompts: { ...deps.prompts, messages: subagentMessages } };

  // 完整性校验对全部包（含 disabled 与子代理内部包）照旧：双向一一对应 + tool.ts 存在性
  for (const name of Object.keys(FACTORIES)) {
    if (!manifests.has(name)) throw new Error(`有 factory 但缺少工具 manifest：src/tools/${name}/TOOL.md`);
  }
  for (const name of manifests.keys()) {
    if (!(name in FACTORIES)) throw new Error(`有 manifest 但没有实现：src/tools/${name}/tool.ts`);
    if (!existsSync(join(root, name, "tool.ts"))) throw new Error(`工具包缺少实现文件：src/tools/${name}/tool.ts`);
  }

  const tools: ToolRegistration[] = [];
  for (const name of [...manifests.keys()].sort()) {
    // disabled（及未开启测试开关时的子代理内部包）：校验已做完，不调 factory、不进任何模型面（tools / manifests）
    if (hidden(name)) continue;
    // 派单入口是唯一拿到「子代理视图」的 factory；其余工具一律用中心视图
    const registration = await FACTORIES[name]!(manifests.get(name)!, SUBAGENT_DISPATCH_TOOL_PACKAGES.has(name) ? subagentDeps : deps);
    // 依赖闸：factory 返回 undefined = 这个能力当前不可用（如无 master 的主人工具），不进入任何模型面
    if (!registration) continue;
    if (registration.name !== name) throw new Error(`注册名与 manifest name 不一致：${registration.name} != ${name}`);
    tools.push(registration);
  }
  if (tools.length === 0) throw new Error("没有可用的工具");

  const enabled = new Set(tools.map((tool) => tool.name));
  return { tools, manifests: [...manifests.values()].filter((manifest) => enabled.has(manifest.name)) };
}

/**
 * 把工具包的 tool-messages 合并进给定 messages map（与 loadPrompts 读出的中心层合并，或拷贝出子代理视图）。
 * key 撞车（工具 ↔ 工具、工具 ↔ 中心文件 prompt/messages.md）直接抛错，报出 key 与
 * 两个来源——同一句文案有两份定义就是事故，绝不静默择一。
 */
export function mergeToolMessages(manifests: ReadonlyMap<string, ToolManifest>, target: Record<string, string>): void {
  const owner = new Map<string, string>(Object.keys(target).map((key) => [key, "prompt/messages.md"]));
  for (const manifest of manifests.values()) {
    for (const key of Object.keys(manifest.messages)) {
      const from = owner.get(key);
      if (from !== undefined) {
        throw new Error(`文案 key 冲突：${key}（${from} 与 src/tools/${manifest.name}/TOOL.md）`);
      }
      owner.set(key, `src/tools/${manifest.name}/TOOL.md`);
      target[key] = manifest.messages[key];
    }
  }
}
