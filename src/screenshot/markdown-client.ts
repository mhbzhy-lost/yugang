/**
 * 无网渲染 sidecar Markdown 卡片客户端（`/coding` 直通助手 Task 1）：`POST ${RENDERER_URL}/render/markdown` → PNG 落盘。
 *
 *  - 复用 `client.ts` 的 `requestRenderPng` 核心：Bearer 鉴权、`redirect: "error"`、Content-Type 与 PNG 魔数逐层校验、
 *    原子落盘 `SCREENSHOTS_MEDIA_ROOT/<ts>-<rand>.png` 与 7 天 / 200 张滚动清理，失败一律抛 `ScreenshotRenderError`；
 *  - 缺省硬超时 25s（Markdown 卡片 680 × 10000 比消息截图更长，覆盖渲染端 18s 单次硬超时 + 排队余量）；
 *  - 响应体上限 16 MiB（1360 × 20000 的 2× DPR 卡片远大于 440 × 8000 的消息截图）；
 *  - payload 字段不做默认值改写，`theme` 缺省 `dark` 由渲染端 `validateMarkdownPayload` 归一。
 * `images` 的 key 必须是当前 coding 沙盒内的规范化相对路径（由 `extractInlineSandboxImages` 围栏 + 魔数核验后产出），
 * 值只允许 `data:image/(png|jpeg|webp|gif);base64,...`——渲染端会二次强校验。
 */
import { requestRenderPng, type RenderedPng, type RendererClientDeps } from "./client.ts";

export const MARKDOWN_RENDER_PATH = "/render/markdown";
export const MARKDOWN_RENDER_TIMEOUT_MS = 25_000;
export const MARKDOWN_RENDER_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

export interface MarkdownRenderPayload {
  readonly markdown: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly footer?: string;
  readonly theme?: "light" | "dark";
  /** 规范化相对路径 → `data:image/...;base64,...`（最多 8 张）。 */
  readonly images?: Readonly<Record<string, string>>;
}

/** 渲染 Markdown 代码卡片并把 PNG 原子落到截图目录；返回成品绝对路径与文件名（mediaRef 由上层拼 `screenshots/<fileName>`）。 */
export async function renderMarkdownPng(
  payload: MarkdownRenderPayload,
  deps: RendererClientDeps,
  signal?: AbortSignal,
): Promise<RenderedPng> {
  return requestRenderPng(
    { path: MARKDOWN_RENDER_PATH, timeoutMs: MARKDOWN_RENDER_TIMEOUT_MS, maxBytes: MARKDOWN_RENDER_RESPONSE_MAX_BYTES },
    payload,
    deps,
    signal,
  );
}
