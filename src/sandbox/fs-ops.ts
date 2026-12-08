/**
 * 沙盒工作区内的安全文件操作：read / write / edit / grep。
 *
 * 零第三方依赖、零跨目录 import；所有路径均经 resolveWorkspacePath 校验，
 * 拒绝符号链接与二进制文件，grep 内置嵌套量词 ReDoS 拦截与扫描时间预算。
 */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import type {
  SandboxEditResult,
  SandboxGrepMatch,
  SandboxGrepResult,
  SandboxLimits,
  SandboxReadResult,
  SandboxWriteResult,
} from "./types.ts";
import {
  SandboxFsError,
  type SessionWorkspace,
  type WorkspaceManager,
  resolveWorkspacePath,
} from "./workspace.ts";

const MAX_READ_LINES = 400;
const MAX_GREP_PATTERN_LEN = 200;
const MAX_GREP_LINE_LEN = 4096;
const MAX_GREP_MATCH_TEXT_LEN = 300;
const MAX_GREP_FILE_BYTES = 512 * 1024;
const GREP_BUDGET_MS = 2000;

/**
 * 尽力检测高危 ReDoS 正则：
 *   1. 嵌套量词（如 (a+)+、(a*)*、([a-z]+)+）；
 *   2. 带量词的交替分组（如 (a|aa)+$、(a|a?)*）；
 *   3. 反向引用（\1..\9）或过多可选量词链（>6 个 ?）。
 */
