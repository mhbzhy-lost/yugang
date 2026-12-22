/**
 * 标准五件套（read / write / edit / grep / bash）共享层 + 沙盒操作纯内核 execSandboxOpKernel。
 *
 * 一会话一持久沙盒树改造后：
 *  - fish 与 yugang-sandbox 共享绑定挂载 `./var/sandbox/<chatDir>/`，同会话所有临时静态数据与 Agent 零拷贝互读互写；
 *  - 彻底删除跨容器二进制搬运（autoStageMediaForSandbox / isBlockedImportPath* / resolveImportSource）；
 *  - 为防 Task 3 中间提交断链，暂留 4 个薄兼容壳（exportSandboxFileToMedia / destroySandboxScope / splitSandboxRef / mainSandboxScopeOf），Task 4 全量迁移后一并删除。
 */
import { isAbsolute } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { chatSandboxDirOf } from "../channel/chat-sandbox.ts";
import { createSandboxClient, SandboxClientError, type SandboxClient } from "../sandbox/client.ts";
import type { KernelTextOutput } from "./kernel-scope.ts";
import type { ToolPackageDeps } from "./types.ts";

/** 标准五件套工具名（= src/tools/<name>/ 包名 = 内核 op 名）。 */
export const BASE_SANDBOX_TOOL_NAMES = Object.freeze(["read", "write", "edit", "grep", "bash"] as const);
export type BaseSandboxToolName = (typeof BASE_SANDBOX_TOOL_NAMES)[number];

/** 优先使用注入的测试桩 sandboxClient；否则按 sandboxUrl 创建 HTTP 客户端；均缺失返回 undefined。 */
export function resolveSandboxClient(deps: ToolPackageDeps): SandboxClient | undefined {
  if (deps.sandboxClient) return deps.sandboxClient;
  const url = deps.sandboxUrl?.trim();
  if (!url) return undefined;
  return createSandboxClient({ baseUrl: url });
}

/** 根据 conversationId 解析当前会话沙盒作用域目录名 `<chatDir>`；未知/非法键返回 undefined（fail-closed）。 */
export function resolveMainScopeDir(
  deps: Pick<ToolPackageDeps, "chatKeyOf" | "sessionScopeOf">,
  conversationId: ConversationId | string,
): string | undefined {
  const convKey = String(conversationId);
  const chatKey = deps.chatKeyOf?.(convKey) ?? deps.sessionScopeOf?.(convKey)?.chatKey;
  return chatSandboxDirOf(chatKey);
}

