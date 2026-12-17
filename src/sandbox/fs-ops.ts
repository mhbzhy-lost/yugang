/**
 * 沙盒工作区内的安全文件操作：read / write / edit / grep，以及原生二进制 read-binary / write-binary。
 *
 * 零第三方依赖、零跨目录 import；所有路径均经 resolveWorkspacePath 校验，
 * 拒绝符号链接与二进制文件（文本端点），grep 内置嵌套量词 ReDoS 拦截与扫描时间预算；
 * 全部读取统一走 O_NOFOLLOW | O_NONBLOCK + fstat 复核 + 有界 readSync（最终分量软链不跟随、FIFO 不阻塞），
 * 原子写逐级复核父目录并独占新建临时文件；二进制端点以原始 Buffer 读写并受单文件 maxImportBytes 与工作区总配额双重封顶。
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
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
const READ_CHUNK_BYTES = 64 * 1024;

/** 单文件二进制导入/导出上限：策略未声明 maxImportBytes（存量 config.json / 旧夹具）时回退 min(maxWorkspaceBytes, 16 MiB)。 */
export function resolveMaxImportBytes(limits: SandboxLimits): number {
  return limits.maxImportBytes ?? Math.min(limits.maxWorkspaceBytes, 16_777_216);
}

function errCodeOf(err: unknown): string | undefined {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/** tmpfs 写满（ENOSPC）或超出磁盘配额（EDQUOT）：属可预期配额错误，不得冒泡为 500。 */
function isStorageExhaustedError(err: unknown): boolean {
  const code = errCodeOf(err);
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

type DirCheck = { ok: true } | { ok: false; code: "not_found" | "symlink_blocked"; message: string };

/**
 * 复核目录仍是工作区内的真实目录（收窄路径围栏校验与落盘之间的 TOCTOU 窗口）：
 *   • lstat 必须是目录且不是符号链接：会话 UID 可在围栏放行后把任一层目录换成软链；
 *   • realpath 必须仍在 canonicalRoot 内：祖先目录被换成指向 /run/sandbox/bin 或他会话目录的软链时，
 *     直接父目录自身的 lstat 仍是普通目录，只有 realpath 能识破。
 */
function checkRealDirInsideRoot(dirPath: string, canonicalRoot: string, displayPath: string): DirCheck {
  let st: Stats;
  try {
    st = lstatSync(dirPath);
  } catch {
    return { ok: false, code: "not_found", message: `目录不存在：${displayPath}` };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, code: "symlink_blocked", message: `目录已被替换为符号链接或不再是目录，拒绝写入：${displayPath}` };
  }
  let realDir: string;
  try {
    realDir = realpathSync(dirPath);
  } catch {
    return { ok: false, code: "not_found", message: `目录不存在：${displayPath}` };
  }
  if (realDir !== canonicalRoot && !realDir.startsWith(canonicalRoot + sep)) {
    return { ok: false, code: "symlink_blocked", message: `目录真实路径超出工作区范围，拒绝写入：${displayPath}` };
  }
  return { ok: true };
}

function assertRealDirInsideRoot(dirPath: string, canonicalRoot: string, displayPath: string): void {
  const check = checkRealDirInsideRoot(dirPath, canonicalRoot, displayPath);
  if (!check.ok) {
    throw new SandboxFsError(check.code, check.message);
  }
}

/**
 * 临时文件独占新建 + 写入前复核（F-e20ac6280987）：只以 O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW 新建（路径上预先埋下的
 * 软链或残留文件一律不被跟随、不被覆盖），先建出空文件拿到 fd，再复核父目录仍是工作区内的真实目录，并在 Linux 生产容器
 * 经 /proc/self/fd/<fd> 核对已打开文件的 realpath 落在 canonicalRoot 内——全部通过才写入内容；任一不通过则关闭 fd 直接抛出，
 * 绝不写入一个字节。onCreated 在 openSync 成功后立刻回调：自此 tmpPath 必是本次独占新建的随机名文件，调用方在任何后续
 * 失败里都必须无条件清理它。导出仅供单测直调验证「写入前拦截」。
 */
export function writeTmpFileExclusive(
  tmpPath: string,
  data: Buffer,
  canonicalRoot: string,
  parent: string,
  parentDisplay: string,
  onCreated: () => void,
): void {
  const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  onCreated();
  try {
    assertRealDirInsideRoot(parent, canonicalRoot, parentDisplay);
    assertOpenFileInsideRoot(fd, canonicalRoot, parentDisplay);
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** 经 /proc/self/fd/<fd> 核对已打开文件的真实路径：接口不存在（非 Linux）时跳过，由父目录复核兜底。 */
function assertOpenFileInsideRoot(fd: number, canonicalRoot: string, displayPath: string): void {
  const fdPath = `/proc/self/fd/${fd}`;
  if (!existsSync(fdPath)) return;
  let realFile: string;
  try {
    realFile = realpathSync(fdPath);
  } catch {
    return;
  }
  if (realFile !== canonicalRoot && !realFile.startsWith(canonicalRoot + sep)) {
    throw new SandboxFsError("symlink_blocked", `临时文件真实路径超出工作区范围，拒绝写入：${displayPath}`);
  }
}

/**
 * 原子写：逐级建目录并复核 → 复核父目录 → 独占新建临时文件（写入前复核父目录与 fd 真实路径）→ 再复核父目录 → rename；
 * data 为最终字节内容。只要 O_EXCL 独占新建成功，失败时无条件清理该随机名临时文件（它是本次自己建的，
 * 绝不会误删外部既有文件），绝不把带内容的临时文件留在可能已被软链替换到的工作区之外。
 */
function atomicWriteFile(
  ws: SessionWorkspace,
  absPath: string,
  relPath: string,
  data: Buffer,
  manager: WorkspaceManager,
): number {
  const canonicalRoot = realpathSync(ws.dir);
  const parent = dirname(absPath);
  // 逐级建目录并对新目录对齐归属；tmpfs 写满时建目录同样报 ENOSPC，须并入配额错误而非 500
  const parentRel = relative(canonicalRoot, parent);
  if (parentRel && parentRel !== ".") {
    let cur = canonicalRoot;
    let curRel = "";
    for (const seg of parentRel.split(/[/\\]+/).filter(Boolean)) {
      cur = join(cur, seg);
      curRel = curRel ? `${curRel}/${seg}` : seg;
      let existed = true;
      try {
        lstatSync(cur);
      } catch {
        existed = false;
      }
      if (!existed) {
        let created = false;
        try {
          mkdirSync(cur, { mode: 0o700 });
          created = true;
        } catch (err) {
          // 并发抢先创建（EEXIST）交给随后的复核裁决是否为软链；其余错误原样映射
          if (errCodeOf(err) !== "EEXIST") {
            if (isStorageExhaustedError(err)) {
              throw new SandboxFsError("quota_exceeded", "沙盒临时存储空间不足，写入失败");
            }
            throw err;
          }
        }
        if (created) {
          manager.alignOwnership(ws, cur);
        }
      }
      assertRealDirInsideRoot(cur, canonicalRoot, curRel);
    }
  }

  const parentDisplay = parentRel && parentRel !== "." ? parentRel : ".";
  // 先复核父目录（此时尚未创建任何文件，失败无需清理）；随机名在复核之后、独占新建之前才生成（唯一性以最接近 openSync 的时刻为准）
  assertRealDirInsideRoot(parent, canonicalRoot, parentDisplay);
  const tmpPath = join(parent, `.sb-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
  let tmpCreated = false;
  try {
    writeTmpFileExclusive(tmpPath, data, canonicalRoot, parent, parentDisplay, () => {
      tmpCreated = true;
    });
    manager.alignOwnership(ws, tmpPath);
    assertRealDirInsideRoot(parent, canonicalRoot, parentDisplay);
    renameSync(tmpPath, absPath);
  } catch (err) {
    // 只要 O_EXCL 独占新建成功，tmpPath 就必是本次自己建的随机名文件：不论父目录此刻是否仍可信都无条件清理
    // （旧实现在父目录被换成软链时跳过清理，会把带内容的临时文件留在工作区之外）；force 跳过 ENOENT，其余清理失败忽略
    if (tmpCreated) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {}
    }
    if (isStorageExhaustedError(err)) {
      throw new SandboxFsError("quota_exceeded", "沙盒临时存储空间不足，写入失败");
    }
    throw err;
  }
  return data.byteLength;
}

export function sandboxReadFile(
  wsDir: string,
  req: { path: string; startLine?: number; endLine?: number },
  limits: SandboxLimits,
): SandboxReadResult {
  const { absPath, relPath } = resolveWorkspacePath(wsDir, req.path, { allowMissing: false, allowDir: false });
  const maxFileBytes = Math.max(limits.maxScriptBytes * 8, 512 * 1024);
  const raw = readRegularTextBounded(absPath, relPath, maxFileBytes);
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
  const bytes = atomicWriteFile(ws, absPath, relPath, Buffer.from(req.content, "utf8"), manager);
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
  const bytes = atomicWriteFile(ws, absPath, relPath, req.data, manager);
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
 * 以 O_RDONLY | O_NOFOLLOW | O_NONBLOCK 打开并返回普通文件 fd（调用方负责 close）：
 *   • O_NOFOLLOW：最终分量在逐级校验之后被换成符号链接时打开失败（ELOOP → symlink_blocked）；
 *   • O_NONBLOCK：FIFO 等非普通文件不会在 open 阶段阻塞等待对端，随后由 fstat 拒绝；
 * open 阶段按 errno 映射为 SandboxFsError，特殊文件的无名错误按磁盘类型兜底，不冒泡 500。
 */
function openRegularFileNoFollow(absPath: string, relPath: string): number {
  try {
    return openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = errCodeOf(err);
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
}

/**
 * 打开后由 fstat 复核为普通文件并分块有界读取：读取过程中文件继续增长也不会超出 maxBytes；
 * 超限统一抛 quota_exceeded，文案由调用方按端点给出（tooLargeMessage）。
 */
function readRegularBounded(absPath: string, relPath: string, maxBytes: number, tooLargeMessage: string): Buffer {
  const fd = openRegularFileNoFollow(absPath, relPath);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new SandboxFsError("bad_path", `只支持读取普通文件：${relPath}`);
    }
    if (st.size > maxBytes) {
      throw new SandboxFsError("quota_exceeded", tooLargeMessage);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new SandboxFsError("quota_exceeded", tooLargeMessage);
      }
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** 原生二进制端点的有界读取（上限 maxImportBytes）。 */
function readRegularFileBounded(absPath: string, relPath: string, maxBytes: number): Buffer {
  return readRegularBounded(absPath, relPath, maxBytes, `文件过大，超出二进制读取上限（${maxBytes} 字节）`);
}

/**
 * 文本端点（read / edit / grep）共用的有界读取：与二进制端点同一 open 路径（O_NOFOLLOW | O_NONBLOCK）+ fstat 复核，
 * 最终分量软链不跟随、FIFO / socket 不阻塞，超限抛 quota_exceeded；limitLabel 用于超限文案（读取 / 编辑）。
 */
export function readRegularTextBounded(absPath: string, relPath: string, maxBytes: number, limitLabel = "读取"): Buffer {
  return readRegularBounded(absPath, relPath, maxBytes, `文件过大，超出${limitLabel}上限（${maxBytes} 字节）`);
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
  const raw = readRegularTextBounded(absPath, relPath, limits.maxScriptBytes, "编辑");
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
  const bytes = atomicWriteFile(ws, absPath, relPath, Buffer.from(updated, "utf8"), manager);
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
      raw = readRegularTextBounded(file.absPath, file.relPath, MAX_GREP_FILE_BYTES);
    } catch {
      // 遍历后被换成软链 / 非普通文件、超限或读失败：一律跳过，不中断扫描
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
