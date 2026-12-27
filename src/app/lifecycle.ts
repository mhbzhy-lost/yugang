/**
 * 平台与进程生命周期：连接适配器、恢复会话与重启确认、打印启动横幅、停机冲刷、断连、关库与 SIGTERM 处理。
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { DATA_HOME } from "../paths.ts";
import { describeModel, SUBAGENT_DIALOGUE_ROLE_IDS, type GroupModelsOverride } from "../model/config.ts";
import type { Fish } from "../harness.ts";
import { baseChatKey, hasAnyMaster, type MasterMap, type PlatformId } from "../channel/address.ts";
import type { AdapterRegistry } from "../channel/registry.ts";
import type { createConfigLoader } from "../fish-config.ts";
import { ChatsDoc } from "../store.ts";
import { runGracefulShutdown } from "./shutdown.ts";
import { modelSelection } from "./state.ts";

export interface LifecycleDeps {
  getFish: () => Fish;
  ctx: Context;
  registry: AdapterRegistry;
  masters: MasterMap;
  chatKeys: Map<string, string>;
  mappingKeys: Map<string, string>;
  conversationFor: (chatKey: string) => Promise<Conversation>;
  drainLoop: () => Promise<void>;
  drawRemoteAbort: AbortController;
  fishConfig: ReturnType<typeof createConfigLoader>;
  config: {
    onebotUrl: string;
    modelConfig: Parameters<typeof describeModel>[0];
  };
  visionModel: { provider: string; modelId: string };
  visionFallbackModel?: { provider: string; modelId: string };
  drawerModel: { provider: string; modelId: string };
  /** 协议端连上后的非阻塞预热（群成员角色 / 头衔缓存）：只在 `connectAdapters` 的 `registry.startAll()` 之后触发，保证 OneBot 已连接；
   *  抛错 / 拒绝不影响启动（可选，缺省不预热）。 */
  readonly prewarmGroupMemberMeta?: () => void;
}

export interface Lifecycle {
  connectAdapters(): Promise<void>;
  restoreSessions(): Promise<void>;
  printBanner(): void;
  drainOnStop(): Promise<void>;
  closeAdapters(): Promise<void>;
  closeFish(): Promise<void>;
  installSignals(stop: () => Promise<void>): void;
}

