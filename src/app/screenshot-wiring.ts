/**
 * QQ 消息截图服务的宿主装配（Phase 2 · Task 6）：按 `.env` 的 `RENDERER_URL` / `RENDERER_TOKEN` 构造无网渲染 sidecar 客户端。
 *
 * fail-closed：`RENDERER_URL` **或** `RENDERER_TOKEN` 任一未配置（空 / 全空白）即返回 undefined——`/截图` 回未配置提示、
 * `screenshot_messages` 不注册，绝不半配置启动。渲染端缺令牌时虽照常监听 `/health`（不再崩溃循环）但对渲染请求一律 401，
 * 宿主若在缺令牌时仍构造服务，每次截图只会白跑一趟拿到 401——所以缺令牌按「未配置」收敛，与缺 URL 同口径。
 * 端点与令牌是部署事实（只读 `.env`），与 `fish.config.json` 的 `screenshot` 热配置（enabled / maxMessages / …）分离；
 * `maxMessages` 由调用方以懒取值注入（每次截图现读，`/截图` 的条数封顶就靠它）。
 */
import { createQqScreenshotService, type QqScreenshotServiceDeps, type RenderQqScreenshot } from "../screenshot/index.ts";
import { renderMarkdownPng, type MarkdownRenderPayload } from "../screenshot/markdown-client.ts";

/** 宿主侧依赖：除端点与令牌外的全部服务依赖（单测可注入头像 / 附图 / fetch 桩，保证零外网）。 */
export type ScreenshotServiceHostDeps = Omit<QqScreenshotServiceDeps, "rendererUrl" | "rendererToken"> & {
  /** 懒取值 `screenshot.maxMessages`（热配置，每次截图现读）。 */
  maxMessages: () => number;
};

/** `.env` 的 `RENDERER_URL` 去首尾空白；未配置为空串。 */
export function rendererUrlOf(env: NodeJS.ProcessEnv): string {
  return env.RENDERER_URL?.trim() ?? "";
}

/** 仅在 `RENDERER_URL` 与 `RENDERER_TOKEN` 均非空时构造截图服务；两者都去空白后透传。 */
export function createScreenshotServiceFromEnv(env: NodeJS.ProcessEnv, deps: ScreenshotServiceHostDeps): RenderQqScreenshot | undefined {
  const rendererUrl = rendererUrlOf(env);
  const rendererToken = env.RENDERER_TOKEN?.trim() ?? "";
  if (!rendererUrl || !rendererToken) return undefined;
  return createQqScreenshotService({
    ...deps,
    rendererUrl,
    rendererToken,
  });
}

/** `/coding` Markdown 卡片渲染（宿主侧形状）：渲染 + 落盘当前会话截图目录，返回 outbox 用的媒体相对路径 `screenshots/<file>`。 */
export type MarkdownCardRenderer = (payload: MarkdownRenderPayload, chatKey: string, signal?: AbortSignal) => Promise<{ mediaRef: string }>;

/**
 * 仅在 `RENDERER_URL` 与 `RENDERER_TOKEN` 均非空时构造 Markdown 卡片渲染器；任一缺失返回 undefined——
 * `/coding` 据此降级为纯文本出站（绝不半配置启动、不白跑 401）。优先按 `screenshotsRootOf(chatKey)` 落盘本会话沙盒。
 */
export function createMarkdownCardRendererFromEnv(
  env: NodeJS.ProcessEnv,
  deps: { screenshotsRoot: string; screenshotsRootOf?: (chatKey: string) => string },
): MarkdownCardRenderer | undefined {
  const rendererUrl = rendererUrlOf(env);
  const rendererToken = env.RENDERER_TOKEN?.trim() ?? "";
  if (!rendererUrl || !rendererToken) return undefined;
  return async (payload, chatKey, signal) => {
    const screenshotsRoot = deps.screenshotsRootOf?.(chatKey) ?? deps.screenshotsRoot;
    const png = await renderMarkdownPng(payload, { rendererUrl, rendererToken, screenshotsRoot }, signal);
    return { mediaRef: `screenshots/${png.fileName}` };
  };
}
