/**
 * sandbox_* 工具组共享辅助：会话匿名哈希派生与客户端解析。
 */
import { createHash } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createSandboxClient, type SandboxClient } from "../sandbox/client.ts";
import type { ToolPackageDeps } from "./types.ts";

/**
 * 宿主侧对 sandbox_import / sandbox_export 单文件大小的安全封顶（硬上限，防宿主 OOM）。
 * 与 src/sandbox/policy.ts 的 maxWorkspaceBytes 硬上限 64 MiB 对齐：单文件上限的事实源是 sidecar 的
 * `limits.maxImportBytes`（缺省 16 MiB，可配到 64 MiB），宿主不再重复硬编码一个更小的值。
 */
export const SANDBOX_MAX_TRANSFER_BYTES = 64 * 1024 * 1024;

/** 由 conversationId 派生匿名 32 位小写十六进制 sessionId，不向 sidecar 暴露原始群号/QQ 号。 */
export function sandboxSessionIdOf(conversationId: ConversationId | string): string {
  return createHash("sha256").update(String(conversationId)).digest("hex").slice(0, 32);
}

/** 优先使用注入的测试桩 sandboxClient；否则按 sandboxUrl 创建 HTTP 客户端；均缺失返回 undefined。 */
export function resolveSandboxClient(deps: ToolPackageDeps): SandboxClient | undefined {
  if (deps.sandboxClient) return deps.sandboxClient;
  const url = deps.sandboxUrl?.trim();
  if (!url) return undefined;
  return createSandboxClient({ baseUrl: url });
}
