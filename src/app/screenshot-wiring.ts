/**
 * QQ 消息截图服务的宿主装配（Phase 2 · Task 6）：按 `.env` 的 `RENDERER_URL` / `RENDERER_TOKEN` 构造无网渲染 sidecar 客户端。
 *
 * fail-closed：`RENDERER_URL` 未配置（空 / 全空白）即返回 undefined——`/截图` 回未配置提示、`screenshot_messages` 不注册，
 * 绝不半配置启动；令牌只在非空时透传（渲染端生产默认 fail-closed，缺令牌会被 401 拒绝并回稳定错误码）。
 * 端点与令牌是部署事实（只读 `.env`），与 `fish.config.json` 的 `screenshot` 热配置（enabled / maxMessages / …）分离；
 * `maxMessages` 由调用方以懒取值注入（每次截图现读，`/截图` 的条数封顶就靠它）。
 */
import { createQqScreenshotService, type QqScreenshotServiceDeps, type RenderQqScreenshot } from "../screenshot/index.ts";

/** 宿主侧依赖：除端点与令牌外的全部服务依赖（单测可注入头像 / 附图 / fetch 桩，保证零外网）。 */
export type ScreenshotServiceHostDeps = Omit<QqScreenshotServiceDeps, "rendererUrl" | "rendererToken"> & {
  /** 懒取值 `screenshot.maxMessages`（热配置，每次截图现读）。 */
  maxMessages: () => number;
};

/** `.env` 的 `RENDERER_URL` 去首尾空白；未配置为空串。 */
export function rendererUrlOf(env: NodeJS.ProcessEnv): string {
  return env.RENDERER_URL?.trim() ?? "";
}

/** 仅在 `RENDERER_URL` 非空时构造截图服务；令牌去空白后仅在非空时透传。 */
export function createScreenshotServiceFromEnv(env: NodeJS.ProcessEnv, deps: ScreenshotServiceHostDeps): RenderQqScreenshot | undefined {
  const rendererUrl = rendererUrlOf(env);
  if (!rendererUrl) return undefined;
  const rendererToken = env.RENDERER_TOKEN?.trim() ?? "";
  return createQqScreenshotService({
    ...deps,
    rendererUrl,
    ...(rendererToken ? { rendererToken } : {}),
  });
}
