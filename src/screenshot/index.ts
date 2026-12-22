/**
 * QQ 群聊消息截图服务门面（Phase 2 · Task 3）：取材（fetch-messages）→ 渲染落盘（client）的唯一编排入口。
 *
 * 「机械 `/截图` 命令」与「主鱼群聊工具 `screenshot_messages`」两个入口共用**同一个** `createQqScreenshotService`
 * 实例（宿主在 runtime 装配一次、两处注入），群级单飞锁在模块级维护——即便被意外装配两次也不会让同一群并发渲染
 * （渲染 sidecar 单飞 + 最大排队 4，同群双发只会白排队）。
 *
 * 产物 `mediaRef` 为相对 MEDIA_ROOT 的字符串（`screenshots/<ts>-<rand>.png`），直接喂 `OutboundPayload.media` /
 * `say_media(ref)`；本模块绝不调用 emit / outbox，由各入口决定怎么发。
 */
import { AVATARS_MEDIA_ROOT, SCREENSHOTS_MEDIA_ROOT } from "../paths.ts";
import { loadAvatarDataUrl } from "./avatar-cache.ts";
import { SCREENSHOT_MEDIA_REF_DIR, renderQqMessagesPng } from "./client.ts";
import {
  MEMBER_META_TTL_MS,
  SCREENSHOT_HARD_MAX_MESSAGES,
  ScreenshotFetchError,
  buildScreenshotPayload,
  clampCount,
  createMemberMetaCache,
  requireGroupId,
  type FetchMessagesDeps,
  type ImageShrinker,
  type MediaDownloader,
  type RenderTheme,
  type ScreenshotOneBot,
} from "./fetch-messages.ts";

export interface ScreenshotRequest {
  groupId: string;
  /** 定位锚点（引用回复的目标消息）：给 count=1 时只截这条；count>1 时从锚点向后连续截。 */
  anchorMessageId?: string;
  /** 需要剔除的消息（通常是 `/截图` 命令自身）。 */
  excludeMessageId?: string;
  /** 向上夹紧到 1..maxMessages。 */
  count: number;
  theme: RenderTheme;
  /** 顶栏群名（可选；缺省由取材层从锚点 group_name 补）。 */
  groupName?: string;
}

export interface ScreenshotResult {
  absPath: string;
  /** 相对 MEDIA_ROOT 的路径字符串：`screenshots/<ts>-<rand>.png`。 */
  mediaRef: string;
  messageCount: number;
  /** 渲染端标注内容超 8000px 已截断。 */
  truncated: boolean;
}

/** 同一群已有一次截图在途（命令与工具共用同一把锁）。 */
export class ScreenshotInFlightError extends Error {
  readonly code = "screenshot_in_flight";
  constructor(message = "screenshot_in_flight") {
    super(message);
    this.name = "ScreenshotInFlightError";
  }
}

export interface QqScreenshotServiceDeps {
  onebot: ScreenshotOneBot;
  /** 未配置（空串 / undefined）时宿主不应构造本服务（工具 factory 返回 undefined、命令静默）。 */
  rendererUrl: string;
  rendererToken?: string;
  screenshotsRoot?: string;
  /** 按群号现解析本会话截图目录（`<sandboxRoot>/<chatDir>/screenshots`）；优先于静态 screenshotsRoot。 */
  screenshotsRootOf?: (groupId: string) => string;
  avatarsRoot?: string;
  /** `screenshot.maxMessages`（缺省 12）；宿主传懒取值以跟随热配置（每次截图现读）。 */
  maxMessages?: number | (() => number);
  fetch?: typeof fetch;
  now?: () => number;
  loadAvatar?: FetchMessagesDeps["loadAvatar"];
  downloadMedia?: MediaDownloader;
  shrinkImage?: ImageShrinker;
  prefetchBudgetMs?: number;
  renderTimeoutMs?: number;
}

/** 两入口共用的服务函数形状（透传外层工具 / 命令 signal）。 */
export type RenderQqScreenshot = (req: ScreenshotRequest, signal?: AbortSignal) => Promise<ScreenshotResult>;

