/**
 * screenshot_messages —— 群聊消息截图直通工具（Phase 2 · Task 5）。
 *
 * 把 `ScreenshotRequest` 交给宿主注入的 `renderQqScreenshot`（`src/screenshot/index.ts` 的 createQqScreenshotService，
 * 与机械 `/截图` 命令共用同一实例与群级单飞锁），回执给出相对 MEDIA_ROOT 的 `ref`，由主鱼用 say_media 发出。
 * 入口三重 fail-closed：
 *  - 未注入 renderQqScreenshot（宿主未配 RENDERER_URL）→ factory 返回 undefined，工具不注册；
 *  - `screenshot.enabled === false` → 明确提示，不触达渲染服务；
 *  - 会话 chatKey 非 QQ 群聊（私聊 / 微信 / worker / 未知）→ 拒绝（静态隔离已让私聊看不到本工具，这里是第二道）。
 * 锚点白名单三层凭据任一命中即放行：本轮 `[m:…]` 注入窗口（trigger.quoteIds）→ 本群近期流水里出现过的 id
 * （recentMessageIdsOf，含群友引用过的鱼出站）→ 本轮经 recall_messages 查出的历史消息（recalledMessageIdsOf）；
 * 三者都不命中的 id 一律拒绝（没有 trigger 的旧调用形态同样 fail closed），杜绝越权引用任意消息；底层取材仍按同群协议校验；
 * 工具 `context.abortSignal` 原样透传到渲染服务（工具超时 / 宿主停机可取消在途渲染）。
 * 群级冷却 `screenshot.cooldownSeconds` 与机械 `/截图` 共用同一张模块级冷却表（src/screenshot/cooldown.ts）：非主人触发轮
 * 在冷却内直接回冷却提示、不触达渲染器；主人触发轮豁免（trigger.userId 对 config.master）。
 */
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { isGroupChatKey, isMasterUserOn, parseChatAddress, platformOfChatKey } from "../../channel/address.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { ScreenshotInFlightError } from "../../screenshot/index.ts";
import { sharedScreenshotCooldown } from "../../screenshot/cooldown.ts";
import { ScreenshotFetchError } from "../../screenshot/fetch-messages.ts";
import { ScreenshotRenderError } from "../../screenshot/client.ts";

interface ScreenshotMessagesArgs {
  count?: number;
  theme?: "light" | "dark";
  anchor_message_id?: string;
}

/** 不带 count 时默认截最近几条（与机械 /截图 命令无引用时一致）。 */
export const SCREENSHOT_TOOL_DEFAULT_COUNT = 5;
export const SCREENSHOT_TOOL_COUNT_HARD_MAX = 15;

const DEFAULT_CONFIG = { enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" as const };

/** `[m:123]` / `123` → `123`；其它形态原样返回（由窗口校验拒绝）。 */
function anchorIdOf(raw: string): string {
  return raw.trim().replace(/^\[m:/, "").replace(/\]$/, "").trim();
}

function errorCodeOf(err: unknown): string {
  if (err instanceof ScreenshotFetchError) return err.message;
  if (err instanceof ScreenshotRenderError) return err.code;
  return "screenshot_failed";
}

export function createScreenshotMessagesTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  // 宿主没配渲染服务就不注册（factory 返回 undefined 的既定约定）
  const render = deps.renderQqScreenshot;
  if (!render) return undefined;
  const messages = deps.prompts.messages;
  const cooldown = deps.screenshotCooldown ?? sharedScreenshotCooldown();

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<ScreenshotMessagesArgs>(manifest),
    execute: async (args, api, context) => {
      const config = deps.screenshotConfig?.() ?? DEFAULT_CONFIG;
      if (!config.enabled) throw new Error(messages["screenshot_messages_disabled"]);

      // 入口二次核验：只认 QQ 群聊（静态隔离之外的第二道闸）；chatKeyOf 缺失 / 未知一律 fail closed
      const chatKey = deps.chatKeyOf?.(String(api.conversationId));
      const platform = chatKey === undefined ? undefined : platformOfChatKey(chatKey);
      const address = chatKey === undefined ? undefined : parseChatAddress(chatKey);
      if (chatKey === undefined || platform !== "qq" || !isGroupChatKey(chatKey) || !address) {
        throw new Error(messages["screenshot_messages_group_only"]);
      }
      // 本轮触发者（锚点窗口校验与冷却豁免共用）：触发者身份未知按非主人处理（fail closed）
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as { run?: { inputs?: unknown[] } } | undefined;
      const round = live?.run?.inputs?.[0];
      const trigger = round !== undefined ? deps.triggerOf?.(round) : undefined;

      // 锚点白名单：本轮注入窗口 → 本群近期流水 → 本轮回溯查出的历史消息；没有 trigger（旧调用形态）无凭据可用，fail closed
      let anchorMessageId: string | undefined;
      if (args.anchor_message_id !== undefined && args.anchor_message_id.trim() !== "") {
        const id = anchorIdOf(args.anchor_message_id);
        const anchorAllowed =
          trigger !== undefined &&
          (trigger.quoteIds?.has(id) === true ||
            deps.recentMessageIdsOf?.(chatKey)?.has(id) === true ||
            deps.recalledMessageIdsOf?.(round)?.has(id) === true);
        if (!id || !anchorAllowed) {
          throw new Error(renderTemplate(messages["screenshot_messages_anchor_not_in_window"], { id }));
        }
        anchorMessageId = id;
      }
      // 群级冷却（与 /截图 共享同一张表）：主人触发轮豁免，且不占用群友的冷却窗口
      const isMaster = trigger?.userId !== undefined && isMasterUserOn(deps.master, "qq", trigger.userId);
      const remaining = isMaster ? 0 : cooldown.remainingSeconds(address.id, config.cooldownSeconds);
      if (remaining > 0) {
        throw new Error(renderTemplate(messages["screenshot_messages_cooldown"], { seconds: String(remaining) }));
      }

      const fallbackTheme = config.defaultTheme === "dark" ? "dark" : "light";
      const theme = args.theme === "dark" ? "dark" : args.theme === "light" ? "light" : fallbackTheme;
      const requested = Math.floor(Number(args.count ?? SCREENSHOT_TOOL_DEFAULT_COUNT));
      const count = Math.min(config.maxMessages, SCREENSHOT_TOOL_COUNT_HARD_MAX, Number.isFinite(requested) && requested >= 1 ? requested : 1);

      let result;
      try {
        result = await render({
          groupId: address.id,
          ...(anchorMessageId ? { anchorMessageId } : {}),
          count,
          theme,
          ...(deps.groupNameOf ? { groupName: deps.groupNameOf(chatKey) } : {}),
        }, context.abortSignal);
      } catch (err) {
        if (err instanceof ScreenshotInFlightError) throw new Error(messages["screenshot_messages_in_flight"]);
        throw new Error(renderTemplate(messages["screenshot_messages_failed"], { code: errorCodeOf(err) }));
      }
      if (!isMaster) cooldown.mark(address.id);

      const done = renderTemplate(messages["screenshot_messages_done"], { count: String(result.messageCount), ref: result.mediaRef });
      const text = result.truncated ? `${done}\n${messages["screenshot_messages_truncated"]}` : done;
      return { output: [{ type: "text", text }] };
    },
  });
}