export function hasNestedQuantifier(pattern: string): boolean {
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inClass = false;
  let optionalCount = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next && next >= "1" && next <= "9") return true;
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      if (pattern[i + 1] === "?") i++;
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1]!.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) continue;
      const next = pattern[i + 1];
      if (next === "*" || next === "+" || next === "{") {
        if (frame.hasQuantifier || frame.hasAlternation) return true;
        if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
      } else if (frame.hasQuantifier && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "?") {
      optionalCount += 1;
      if (optionalCount > 6) return true;
    }
    if ((ch === "*" || ch === "+" || ch === "{") && stack.length > 0) {
      stack[stack.length - 1]!.hasQuantifier = true;
    }
  }
  return false;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function atomicWriteFile(ws: SessionWorkspace, absPath: string, content: string, manager: WorkspaceManager): number {
  const parent = dirname(absPath);
  // 逐级建目录并对新目录对齐归属
  const relParent = relative(ws.dir, parent);
  if (relParent && relParent !== ".") {
    let cur = ws.dir;
    for (const seg of relParent.split(/[/\\]+/).filter(Boolean)) {
      cur = join(cur, seg);
      let existed = true;
      try {
        lstatSync(cur);
      } catch {
        existed = false;
      }
      if (!existed) {
        mkdirSync(cur, { mode: 0o700 });
        manager.alignOwnership(ws, cur);
      }
    }
  }

  const buf = Buffer.from(content, "utf8");
  const tmpPath = join(parent, `.sb-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
  try {
    writeFileSync(tmpPath, buf, { mode: 0o600 });
    manager.alignOwnership(ws, tmpPath);
    renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
  return buf.byteLength;
}

export function sandboxReadFile(
  wsDir: string,
  req: { path: string; startLine?: number; endLine?: number },
  limits: SandboxLimits,
): SandboxReadResult {
  const { absPath, relPath } = resolveWorkspacePath(wsDir, req.path, { allowMissing: false, allowDir: false });
  const maxFileBytes = Math.max(limits.maxScriptBytes * 8, 512 * 1024);
  if (lstatSync(absPath).size > maxFileBytes) {
    throw new SandboxFsError("quota_exceeded", `文件过大，超出读取上限（${maxFileBytes} 字节）`);
  }
  const raw = readFileSync(absPath);
  if (isBinaryBuffer(raw)) {
    throw new SandboxFsError("binary_file", `不支持读取二进制文件：${relPath}`);
  }

  const text = raw.toString("utf8");
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;

  const startLine = req.startLine === undefined ? 1 : Math.max(1, Math.trunc(req.startLine));
  const requestedEnd =
    req.endLine === undefined ? totalLines : Math.min(totalLines, Math.max(startLine, Math.trunc(req.endLine)));
  const cappedEnd = Math.min(requestedEnd, startLine + MAX_READ_LINES - 1);

  if (startLine > totalLines) {
    return { path: relPath, content: "", totalLines, startLine, endLine: totalLines, truncated: false };
  }

  const selected: string[] = [];
  let bytes = 0;
  let truncated = cappedEnd < requestedEnd;
  let actualEnd = startLine - 1;

  for (let i = startLine - 1; i < cappedEnd; i++) {
    const line = lines[i]!;
    const addBytes = Buffer.byteLength(line, "utf8") + (selected.length > 0 ? 1 : 0);
    if (selected.length > 0 && bytes + addBytes > limits.maxReadBytes) {
      truncated = true;
      break;
    }
    if (selected.length === 0 && addBytes > limits.maxReadBytes) {
      // 首行本身超长时按字节安全截断
      selected.push(Buffer.from(line, "utf8").subarray(0, limits.maxReadBytes).toString("utf8"));
      actualEnd = i + 1;
      truncated = true;
      break;
    }
    selected.push(line);
    bytes += addBytes;
    actualEnd = i + 1;
  }

  return {
    path: relPath,
    content: selected.join("\n"),
    totalLines,
    startLine,
    endLine: Math.max(startLine, actualEnd),
    truncated,
  };
}

export function sandboxWriteFile(
  ws: SessionWorkspace,
  req: { path: string; content: string },
  limits: SandboxLimits,
  manager: WorkspaceManager,
): SandboxWriteResult {
  if (typeof req.content !== "string") {
    throw new SandboxFsError("bad_path", "content 必须是字符串");
  }
  const nextBytes = Buffer.byteLength(req.content, "utf8");
  if (nextBytes > limits.maxScriptBytes) {
    throw new SandboxFsError("quota_exceeded", `单文件大小超过上限（${limits.maxScriptBytes} 字节）`);
  }
  const { absPath, relPath } = resolveWorkspacePath(ws.dir, req.path, { allowMissing: true, allowDir: false });
  manager.assertWriteQuota(ws.dir, absPath, nextBytes);
  const bytes = atomicWriteFile(ws, absPath, req.content, manager);
  return { path: relPath, bytes };
}

export function sandboxEditFile(
  ws: SessionWorkspace,
  req: { path: string; oldText: string; newText: string; replaceAll?: boolean },
  limits: SandboxLimits,
  manager: WorkspaceManager,
): SandboxEditResult {
  if (typeof req.oldText !== "string" || req.oldText.length === 0) {
    throw new SandboxFsError("bad_path", "oldText 必须是非空字符串");
  }
  if (typeof req.newText !== "string") {
    throw new SandboxFsError("bad_path", "newText 必须是字符串");
  }
  const { absPath, relPath } = resolveWorkspacePath(ws.dir, req.path, { allowMissing: false, allowDir: false });
  if (lstatSync(absPath).size > limits.maxScriptBytes) {
    throw new SandboxFsError("quota_exceeded", `文件过大，超出编辑上限（${limits.maxScriptBytes} 字节）`);
  }
  const raw = readFileSync(absPath);
  if (isBinaryBuffer(raw)) {
    throw new SandboxFsError("binary_file", `不支持编辑二进制文件：${relPath}`);
  }
  const original = raw.toString("utf8");
  const parts = original.split(req.oldText);
  const count = parts.length - 1;
  if (count === 0) {
    throw new SandboxFsError("edit_not_found", "未找到匹配的 oldText");
  }
  if (count > 1 && req.replaceAll !== true) {
    throw new SandboxFsError("edit_ambiguous", `oldText 匹配了 ${count} 处，请补充上下文或传 replaceAll: true`);
  }

  const updated = parts.join(req.newText);
  const nextBytes = Buffer.byteLength(updated, "utf8");
  if (nextBytes > limits.maxScriptBytes) {
    throw new SandboxFsError("quota_exceeded", `编辑后单文件大小超过上限（${limits.maxScriptBytes} 字节）`);
  }
  manager.assertWriteQuota(ws.dir, absPath, nextBytes);
  const bytes = atomicWriteFile(ws, absPath, updated, manager);
  return { path: relPath, replacements: count, bytes };
}

export function sandboxGrepFiles(
  wsDir: string,
  req: { pattern: string; path?: string; isRegex?: boolean; maxMatches?: number },
  _limits: SandboxLimits,
): SandboxGrepResult {
  if (typeof req.pattern !== "string" || req.pattern.length === 0 || req.pattern.length > MAX_GREP_PATTERN_LEN) {
    throw new SandboxFsError("bad_path", `pattern 长度必须在 1..${MAX_GREP_PATTERN_LEN} 之间`);
  }
  const maxMatches =
    req.maxMatches === undefined ? 30 : Math.max(1, Math.min(50, Math.trunc(req.maxMatches)));

  let matcher: (line: string) => boolean;
  if (req.isRegex) {
    if (hasNestedQuantifier(req.pattern)) {
      throw new SandboxFsError("invalid_regex", "正则表达式包含高危嵌套量词，已拒绝");
    }
    let re: RegExp;
    try {
      re = new RegExp(req.pattern);
    } catch {
      throw new SandboxFsError("invalid_regex", "正则表达式语法无效");
    }
    matcher = (line) => re.test(line);
  } else {
    const needle = req.pattern;
    matcher = (line) => line.includes(needle);
  }

  const startTarget =
    req.path === undefined || req.path.trim() === "" || req.path.trim() === "."
      ? { absPath: wsDir, relPath: "." }
      : resolveWorkspacePath(wsDir, req.path, { allowMissing: false, allowDir: true });

  const filesToScan: Array<{ absPath: string; relPath: string }> = [];
  const rootStat = lstatSync(startTarget.absPath);
  if (rootStat.isFile()) {
    filesToScan.push(startTarget);
  } else if (rootStat.isDirectory()) {
    const stack: Array<{ abs: string; rel: string }> = [{ abs: startTarget.absPath, rel: startTarget.relPath === "." ? "" : startTarget.relPath }];
    while (stack.length > 0 && filesToScan.length < 512) {
      const cur = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(cur.abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const nextAbs = join(cur.abs, entry.name);
        const nextRel = cur.rel ? posix.join(cur.rel, entry.name) : entry.name;
        if (entry.isDirectory()) {
          stack.push({ abs: nextAbs, rel: nextRel });
        } else if (entry.isFile()) {
          filesToScan.push({ absPath: nextAbs, relPath: nextRel });
        }
      }
    }
  }

  const matches: SandboxGrepMatch[] = [];
  let truncated = false;
  const deadline = Date.now() + GREP_BUDGET_MS;

  for (const file of filesToScan) {
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }
    let st;
    try {
      st = lstatSync(file.absPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_GREP_FILE_BYTES) continue;

    let raw: Buffer;
    try {
      raw = readFileSync(file.absPath);
    } catch {
      continue;
    }
    if (isBinaryBuffer(raw)) continue;

    const lines = raw.toString("utf8").split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      if ((idx & 63) === 0 && Date.now() > deadline) {
        truncated = true;
        break;
      }
      const line = lines[idx]!;
      const probe = line.length > MAX_GREP_LINE_LEN ? line.slice(0, MAX_GREP_LINE_LEN) : line;
      if (matcher(probe)) {
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        matches.push({
          path: file.relPath,
          line: idx + 1,
          text: probe.length > MAX_GREP_MATCH_TEXT_LEN ? probe.slice(0, MAX_GREP_MATCH_TEXT_LEN) : probe,
        });
      }
    }
    if (truncated) break;
  }

  return { matches, truncated };
}
