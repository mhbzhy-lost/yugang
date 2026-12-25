export type RendererErrorCode =
  | "screenshot_renderer_unauthorized"
  | "screenshot_renderer_payload_too_large"
  | "screenshot_renderer_busy"
  | "screenshot_renderer_timeout"
  | "screenshot_renderer_bad_request"
  | "screenshot_renderer_bad_content_type"
  | "screenshot_renderer_too_large"
  | "screenshot_renderer_not_png"
  | "screenshot_renderer_aborted"
  | "screenshot_renderer_unreachable"
  | "screenshot_renderer_failed";

export class RendererError extends Error {
  readonly code: RendererErrorCode;
  readonly status?: number;
  constructor(code: RendererErrorCode, message: string, status?: number) {
    super(message);
    this.name = "RendererError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export const RENDERER_STATUS_CODE: Record<number, RendererErrorCode> = {
  400: "screenshot_renderer_bad_request",
  401: "screenshot_renderer_unauthorized",
  403: "screenshot_renderer_unauthorized",
  413: "screenshot_renderer_payload_too_large",
  429: "screenshot_renderer_busy",
  504: "screenshot_renderer_timeout",
};
