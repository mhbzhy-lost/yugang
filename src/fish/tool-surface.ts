/**
 * installToolSurface：扫描工具包、合并文案、校验必需 key、给每个工具套
 * 超时与链接登记包装（2026-11-05 从 harness.ts 拆出）。
 *
 * 这是装配链第一步：后面的 extensions / harness 都要消费 `tools` 与 `surface.manifests`。
 */
import { LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { recordTurnSecret } from "../egress/absorb.ts";
import { REJECTION_CODES } from "../egress/policy.ts";
import { loadToolSurface, type ToolSurface } from "../tools/loader.ts";
import { withSeenLinkHarvest, withToolTimeout } from "../tools/timeout.ts";
import type { ToolPackageDeps } from "../tools/types.ts";
import type { FishBase } from "./base.ts";
import { providerKindOfModel } from "./scene-text.ts";

export interface ToolSurfaceParts {
  surface: ToolSurface;
  /** name → 原始注册（未包超时/登记），核心工具校验用。 */
  registered: Map<string, ToolRegistration>;
  /** 实际挂给扩展的工具（已包超时 + 已包 seen-link 登记）。 */
  tools: readonly ToolRegistration[];
}

export async function installToolSurface(base: FishBase): Promise<ToolSurfaceParts> {
  const { options, prompts, mediaRoot, limits, now, models } = base;

  // 最终 loader：扫描 src/tools/<name>/TOOL.md + tool.ts，严格一一对应后调 factory 注册；
  // say_* 四工具 / react / tool_search eager，其余已启用工具 deferred。依赖不满足（无 master、
  // 无出口限额等）的 factory 返回 undefined：不进 agent.tools、agent.deferred、tool_catalog。
  const packageDeps: ToolPackageDeps = {
    prompts,
    mediaRoot,
    ...(options.tagsCsv === undefined ? {} : { tagsCsv: options.tagsCsv }),
    limits,
    now,
    ...(models ? { models } : {}),
    ...(options.modelCircuit ? { modelCircuit: options.modelCircuit } : {}),
    visionModel: options.visionModel ?? options.model,
    ...(options.visionFallbackModel ? { visionFallbackModel: options.visionFallbackModel } : {}),
    ...(options.visionFallbacks ? { visionFallbacks: options.visionFallbacks } : {}),
    // 会话级角色现解析（models.byGroup）：回调按 conversationId 给出该会话生效的角色，未覆盖的群由宿主自己回落全局静态值
    ...(options.visionModelOf ? { visionModelOf: options.visionModelOf } : {}),
    ...(options.visionFallbackModelOf ? { visionFallbackModelOf: options.visionFallbackModelOf } : {}),
    ...(options.visionFallbacksOf ? { visionFallbacksOf: options.visionFallbacksOf } : {}),
    drawerModel: options.drawerModel ?? options.model,
    ...(options.drawerFallbacks ? { drawerFallbacks: options.drawerFallbacks } : {}),
    ...(options.drawerModelOf ? { drawerModelOf: options.drawerModelOf } : {}),
    ...(options.drawerFallbacksOf ? { drawerFallbacksOf: options.drawerFallbacksOf } : {}),
    ...(options.searchKey === undefined ? {} : { searchKey: options.searchKey }),
    // x_search 融合版：境外请求统一经 xSearchProxy（7897），关键词搜索走 Gemini Google Search 通道
    ...(options.xSearchProxy === undefined ? {} : { xSearchProxy: options.xSearchProxy }),
    ...(options.geminiSearch ? { geminiSearch: options.geminiSearch } : {}),
    ...(options.master === undefined ? {} : { master: options.master }),
    // 多平台主人映射与平台能力声明：工具面按会话平台取主人号（平台隔离），能力为 false 的调用显式拒绝
    ...(options.masters === undefined ? {} : { masters: options.masters }),
    ...(options.capabilitiesOf ? { capabilitiesOf: options.capabilitiesOf } : {}),
    ...(options.modelsPath === undefined ? {} : { modelsPath: options.modelsPath }),
    ...(options.chatKeyOf ? { chatKeyOf: options.chatKeyOf } : {}),
    providerKindOf: (conversationId: string) => {
      const chatKey = base.chatKeyByConversation.get(conversationId) ?? options.chatKeyOf?.(conversationId);
      const resolved = chatKey ? options.modelForChat?.(chatKey) : undefined;
      return providerKindOfModel(resolved?.model?.provider ?? options.model?.provider);
    },
    // 同一条链路两用：watch 校验关注对象、say_* 校验主动 @ 的目标
    ...(options.groupMembersOf ? { groupMembersOf: options.groupMembersOf, membersOf: options.groupMembersOf } : {}),
    ...(options.onWatchChanged ? { onWatchChanged: options.onWatchChanged } : {}),
    // 远程生图（draw_remote）：热配置现读 + 适配器本体 + 异步投递与停机信号；wanImage 通道留给 wan_gif（视频转 GIF）
    ...(options.drawRemote ? { drawRemote: options.drawRemote } : {}),
    ...(options.drawRemoteRun ? { drawRemoteRun: options.drawRemoteRun } : {}),
    ...(options.deliverDrawRemote ? { deliverDrawRemote: options.deliverDrawRemote } : {}),
    ...(options.drawRemoteSignal ? { drawRemoteSignal: options.drawRemoteSignal } : {}),
    ...(options.wanImage ? { wanImage: options.wanImage } : {}),
    ...(options.wanImageOf ? { wanImageOf: options.wanImageOf } : {}),
    ...(options.comfyUrl === undefined ? {} : { comfyUrl: options.comfyUrl }),
    ...(options.triggerOf ? { triggerOf: options.triggerOf } : {}),
    ...(options.downloadVideo ? { downloadVideo: options.downloadVideo } : {}),
    ...(options.bypassOf ? { bypassOf: options.bypassOf } : {}),
    // 末条自言禁言（决策 24）：宿主事实回调，say_* 的 ambient/injection 轮素材分享校验消费
    ...(options.ttsOf ? { ttsOf: options.ttsOf } : {}),
    ...(options.newsPrepare ? { newsPrepare: options.newsPrepare } : {}),
    ...(options.silentOf ? { silentOf: options.silentOf } : {}),
    ...(options.onSayCall ? { onSayCall: options.onSayCall } : {}),
    ...(options.onLongWork ? { onLongWork: options.onLongWork } : {}),
    ...(options.onDrawStage ? { onDrawStage: options.onDrawStage } : {}),
    ...(options.onOutboundEnqueued ? { onOutboundEnqueued: options.onOutboundEnqueued } : {}),
    ...(options.memeCooldownMs !== undefined ? { memeCooldownMs: options.memeCooldownMs } : {}),
    ...(options.memeEmbedder ? { memeEmbedder: options.memeEmbedder } : {}),
    ...(options.gifAutoCollect ? { gifAutoCollect: options.gifAutoCollect } : {}),
    ...(options.drawEnabled ? { drawEnabled: options.drawEnabled } : {}),
    ...(options.drawBackend ? { drawBackend: options.drawBackend } : {}),
    ...(options.reminderTask ? { reminderTask: options.reminderTask } : {}),
    ...(options.inlineVisionOn ? { inlineVisionOn: options.inlineVisionOn } : {}),
    ...(options.slangEnabled ? { slangEnabled: options.slangEnabled } : {}),
    ...(options.slangLookup ? { slangLookup: options.slangLookup } : {}),
    ...(options.onSlangLookupGap ? { onSlangLookupGap: options.onSlangLookupGap } : {}),
    ...(options.onSearchSuccess ? { onSearchSuccess: options.onSearchSuccess } : {}),
    ...(options.sandboxUrl === undefined ? {} : { sandboxUrl: options.sandboxUrl }),
    ...(options.sandboxClient ? { sandboxClient: options.sandboxClient } : {}),
    browserModel: options.browserModel ?? options.model,
    ...(options.browserFallbacks ? { browserFallbacks: options.browserFallbacks } : {}),
    ...(options.browserModelOf ? { browserModelOf: options.browserModelOf } : {}),
    ...(options.browserFallbacksOf ? { browserFallbacksOf: options.browserFallbacksOf } : {}),
    ...(options.browserServerUrl === undefined ? {} : { browserServerUrl: options.browserServerUrl }),
    ...(options.browserServerToken === undefined ? {} : { browserServerToken: options.browserServerToken }),
    ...(options.browserClient ? { browserClient: options.browserClient } : {}),
    ...(options.browserEnabled ? { browserEnabled: options.browserEnabled } : {}),
    ...(options.browserMaxSteps ? { browserMaxSteps: options.browserMaxSteps } : {}),
    ...(options.browserMaxPerRound ? { browserMaxPerRound: options.browserMaxPerRound } : {}),
    ...(options.sessionScopeOf ? { sessionScopeOf: options.sessionScopeOf } : {}),
    // 宿主侧 limits 与 react 是 FishOptions 硬性要求，这里只是统一交给 factory
    react: options.react,
  };
  const surface = await loadToolSurface(packageDeps);

  // 启动必要 key 校验：作用于合并后的视图（中心 prompt/messages.md + 各工具 TOOL.md 的
  // tool-messages 块，loadToolSurface 已就地并入 prompts.messages），清单与迁移前一致
  for (const code of [
    ...REJECTION_CODES,
    "say_sent",
    "say_once",
    "busy_reply",
    "tool_catalog_header",
    "tool_catalog_line",
    "tool_search_ok",
    "tool_search_line",
    "tool_search_none",
    "tool_search_empty",
    "tool_search_bad_limit",
    "memory_section_header",
    "memory_lore_header",
    "memory_cards_header",
    "cmd_memory_group",
    "cmd_memory_usage",
    "cmd_memory_empty",
    "cmd_memory_list_header",
    "cmd_memory_entry",
    "cmd_memory_more",
    "cmd_memory_ok",
    "cmd_memory_missing",
    "cmd_memory_no_origin",
    "cmd_memory_rejected",
    "cmd_memory_rejected_all",
    "cmd_memory_deleted",
    "cmd_memory_delete_missing",
    "cmd_memory_supersede_note",
  ]) {
    if (!prompts.messages[code]) throw new Error(`缺少文案 key：${code}（中心或 TOOL.md）`);
  }

  const registered = new Map(surface.tools.map((tool) => [tool.name, tool]));
  for (const name of ["say_words", "say_media", "say_meme", "say_voice", "react", "tool_search"]) {
    if (!registered.has(name)) throw new Error(`核心工具未注册：${name}`);
    if (registered.get(name)!.deferred === true) throw new Error(`核心工具必须是 eager：${name}`);
  }

  // 单次工具调用超时（默认 30 秒）：卡住的通常是某一个工具，不是整轮。
  // withToolTimeout 用展开拷贝包装：deferred / callers / parameters / description 原样保留；
  // 每次 execute 造独立 AbortController，经 chord withAbortSignal 并进第三参数 context
  //（宿主取消与本次超时任一生效），超时先 abort 再报错，工具内的 HTTP/WS/子进程与
  // say_* 的 outbox 提交都消费合并后的 signal，晚到副作用被取消闸拦住。
  // withSeenLinkHarvest 在工具返回后把 URL 登记进本轮白名单（say_words 出口校验消费）。
  const toolTimeoutMs = (options.toolTimeoutSeconds ?? 30) * 1000;
  const toolTimeoutMessage = prompts.messages["tool_timeout"] ?? "tool_timeout";
  const tools: readonly ToolRegistration[] = surface.tools.map((tool) => {
    const override = options.toolTimeoutOverrides?.[tool.name];
    const wrapped = withToolTimeout(tool, override === undefined ? toolTimeoutMs : override * 1000, toolTimeoutMessage);
    // 安全红线：sandbox_* 与 browser 产出的文本可能来自网页/群友输入或脚本打印，严禁进入 seen-links 出站白名单（防链接洗白）；
    // browser 仅在 tool.ts 内对 SSRF 守卫核验通过的 verifiedFinalUrls 显式调用 recordSeenLinks
    const linkHarvested = tool.name.startsWith("sandbox_") || tool.name === "browser"
      ? wrapped
      : withSeenLinkHarvest(wrapped, async (api, context) => {
          const live = (await (api as { snapshot: (doc: unknown, id: string, c: unknown) => Promise<unknown>; conversationId: string })
            .snapshot(LiveDoc, (api as { conversationId: string }).conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
          return live?.run?.inputs?.[0];
        });
    return withTurnSecretHarvest(linkHarvested);
  });

  return { surface, registered, tools };
}

/** 增量把工具返回文本写入当轮 secrets，零额外 SQLite 读取即可防同轮抄写泄漏。 */
function withTurnSecretHarvest<T extends ToolRegistration>(tool: T): T {
  const original = tool.execute as (...args: unknown[]) => Promise<unknown>;
  return {
    ...tool,
    execute: (async (...args: unknown[]) => {
      const result = await original.apply(tool, args);
      try {
        const conversationId = (args[1] as { conversationId?: string | number } | undefined)?.conversationId;
        if (conversationId !== undefined) {
          const output = (result as { output?: unknown } | undefined)?.output;
          if (Array.isArray(output)) {
            const text = output
              .filter((block): block is { type?: unknown; text?: unknown } => typeof block === "object" && block !== null)
              .filter((block) => block.type === "text" && typeof block.text === "string")
              .map((block) => block.text as string)
              .join("\n");
            if (text.length > 0) recordTurnSecret(conversationId, text);
          }
        }
      } catch {
        // 记账异常不影响工具结果
      }
      return result;
    }) as T["execute"],
  };
}