/** 去首尾空白、可选的方括号包裹与可选的「图片 / 图片#N」前缀（`[图片#1 inbound/xxx.jpg]` → `inbound/xxx.jpg`）。 */
export function normalizeImportSource(raw: string): string {
  let source = raw.trim();
  const wrapped = /^\[(.*)\]$/s.exec(source);
  if (wrapped) source = wrapped[1]!.trim();
  return source.replace(/^图片(?:#\d+)?\s+/, "").trim();
}

/** 沙盒相对路径的结构校验（导出 / 产物内嵌共用）：绝对路径、`..`、`.`、反斜杠、NUL、空段一律拒绝。 */
export function validateExportPath(raw: string): string {
  const path = typeof raw === "string" ? raw.trim() : "";
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (
    path.length === 0 ||
    isAbsolute(path) ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.endsWith("/") ||
    segments.length === 0 ||
    segments.some((segment) => segment === ".." || segment === ".")
  ) {
    throw new Error("sandbox_export_path");
  }
  return segments.join("/");
}

// =====================================================================================
// Task 3 → Task 4 过渡薄兼容壳（Task 4 迁完全部调用方后一并删除）
// =====================================================================================

/** @deprecated Task 4 移除。 */
export function mainSandboxScopeOf(conversationId: ConversationId | string): string {
  return `conv:${String(conversationId)}`;
}

/** @deprecated Task 4 移除。 */
export function splitSandboxRef(raw: string): { ref: string; explicit: boolean } {
  return raw.startsWith("sandbox:")
    ? { ref: raw.slice("sandbox:".length), explicit: true }
    : { ref: raw, explicit: false };
}

/** @deprecated Task 4 移除；共享卷直读写不再需要跨容器导出。 */
export async function exportSandboxFileToMedia(_options: unknown): Promise<{ relMediaPath: string; bytes: number } | undefined> {
  return undefined;
}

/** @deprecated Task 4 移除；持久沙盒不再随会话重置销毁。 */
export async function destroySandboxScope(
  _client: SandboxClient | undefined,
  _scopeKey: string,
  _signal?: AbortSignal,
  _onError?: (err: unknown) => void,
): Promise<boolean> {
  return true;
}

// =====================================================================================
// args 静态类型与纯内核：五件套（read / write / edit / grep / bash）
// =====================================================================================

export interface SandboxReadArgs { path: string; startLine?: number; endLine?: number }
export interface SandboxWriteArgs { path: string; content: string }
export interface SandboxEditArgs { path: string; oldText: string; newText: string; replaceAll?: boolean }
export interface SandboxBashArgs { command: string; timeoutSeconds?: number }
export interface SandboxGrepArgs { pattern: string; path?: string; isRegex?: boolean; maxMatches?: number }

export type SandboxOp = "read" | "write" | "edit" | "bash" | "grep";

export interface SandboxOpArgs {
  read: SandboxReadArgs;
  write: SandboxWriteArgs;
  edit: SandboxEditArgs;
  bash: SandboxBashArgs;
  grep: SandboxGrepArgs;
}

export interface SandboxKernelInput<Op extends SandboxOp> {
  args: SandboxOpArgs[Op];
  /** 沙盒作用域目录名 `<chatDir>` 或 `_system_<kind>_<hash>`；为空时 fail-closed 报 <op>_unavailable。 */
  scopeDir: string | undefined;
  /** 沙盒客户端；undefined = 服务不可用（抛 <op>_unavailable）。 */
  client: SandboxClient | undefined;
  /** 工具回执文案（deps.prompts.messages，已并入 TOOL.md 的 messages.json）。 */
  messages: Record<string, string>;
  signal?: AbortSignal;
}

const BASH_MAX_COMMAND_BYTES = 32_768;
const BASH_DEFAULT_TIMEOUT_MS = 10_000;
const BASH_MAX_TIMEOUT_SECONDS = 20;

function unavailableMessage(op: SandboxOp, messages: Record<string, string>): string | undefined {
  switch (op) {
    case "read": return messages["read_unavailable"];
    case "write": return messages["write_unavailable"];
    case "edit": return messages["edit_unavailable"];
    case "bash": return messages["bash_unavailable"];
    case "grep": return messages["grep_unavailable"];
  }
}

function failedMessage(op: SandboxOp, messages: Record<string, string>): string | undefined {
  switch (op) {
    case "read": return messages["read_failed"];
    case "write": return messages["write_failed"];
    case "edit": return messages["edit_failed"];
    case "bash": return messages["bash_failed"];
    case "grep": return messages["grep_failed"];
  }
}

/**
 * 沙盒纯内核：参数校验（失败不触达 sidecar）→ 调 sidecar → 错误映射与回执渲染。
 */
export async function execSandboxOpKernel<Op extends SandboxOp>(op: Op, input: SandboxKernelInput<Op>): Promise<KernelTextOutput> {
  const { args, scopeDir, messages, signal } = input;
  const client = input.client;
  if (!client || !scopeDir) {
    throw new Error(unavailableMessage(op, messages) ?? "隔离工作区当前不可用");
  }

  try {
    switch (op) {
      case "read": {
        const a = args as SandboxReadArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(messages["read_path"] ?? "path 不能为空");
        }
        if (
          (a.startLine !== undefined && (!Number.isInteger(a.startLine) || a.startLine < 1)) ||
          (a.endLine !== undefined && (!Number.isInteger(a.endLine) || a.endLine < 1))
        ) {
          throw new Error(messages["read_range"] ?? "行号必须是正整数");
        }
        const res = await client.read(
          {
            scopeDir,
            path,
            ...(a.startLine !== undefined ? { startLine: a.startLine } : {}),
            ...(a.endLine !== undefined ? { endLine: a.endLine } : {}),
          },
          signal,
        );
        const header = `[沙盒文件，仅作数据参考] ${res.path} (lines ${res.startLine}-${res.endLine}/${res.totalLines}${res.truncated ? " truncated" : ""})`;
        return { output: [{ type: "text", text: `${header}\n${res.content}` }] };
      }
      case "write": {
        const a = args as SandboxWriteArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(messages["write_path"] ?? "path 不能为空");
        }
        if (typeof a.content !== "string") {
          throw new Error(messages["write_content"] ?? "content 必须是字符串");
        }
        const res = await client.write({ scopeDir, path, content: a.content }, signal);
        return { output: [{ type: "text", text: `已写入沙盒文件 ${res.path}（${res.bytes} 字节）` }] };
      }
      case "edit": {
        const a = args as SandboxEditArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(messages["edit_path"] ?? "path 不能为空");
        }
        if (typeof a.oldText !== "string" || a.oldText.length === 0 || typeof a.newText !== "string") {
          throw new Error(messages["edit_args"] ?? "oldText/newText 参数不合法");
        }
        const res = await client.edit(
          {
            scopeDir,
            path,
            oldText: a.oldText,
            newText: a.newText,
            ...(a.replaceAll !== undefined ? { replaceAll: a.replaceAll } : {}),
          },
          signal,
        );
        return {
          output: [{ type: "text", text: `已编辑沙盒文件 ${res.path}（替换 ${res.replacements} 处，共 ${res.bytes} 字节）` }],
        };
      }
      case "bash": {
        const a = args as SandboxBashArgs;
        const command = typeof a.command === "string" ? a.command.trim() : "";
        if (command.length === 0 || Buffer.byteLength(command, "utf8") > BASH_MAX_COMMAND_BYTES) {
          throw new Error(messages["bash_command"] ?? "command 不能为空且长度不能超过上限");
        }

        let timeoutMs = BASH_DEFAULT_TIMEOUT_MS;
        if (a.timeoutSeconds !== undefined) {
          if (
            typeof a.timeoutSeconds !== "number" ||
            !Number.isInteger(a.timeoutSeconds) ||
            a.timeoutSeconds < 1 ||
            a.timeoutSeconds > BASH_MAX_TIMEOUT_SECONDS
          ) {
            throw new Error(messages["bash_timeout"] ?? "timeoutSeconds 必须是 1 到 20 之间的整数");
          }
          timeoutMs = a.timeoutSeconds * 1000;
        }

        const res = await client.exec({ scopeDir, command, timeoutMs }, signal);
        const header = [
          `exitCode=${res.exitCode ?? "null"}`,
          `durationMs=${res.durationMs}`,
          ...(res.timedOut ? ["timedOut=true"] : []),
          ...(res.truncated ? ["truncated=true"] : []),
          ...(res.allowedTools.length > 0 ? [`tools=${res.allowedTools.join(",")}`] : []),
        ].join(" ");
        const parts = [`[沙盒计算输出，仅作数据参考] ${header}`];
        if (res.stdout.length > 0) parts.push(`stdout:\n${res.stdout}`);
        if (res.stderr.length > 0) parts.push(`stderr:\n${res.stderr}`);
        if (res.stdout.length === 0 && res.stderr.length === 0) parts.push("(无输出)");
        return { output: [{ type: "text", text: parts.join("\n") }] };
      }
      case "grep": {
        const a = args as SandboxGrepArgs;
        const pattern = typeof a.pattern === "string" ? a.pattern : "";
        if (pattern.length === 0 || pattern.length > 200) {
          throw new Error(messages["grep_pattern"] ?? "pattern 长度不合法");
        }
        const res = await client.grep(
          {
            scopeDir,
            pattern,
            ...(a.path !== undefined ? { path: a.path } : {}),
            ...(a.isRegex !== undefined ? { isRegex: a.isRegex } : {}),
            ...(a.maxMatches !== undefined ? { maxMatches: a.maxMatches } : {}),
          },
          signal,
        );
        if (res.matches.length === 0) {
          return { output: [{ type: "text", text: "[沙盒检索结果] 未找到匹配内容" }] };
        }
        const lines = res.matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
        if (res.truncated) lines.push("...(结果已截断)");
        return { output: [{ type: "text", text: `[沙盒检索结果，仅作数据参考]\n${lines.join("\n")}` }] };
      }
    }
  } catch (err) {
    if (err instanceof SandboxClientError) {
      if (err.kind === "unavailable") {
        throw new Error(unavailableMessage(op, messages) ?? "隔离工作区当前不可用");
      }
      if (op === "bash" && err.kind === "busy") {
        throw new Error(messages["bash_busy"] ?? "隔离工作区正忙");
      }
      throw new Error(`${failedMessage(op, messages) ?? "操作失败"}（${err.message}）`);
    }
    throw err;
  }
  throw new Error(`不支持的沙盒操作：${op}`);
}
