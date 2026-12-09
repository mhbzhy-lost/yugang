/**
 * 沙盒工作区内的安全文件操作：read / write / edit / grep，以及原生二进制 read-binary / write-binary。
 *
 * 零第三方依赖、零跨目录 import；所有路径均经 resolveWorkspacePath 校验，
 * 拒绝符号链接与二进制文件（文本端点），grep 内置嵌套量词 ReDoS 拦截与扫描时间预算；
 * 二进制端点以原始 Buffer 读写并受单文件 maxImportBytes 与工作区总配额双重封顶。
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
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
  SandboxReadBinaryResult,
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
const BINARY_READ_CHUNK_BYTES = 64 * 1024;

/** 单文件二进制导入/导出上限：策略未声明 maxImportBytes（存量 config.json / 旧夹具）时回退 min(maxWorkspaceBytes, 16 MiB)。 */
export function resolveMaxImportBytes(limits: SandboxLimits): number {
  return limits.maxImportBytes ?? Math.min(limits.maxWorkspaceBytes, 16_777_216);
}

/** tmpfs 写满（ENOSPC）或超出磁盘配额（EDQUOT）：属可预期配额错误，不得冒泡为 500。 */
function isStorageExhaustedError(err: unknown): boolean {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return code === "ENOSPC" || code === "EDQUOT";
}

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

/** 原子写：临时文件 + rename；data 为最终字节内容（文本由调用方先转 Buffer）。 */
function atomicWriteFile(ws: SessionWorkspace, absPath: string, data: Buffer, manager: WorkspaceManager): number {
  const parent = dirname(absPath);
  // 逐级建目录并对新目录对齐归属；tmpfs 写满时建目录同样报 ENOSPC，须并入配额错误而非 500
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
        try {
          mkdirSync(cur, { mode: 0o700 });
        } catch (err) {
          if (isStorageExhaustedError(err)) {
            throw new SandboxFsError("quota_exceeded", "沙盒临时存储空间不足，写入失败");
          }
          throw err;
        }
        manager.alignOwnership(ws, cur);
      }
    }
  }

  const buf = data;
  const tmpPath = join(parent, `.sb-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
  try {
    writeFileSync(tmpPath, buf, { mode: 0o600 });
    manager.alignOwnership(ws, tmpPath);
    renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    if (isStorageExhaustedError(err)) {
      throw new SandboxFsError("quota_exceeded", "沙盒临时存储空间不足，写入失败");
    }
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
  const bytes = atomicWriteFile(ws, absPath, Buffer.from(req.content, "utf8"), manager);
  return { path: relPath, bytes };
}

/**
 * 原生二进制写入（不经 JSON/base64 膨胀）：
 *   1. 入参必须是 Buffer；
 *   2. 单文件不得超过 maxImportBytes（文本端点的 maxScriptBytes 不适用于此）；
 *   3. 仍受 resolveWorkspacePath 路径围栏与工作区总配额（字节数 + 文件数）约束；
 *   4. 原子写，tmpfs 写满（ENOSPC/EDQUOT）映射为 quota_exceeded。
 */
export function sandboxWriteBinaryFile(
  ws: SessionWorkspace,
  req: { path: string; data: Buffer },
  limits: SandboxLimits,
  manager: WorkspaceManager,
): SandboxWriteResult {
  if (!Buffer.isBuffer(req.data)) {
    throw new SandboxFsError("bad_path", "data 必须是二进制 Buffer");
  }
  const maxImportBytes = resolveMaxImportBytes(limits);
  if (req.data.byteLength > maxImportBytes) {
    throw new SandboxFsError("quota_exceeded", `单文件大小超过上限（${maxImportBytes} 字节）`);
  }
  const { absPath, relPath } = resolveWorkspacePath(ws.dir, req.path, { allowMissing: true, allowDir: false });
  manager.assertWriteQuota(ws.dir, absPath, req.data.byteLength);
  const bytes = atomicWriteFile(ws, absPath, req.data, manager);
  return { path: relPath, bytes };
}

/** 路径在磁盘上存在但不是普通文件（socket / FIFO / 设备等）：用于给 open 阶段的无名错误按类型兜底。 */
function isNonRegularOnDisk(absPath: string): boolean {
  try {
    const st = lstatSync(absPath);
    return !st.isFile();
  } catch {
    return false;
  }
}

/**
 * 以 O_NOFOLLOW | O_NONBLOCK 打开并分块有界读取普通文件：
 *   • O_NOFOLLOW：最终分量在逐级校验之后被换成符号链接时打开失败（ELOOP → symlink_blocked）；
 *   • O_NONBLOCK：FIFO 等非普通文件不会在 open 阶段阻塞等待对端，随后由 fstat 拒绝；
 *   • 有界读取：读取过程中文件继续增长也不会超出 maxImportBytes。
 */
function readRegularFileBounded(absPath: string, relPath: string, maxBytes: number): Buffer {
  let fd: number;
  try {
    fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
    if (code === "ELOOP") {
      throw new SandboxFsError("symlink_blocked", `禁止访问符号链接：${relPath}`);
    }
    if (code === "ENOENT") {
      throw new SandboxFsError("not_found", `文件不存在：${relPath}`);
    }
    if (code === "EISDIR") {
      throw new SandboxFsError("is_directory", `目标是目录而非文件：${relPath}`);
    }
    // 无读权限：按不可用的路径拒绝，不区分「存在但读不了」
    if (code === "EACCES" || code === "EPERM") {
      throw new SandboxFsError("bad_path", `只支持读取普通文件：${relPath}`);
    }
    // socket / 设备等特殊文件在 open 阶段报 ENXIO / EOPNOTSUPP（macOS 上甚至没有错误名）：按类型兜底，不冒泡 500
    if (
      code === "ENXIO" ||
      code === "EOPNOTSUPP" ||
      code === "ENOTSUP" ||
      code === "ENOTTY" ||
      isNonRegularOnDisk(absPath)
    ) {
      throw new SandboxFsError("bad_path", `只支持读取普通文件：${relPath}`);
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new SandboxFsError("bad_path", `只支持读取普通文件：${relPath}`);
    }
    if (st.size > maxBytes) {
      throw new SandboxFsError("quota_exceeded", `文件过大，超出二进制读取上限（${maxBytes} 字节）`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(BINARY_READ_CHUNK_BYTES);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new SandboxFsError("quota_exceeded", `文件过大，超出二进制读取上限（${maxBytes} 字节）`);
      }
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** 原生二进制读取：路径围栏 + 普通文件校验 + 单文件 maxImportBytes 封顶，返回原始字节。 */
export function sandboxReadBinaryFile(
  wsDir: string,
  req: { path: string },
  limits: SandboxLimits,
): SandboxReadBinaryResult {
  const { absPath, relPath } = resolveWorkspacePath(wsDir, req.path, { allowMissing: false, allowDir: false });
  const data = readRegularFileBounded(absPath, relPath, resolveMaxImportBytes(limits));
  return { path: relPath, data, bytes: data.byteLength };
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
  const bytes = atomicWriteFile(ws, absPath, Buffer.from(updated, "utf8"), manager);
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