export function createLifecycle(deps: LifecycleDeps): Lifecycle {
  const {
    getFish,
    ctx,
    registry,
    masters,
    chatKeys,
    mappingKeys,
    conversationFor,
    drainLoop,
    drawRemoteAbort,
    fishConfig,
    config,
    visionModel,
    visionFallbackModel,
    drawerModel,
  } = deps;

  /** 连接所有已注册平台，按逐平台连接态决定去留：无平台或全未连上则退出；部分掉线只报告不退出。 */
  async function connectAdapters(): Promise<void> {
    await registry.startAll();
    const adapters = registry.list();
    if (adapters.length === 0) {
      console.error("[鱼缸] 没有已启用的平台：QQ_ENABLED=false 且 WECHAT_ENABLED 未开 / 未登录，鱼没有可服务的平台");
      process.exit(1);
    }
    for (const adapter of adapters) {
      console.log(`[鱼缸] 启动连接态 ${adapter.platform} ${adapter.isConnected() ? "已连接" : "未连接"}`);
    }
    const alive = adapters.filter((adapter) => adapter.isConnected());
    if (alive.length === 0) {
      console.error("[鱼缸] 所有已启用平台都未连上，退出：");
      for (const adapter of adapters) printPlatformHints(adapter.platform);
      process.exit(1);
    }
    for (const adapter of adapters) {
      if (!adapter.isConnected()) {
        console.error(`[鱼缸] ⚠ ${adapter.platform} 未连上，其他平台照常服务：`);
        printPlatformHints(adapter.platform);
      }
    }
    // 群成员角色 / 头衔缓存预热（Task 5）：必须等协议端连上（startAll 之后）——此前放在 startEngage 里早于 connectAdapters 运行，
    // OneBot 未连接时整轮 get_group_member_list 根本没发出去（F-82e41f5f8d60）；非阻塞，任何失败由缓存层吞掉
    deps.prewarmGroupMemberMeta?.();
    if (!hasAnyMaster(masters)) {
      console.error("[鱼缸] 没设 MASTER_QQ / MASTER_WECHAT");
      console.error("  私聊会被当成陌生人");
    }
  }

  /** 逐平台的修复提示（连不上 / 未登录时打印，帮助定位是哪个平台的问题）。 */
  function printPlatformHints(platform: PlatformId): void {
    if (platform === "qq") {
      console.error(`  QQ：连不上 ${config.onebotUrl}`);
      console.error("    1. 协议端启动了吗");
      console.error("    2. 地址和 token 对吗");
      console.error("    3. 跑 npm run probe 看详情");
    } else if (platform === "wechat") {
      console.error("  微信：未登录 / botToken 失效（-14 会冷却 1 小时）");
      console.error("    1. npm run wechat status 看登录态");
      console.error("    2. npm run wechat login 重新登录后重启鱼");
    }
  }

  /** 启动恢复：群映射、历史重启文件清理、restart 通知、补发一次。 */
  async function restoreSessions(): Promise<void> {
    const fish = getFish();
    const known = await fish.harness.snapshot(ChatsDoc, ctx);
    for (const [chatKey, conversationId] of Object.entries(known?.chats ?? {})) {
      chatKeys.set(String(conversationId), baseChatKey(chatKey));
      mappingKeys.set(String(conversationId), chatKey);
    }
    for (const legacy of ["restart.marker", "restart.pending.json"]) {
      const legacyPath = join(DATA_HOME, legacy);
      if (existsSync(legacyPath)) {
        try { rmSync(legacyPath); } catch {}
        console.log(`[鱼缸] 已清理历史重启文件 ${legacy}`);
      }
    }
    const noticePath = join(DATA_HOME, "restart.notice.json");
    if (existsSync(noticePath)) {
      try {
        const notice = JSON.parse(readFileSync(noticePath, "utf8")) as { conversationId: string; key: string };
        const chatKey = chatKeys.get(notice.conversationId);
        if (chatKey) {
          const conv = await conversationFor(chatKey);
          await fish.enqueue(conv.id, {
            items: [fish.prompts.messages["restart_done"] ?? "重启完成"],
            at: Date.now(),
            key: `restart-done:${notice.conversationId}:${notice.key}`,
          });
          console.log(`[鱼缸] 重启确认已排队到 ${chatKey}`);
        } else {
          console.error(`[鱼缸] 重启通知找不到会话：${notice.conversationId}`);
        }
        rmSync(noticePath);
      } catch (error) {
        console.error("[鱼缸] 处理重启通知失败", error instanceof Error ? error.message : error);
        try { rmSync(noticePath); } catch {}
      }
    }
    await drainLoop();
  }

  /**
   * 分群模型覆盖的横幅摘要（models.byGroup）：每群一行，只列该群覆盖的角色与 provider/model（null = off），
   * 不碰凭据；没有配置任何分群覆盖时不占行。
   */
  function byGroupLines(): string[] {
    const role = (label: string, value: { providerId: string; modelId: string; thinkingLevel?: string } | null | undefined): string[] =>
      value === undefined
        ? []
        : [value === null ? `${label}=off` : `${label}=${value.providerId}/${value.modelId}${value.thinkingLevel ? `(thinking=${value.thinkingLevel})` : ""}`];
    const channel = (label: string, value: { provider: string; modelId: string } | null | undefined): string[] =>
      value === undefined ? [] : [value === null ? `${label}=off` : `${label}=${value.provider}/${value.modelId}`];
    return Object.entries(modelSelection.byGroup ?? {}).map(([groupKey, entry]: [string, GroupModelsOverride]) => {
      const roles = [
        ...role("main", entry.main),
        ...role("vision", entry.vision),
        ...role("vision_fallback", entry.visionFallback),
        ...role("drawer", entry.drawer),
        ...role("browser", entry.browser),
        ...SUBAGENT_DIALOGUE_ROLE_IDS.flatMap((subRole) => role(subRole, entry[subRole])),
        ...channel("image", entry.image),
        ...channel("wan_image", entry.wanImage),
      ];
      return `[鱼缸] 分群模型 byGroup[${groupKey}] ${roles.join("，")}`;
    });
  }

  /** 启动横幅：deploy 脚本等「已连接」这行判断存活。 */
  function printBanner(): void {
    const fish = getFish();
    const shown = describeModel(config.modelConfig);
    console.log(`[鱼缸] 已连接，模型 ${shown.provider}/${shown.model}，工具 ${fish.toolNames.join("、")}`);
    for (const adapter of registry.list()) {
      const account = adapter.selfId.length > 0 ? `（账号 ${adapter.selfId}）` : "";
      console.log(`[鱼缸] 平台 ${adapter.platform} ${adapter.isConnected() ? "已连接" : "未连接"}${account}`);
    }
    const remote = fishConfig().config.drawRemote;
    console.log(`[鱼缸] 视觉 ${visionModel.provider}/${visionModel.modelId}，兜底 ${visionFallbackModel ? `${visionFallbackModel.provider}/${visionFallbackModel.modelId}` : "无"}，画图规划 ${drawerModel.provider}/${drawerModel.modelId}，远程生图 ${remote.enabled ? `${remote.provider}/${remote.models[remote.provider]}` : "已关闭（drawRemote.enabled=false）"}`);
    for (const line of byGroupLines()) console.log(line);
    console.log(`[鱼缸] 凭据 ${shown.key}（${shown.keySource}）`);
  }

  /** 退出前中止在途异步远程生图并冲刷 outbox。 */
  async function drainOnStop(): Promise<void> {
    drawRemoteAbort.abort();
    try {
      const fish = getFish();
      const sent = await fish.drain();
      if (sent > 0) console.log(`[鱼缸] 退出前补发 ${sent} 条`);
    } catch {
      // 尽力而为
    }
  }

  /** 停机：按注册逆序停掉全部平台适配器。 */
  async function closeAdapters(): Promise<void> {
    await registry.stopAll();
  }

  async function closeFish(): Promise<void> {
    try {
      await getFish().close();
    } catch {
      // 尽力而为
    }
  }

  /** 优雅退出：SIGTERM 后跑 app.stop()（钩子失败以退出码 1 退出），15 秒兜底按停机超时强制退出（退出码 1）。 */
  function installSignals(stop: () => Promise<void>): void {
    let closing = false;
    process.on("SIGTERM", () => {
      if (closing) return;
      closing = true;
      console.log("[鱼缸] SIGTERM，冲刷后退出");
      void runGracefulShutdown(stop);
      setTimeout(() => process.exit(1), 15_000).unref?.();
    });
  }

  return {
    connectAdapters,
    restoreSessions,
    printBanner,
    drainOnStop,
    closeAdapters,
    closeFish,
    installSignals,
  };
}
