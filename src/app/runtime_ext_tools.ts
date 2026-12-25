import type { Clock, Logger, ModelToolCall } from "../domain/ports.ts";
import type {
  BrowserSidecarPort,
  ComfyUiClientPort,
  HotlistClientPort,
  MemeStorePort,
  RemoteDrawClientPort,
  RendererClientPort,
  SlangStorePort,
} from "../domain/ports_ext.ts";
import type { HotConfigManager } from "./config_loader.ts";
import { NewsRunner } from "./news_runner.ts";
import type { OutboxDispatcher } from "./outbox_dispatcher.ts";
import type { LookSwitchStorePort } from "./recall_look_runner.ts";

export interface ExtToolAdapterSubset {
  readonly memeStore?: MemeStorePort;
  readonly slangStore?: SlangStorePort | null;
  readonly hotlistClient?: HotlistClientPort;
  readonly remoteDrawClient?: RemoteDrawClientPort | null;
  readonly rendererClient?: RendererClientPort | null;
  readonly browserClient?: BrowserSidecarPort | null;
  readonly comfyUiClient?: ComfyUiClientPort | null;
}

export async function dispatchExtSidecarOrMasterTool(
  call: ModelToolCall,
  ctx: { sessionKey: string; isMaster: boolean },
  deps: {
    adapters: ExtToolAdapterSubset;
    configManager: HotConfigManager;
    lookSwitch: LookSwitchStorePort;
    clock: Clock;
  },
): Promise<string | null> {
  const { adapters, configManager, lookSwitch, clock } = deps;
  if (call.name === "slang_lookup" && adapters.slangStore) {
    if (!configManager.getConfig().slang.enabled) {
      return JSON.stringify({ ok: false, code: "disabled", entries: [] });
    }
    return JSON.stringify({
      ok: true,
      entries: await adapters.slangStore.search(String(call.args.query ?? "")),
    });
  }
  if (call.name === "screenshot_messages" && adapters.rendererClient) {
    const img = await adapters.rendererClient.renderQqMessages({
      groupId: ctx.sessionKey,
      messages: Array.isArray(call.args.messages) ? call.args.messages : [],
    });
    return JSON.stringify({ ok: true, bytes: img.png.byteLength, truncated: img.truncated });
  }
  if (call.name === "draw_remote" && adapters.remoteDrawClient) {
    const drawCfg = configManager.getConfig().drawRemote;
    if (!drawCfg.enabled) return JSON.stringify({ ok: false, code: "disabled" });
    const res = await adapters.remoteDrawClient.generate({
      provider: drawCfg.provider,
      model: drawCfg.models[drawCfg.provider],
      prompt: String(call.args.prompt ?? ""),
    });
    return JSON.stringify({ ok: true, mime: res.mime, bytes: res.imageBytes.byteLength });
  }
  if (call.name === "browser" && adapters.browserClient) {
    const runId = String(call.args.runId ?? `run-${clock.nowMs()}`);
    const action = String(call.args.action ?? "read") as "read" | "tabs" | "snapshot";
    const out = await adapters.browserClient.action({ runId, action, step: 0, params: {} });
    return JSON.stringify({ ok: true, result: out });
  }
  if (call.name === "dispatch_meme_ingest" && adapters.memeStore) {
    const stats = await adapters.memeStore.getStats();
    return JSON.stringify({ ok: true, queued: true, ...stats });
  }
  if (call.name === "vision_toggle") {
    if (!ctx.isMaster) return JSON.stringify({ ok: false, code: "master_only" });
    const enabled = Boolean(call.args.enabled);
    await lookSwitch.setEnabled(enabled);
    return JSON.stringify({ ok: true, enabled });
  }
  if (call.name === "memory_write") {
    if (!ctx.isMaster) return JSON.stringify({ ok: false, code: "master_only" });
    return JSON.stringify({ ok: true, content: String(call.args.content ?? "").slice(0, 200) });
  }
  if (call.name === "compact_session") {
    if (!ctx.isMaster) return JSON.stringify({ ok: false, code: "master_only" });
    return JSON.stringify({ ok: true, scheduled: true, sessionKey: ctx.sessionKey });
  }
  if (call.name === "draw_direct") {
    if (!ctx.isMaster) return JSON.stringify({ ok: false, code: "master_only" });
    if (!adapters.comfyUiClient) return JSON.stringify({ ok: false, code: "service_unconfigured" });
    return JSON.stringify({ ok: true, accepted: true, prompt: String(call.args.prompt ?? "") });
  }
  return null;
}

export async function runExtDailyNews(deps: {
  adapters: ExtToolAdapterSubset;
  configManager: HotConfigManager;
  outbox: OutboxDispatcher;
  clock: Clock;
  logger: Logger;
}): Promise<void> {
  const newsCfg = deps.configManager.getConfig().news;
  if (!deps.adapters.hotlistClient || !newsCfg.targetGroup.trim()) return;
  const runner = new NewsRunner({
    hotlist: deps.adapters.hotlistClient,
    outbox: deps.outbox,
    clock: deps.clock,
    logger: deps.logger,
    getConfig: () => deps.configManager.getConfig().news,
    writer: {
      writeSections: async ({ topics }) =>
        topics.map((t) => ({
          topic: t.topic,
          items: t.items.slice(0, t.maxOutput).map((item) => ({
            summary: [...item.title].slice(0, 56).join(""),
            sourceRef: item.ref,
          })),
        })),
    },
  });
  const res = await runner.runDailyBroadcast();
  deps.logger.info(
    `每日新闻槽位已执行（目标群 ${newsCfg.targetGroup}，enqueued=${res.enqueuedCount}）`,
  );
}

export async function runExtSlangSync(deps: {
  adapters: ExtToolAdapterSubset;
  configManager: HotConfigManager;
  clock: Clock;
  logger: Logger;
}): Promise<void> {
  const slangCfg = deps.configManager.getConfig().slang;
  if (!slangCfg.enabled || !deps.adapters.slangStore || !deps.adapters.hotlistClient) return;
  const nowMs = deps.clock.nowMs();
  let saved = 0;
  for (const source of slangCfg.hotlistSources.slice(0, 3)) {
    try {
      const items = await deps.adapters.hotlistClient.fetchSource(source, slangCfg.maxMissPerSync);
      for (const item of items.slice(0, 5)) {
        await deps.adapters.slangStore.upsert({
          id: `${source}:${item.ref}`,
          term: item.title.slice(0, 40),
          meaning: (item.summary ?? item.title).slice(0, 200),
          updatedAtMs: nowMs,
          tags: [source],
        });
        saved += 1;
      }
    } catch (err) {
      deps.logger.warn(
        `梗百科源 ${source} 同步失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  deps.logger.info(`梗百科定时同步槽位已执行（saved=${saved}）`);
}