export const SCREENSHOT_DEFAULT_MAX_MESSAGES = 12;

// 模块级而非实例级：单飞锁必须跨入口共享，装配两次也不能让同一群并发渲染。
const inFlightByGroup = new Set<string>();

/** 单测隔离用：清空单飞锁（正常业务路径永远不需要调用）。 */
export function resetScreenshotInFlightForTest(): void {
  inFlightByGroup.clear();
}

/** 当前在途的群（只读快照；诊断 / 单测用）。 */
export function screenshotInFlightGroups(): readonly string[] {
  return [...inFlightByGroup];
}

export function createQqScreenshotService(deps: QqScreenshotServiceDeps): RenderQqScreenshot {
  const now = deps.now ?? Date.now;
  const maxMessagesDep = deps.maxMessages;
  const maxMessagesOf: () => number =
    typeof maxMessagesDep === "function" ? maxMessagesDep : () => maxMessagesDep ?? SCREENSHOT_DEFAULT_MAX_MESSAGES;
  const screenshotsRoot = deps.screenshotsRoot ?? SCREENSHOTS_MEDIA_ROOT;
  const avatarsRoot = deps.avatarsRoot ?? AVATARS_MEDIA_ROOT;
  const loadAvatar: FetchMessagesDeps["loadAvatar"] = deps.loadAvatar
    ?? ((userId, signal) => loadAvatarDataUrl(userId, { avatarRoot: avatarsRoot }, signal));
  const fetchDeps: FetchMessagesDeps = {
    onebot: deps.onebot,
    members: createMemberMetaCache(deps.onebot, MEMBER_META_TTL_MS, now),
    loadAvatar,
    ...(deps.downloadMedia ? { downloadMedia: deps.downloadMedia } : {}),
    ...(deps.shrinkImage ? { shrinkImage: deps.shrinkImage } : {}),
    now,
    ...(deps.prefetchBudgetMs !== undefined ? { prefetchBudgetMs: deps.prefetchBudgetMs } : {}),
  };

  return async (req, signal) => {
    // 群号先校验再上锁：非法群号不占用锁位；锁在任何 await 之前同步持有，第二次同群调用立即拒绝。
    const groupId = requireGroupId(req.groupId);
    if (inFlightByGroup.has(groupId)) throw new ScreenshotInFlightError();
    inFlightByGroup.add(groupId);
    try {
      const theme: RenderTheme = req.theme === "dark" ? "dark" : "light";
      // 条数上限每次现读：宿主注入懒取值时，/截图 的封顶随 screenshot.maxMessages 热配置走；
      // 热配置再高也不得超过渲染端硬上限 15（与 /截图 的 SCREENSHOT_COUNT_MAX 同口径）
      const maxMessages = clampCount(maxMessagesOf(), SCREENSHOT_HARD_MAX_MESSAGES);
      const payload = await buildScreenshotPayload({
        groupId,
        ...(req.anchorMessageId ? { anchorMessageId: req.anchorMessageId } : {}),
        ...(req.excludeMessageId ? { excludeMessageId: req.excludeMessageId } : {}),
        count: clampCount(req.count, maxMessages),
        theme,
        ...(req.groupName ? { groupName: req.groupName } : {}),
      }, fetchDeps, signal);
      const targetScreenshotsRoot = deps.screenshotsRootOf?.(groupId) ?? screenshotsRoot;
      const rendered = await renderQqMessagesPng(payload, {
        rendererUrl: deps.rendererUrl,
        ...(deps.rendererToken ? { rendererToken: deps.rendererToken } : {}),
        screenshotsRoot: targetScreenshotsRoot,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        now,
        ...(deps.renderTimeoutMs !== undefined ? { timeoutMs: deps.renderTimeoutMs } : {}),
      }, signal);
      return {
        absPath: rendered.absPath,
        mediaRef: `${SCREENSHOT_MEDIA_REF_DIR}/${rendered.fileName}`,
        messageCount: payload.messages.length,
        truncated: rendered.truncated,
      };
    } finally {
      inFlightByGroup.delete(groupId);
    }
  };
}

export { ScreenshotFetchError };
