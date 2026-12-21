/**
 * 沙盒服务端与客户端共享协议类型。
 *
 * 注意：本文件运行在独立 sandbox sidecar 容器内，严禁 import 任何第三方包或
 * src/sandbox/ 目录以外的仓内模块。
 */

export interface SandboxLimits {
  readonly defaultTimeoutMs: number;
  readonly maxTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxScriptBytes: number;
  readonly maxFiles: number;
  readonly maxConcurrent: number;
  readonly maxWorkspaceBytes: number;
  /** 单文件二进制导入/导出上限；策略缺省 = min(maxWorkspaceBytes, 16 MiB)。 */
  readonly maxImportBytes: number;
  readonly maxWorkspaceFiles: number;
  readonly workspaceTtlMs: number;
  readonly maxSessions: number;
  readonly maxReadBytes: number;
}

export interface SandboxPolicy {
  readonly tools: Readonly<Record<string, string>>;
  readonly limits: SandboxLimits;
}

export interface SandboxFileInput {
  readonly name: string;
  readonly content: string;
}

export interface SandboxExecRequest {
  readonly sessionId: string;
  readonly command: string;
  readonly files?: readonly SandboxFileInput[];
  readonly timeoutMs?: number;
}

export interface SandboxExecResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly allowedTools: readonly string[];
}

export interface SandboxHealthResult {
  readonly ok: true;
  readonly tools: readonly string[];
  readonly limits: SandboxLimits;
}

export interface SandboxReadRequest {
  readonly sessionId: string;
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

export interface SandboxReadResult {
  readonly path: string;
  readonly content: string;
  readonly totalLines: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly truncated: boolean;
}

export interface SandboxWriteRequest {
  readonly sessionId: string;
  readonly path: string;
  readonly content: string;
}

export interface SandboxWriteResult {
  readonly path: string;
  readonly bytes: number;
}

/** 原生二进制流写入：data 为原始字节，不经 JSON/base64 膨胀。 */
export interface SandboxWriteBinaryRequest {
  readonly sessionId: string;
  readonly path: string;
  readonly data: Buffer;
}

export interface SandboxReadBinaryRequest {
  readonly sessionId: string;
  readonly path: string;
}

export interface SandboxReadBinaryResult {
  readonly path: string;
  readonly data: Buffer;
  readonly bytes: number;
}

export interface SandboxEditRequest {
  readonly sessionId: string;
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
  readonly replaceAll?: boolean;
}

export interface SandboxEditResult {
  readonly path: string;
  readonly replacements: number;
  readonly bytes: number;
}

export interface SandboxGrepRequest {
  readonly sessionId: string;
  readonly pattern: string;
  readonly path?: string;
  readonly isRegex?: boolean;
  readonly maxMatches?: number;
}

export interface SandboxGrepMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

export interface SandboxGrepResult {
  readonly matches: readonly SandboxGrepMatch[];
  readonly truncated: boolean;
}

/** 显式销毁会话：空闲会话连同工作区目录与 UID 槽位一并回收；运行中会话拒绝（session_busy）。 */
export interface SandboxDestroyRequest {
  readonly sessionId: string;
}

export interface SandboxDestroyResult {
  readonly sessionId: string;
  /** false 表示该 sessionId 当前不存在（从未创建或已销毁），幂等。 */
  readonly destroyed: boolean;
}
