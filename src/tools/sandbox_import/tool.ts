/**
 * sandbox_import —— 把外部文件按原始字节复制进当前会话沙盒工作区（不进入模型上下文）。
 *
 * 安全基线：
 *   • 凭据 / 备份 / 伪文件系统 / 跨群数据文件 / 媒体根内的出口围栏目录（browser/、meme-inbox/）：
 *     候选路径与各判定根都取「词法 + 尽可能解算的 realpath」两种写法，小写折叠后一律封禁，
 *     叶子与中间目录符号链接经 realpath 复核同样封禁，var/ 或仓库根本身含符号链接也无法绕过；
 *   • 读取走 O_NOFOLLOW | O_NONBLOCK 打开的普通文件 + fstat 校验 + 有界 readSync
 *     （FIFO 不会阻塞、读取过程中文件增长也不会超限）；
 *   • 回执只含沙盒内相对路径与字节数，OS 错误一律转成固定文案，绝不回显宿主路径；
 *   • 单文件大小以 sidecar 的 limits.maxImportBytes 为唯一事实源，宿主只保留与 policy.ts 硬上限对齐的安全封顶。
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { AUTH_PATH, BROWSER_MEDIA_ROOT, DATA_HOME, MEDIA_ROOT, REPO_ROOT } from "../../paths.ts";
import { SandboxClientError } from "../../sandbox/client.ts";
import { isBlockedRepoPath } from "../fs-shared.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import {
  SANDBOX_MAX_TRANSFER_BYTES,
  acquireSandboxRoundSlot,
  resolveSandboxClient,
  sandboxSessionIdOf,
} from "../sandbox-shared.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 宿主侧单文件安全封顶：与 policy.ts 的 maxWorkspaceBytes 硬上限 64 MiB 对齐；真正的单文件上限由 sidecar 的 limits.maxImportBytes 裁定。 */
export const MAX_SANDBOX_IMPORT_BYTES = SANDBOX_MAX_TRANSFER_BYTES;
const READ_CHUNK_BYTES = 64 * 1024;
/** 伪文件系统：读到的不是文件内容而是内核状态，一律封禁。 */
const PSEUDO_FS_PREFIXES: readonly string[] = ["/proc", "/sys", "/dev", "/run/secrets"];

type ImportFailureKey =
  | "sandbox_import_blocked"
  | "sandbox_import_missing"
  | "sandbox_import_not_file"
  | "sandbox_import_too_big"
  | "sandbox_import_dest"
  | "sandbox_import_failed";

/** 导入过程中的可预期失败：只携带回执 key，不带宿主路径。 */
class SandboxImportError extends Error {
  readonly key: ImportFailureKey;
  constructor(key: ImportFailureKey) {
    super(key);
    this.name = "SandboxImportError";
    this.key = key;
  }
}

interface SandboxImportArgs {
  source: string;
  dest?: string;
}

/** 去首尾空白、可选的方括号包裹与可选的「图片 / 图片#N」前缀（`[图片#1 inbound/xxx.jpg]` → `inbound/xxx.jpg`）。 */
export function normalizeImportSource(raw: string): string {
  let source = raw.trim();
  const wrapped = /^\[(.*)\]$/s.exec(source);
  if (wrapped) source = wrapped[1]!.trim();
  return source.replace(/^图片(?:#\d+)?\s+/, "").trim();
}

/** 双侧统一小写折叠：macOS / OrbStack 默认大小写不敏感文件系统下 `.ENV`、`Var/ClipProxyAPI` 与小写原形指向同一文件。 */
const fold = (path: string): string => path.toLowerCase();

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function realPathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * 「尽可能解算」的 realpath：路径本身可解析就取 realpath；否则取最深已存在祖先的 realpath 再拼上尚不存在的尾段。
 * var/ 或仓库根含符号链接（含 macOS 的 firmlink）时，根的两种写法（词法 / 真实）都能被枚举到。
 */
function realish(path: string): string | null {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    const real = realPathOrNull(current);
    if (real !== null) return tail.length === 0 ? real : resolve(real, ...tail);
    const parent = dirname(current);
    if (parent === current) return null;
    tail.unshift(basename(current));
    current = parent;
  }
}

/** 根的全部写法（词法 + 尽可能解算的 realpath），保留原大小写，比较时再折叠。 */
function rootVariants(root: string): string[] {
  const lexical = resolve(root);
  const variants = [lexical];
  const real = realish(lexical);
  if (real !== null && real !== lexical) variants.push(real);
  return variants;
}

/** 封禁判定依赖的全部根：运行时由 defaultImportRoots 给出，测试可注入含符号链接的替身根。 */
export interface ImportPathRoots {
  readonly repoRoot: string;
  readonly dataHomes: readonly string[];
  readonly authPath: string;
  /** 允许取文件的唯一媒体根。 */
  readonly mediaRoot: string;
  /** 媒体根内也不得取的出口围栏目录（browser/ 截屏、meme-inbox/ 待收）。 */
  readonly fencedMediaDirs: readonly string[];
}

export function defaultImportRoots(mediaRoot?: string): ImportPathRoots {
  const media = resolve(mediaRoot ?? MEDIA_ROOT);
  return {
    repoRoot: REPO_ROOT,
    dataHomes: [DATA_HOME, resolve(REPO_ROOT, "var")],
    authPath: AUTH_PATH,
    mediaRoot: media,
    // BROWSER_MEDIA_ROOT 可被环境变量改写，与 <mediaRoot>/browser 一并列入
    fencedMediaDirs: [BROWSER_MEDIA_ROOT, resolve(media, "browser"), resolve(media, "meme-inbox")],
  };
}

/**
 * 外部文件是否禁止导入沙盒。对 `resolve(fullPath)` 与其尽可能解算的 realpath 逐条判定：
 *   1. 伪文件系统前缀 /proc /sys /dev /run/secrets；
 *   2. isBlockedRepoPath 基线（.env、config/auth.json、.git、node_modules、.trash、.pi、var/cliproxyapi、
 *      var/browser-profiles、var/wechat、BROWSER_PROFILES_ROOT、WECHAT_STATE_DIR），
 *      以仓库根的词法 / 真实两种写法、原样与小写折叠各判一次；
 *   3. 小写折叠的凭据与备份形态：basename 以 .env 开头；位于 config/ 目录下且 basename 为 auth.json* 或 .auth.*.tmp，
 *      或与 AUTH_PATH（含 .bak* 后缀）同形；位于仓库根 / 数据根内且 basename 匹配 .bak 或 .bak-*；
 *   4. 媒体根内的出口围栏目录：browser/（BROWSER_MEDIA_ROOT）与 meme-inbox/，防经 sandbox_import → sandbox_export
 *      洗白成 sandbox/* 绕过 say_media / look 的围栏；
 *   5. 跨群隔离：落在 DATA_HOME 或 <仓库根>/var 内（含其真实路径写法）却不属于允许的媒体根。
 * 每个判定根（仓库根 / 数据根 / AUTH_PATH / 媒体根 / 围栏目录）都同时取词法与真实两种写法。
 */
export function isBlockedImportPath(fullPath: string, mediaRoot?: string): boolean {
  return isBlockedImportPathWithRoots(fullPath, defaultImportRoots(mediaRoot));
}

export function isBlockedImportPathWithRoots(fullPath: string, roots: ImportPathRoots): boolean {
  const lexical = resolve(fullPath);
  const candidates = new Set<string>([lexical]);
  const real = realish(lexical);
  if (real !== null) candidates.add(real);

  const repoRaw = rootVariants(roots.repoRoot);
  const repo = repoRaw.map(fold);
  const dataHomes = [...new Set(roots.dataHomes.flatMap(rootVariants))].map(fold);
  const authPaths = rootVariants(roots.authPath).map(fold);
  const allowedMedia = rootVariants(roots.mediaRoot).map(fold);
  const fenced = [...new Set(roots.fencedMediaDirs.flatMap(rootVariants))].map(fold);
  const pseudoFs = PSEUDO_FS_PREFIXES.map((prefix) => fold(resolve(prefix)));

  for (const candidate of candidates) {
    const path = fold(candidate);
    const name = basename(path);
    const dirSegments = path.split(sep).filter((segment) => segment.length > 0).slice(0, -1);

    if (pseudoFs.some((prefix) => isInside(path, prefix))) return true;
    if (repoRaw.some((root) => isBlockedRepoPath(root, candidate))) return true;
    if (repo.some((root) => isBlockedRepoPath(root, path))) return true;

    if (name.startsWith(".env")) return true;
    if (authPaths.some((auth) => path === auth || path.startsWith(auth + "."))) return true;
    if (dirSegments.includes("config") && (name.startsWith("auth.json") || /^\.auth\..+\.tmp$/.test(name))) return true;
    const underRepoOrData = repo.some((root) => isInside(path, root)) || dataHomes.some((home) => isInside(path, home));
    if (underRepoOrData && /\.bak(?:-|$)/.test(name)) return true;

    if (fenced.some((dir) => isInside(path, dir))) return true;

    const insideDataHome = dataHomes.some((home) => isInside(path, home));
    if (insideDataHome && !allowedMedia.some((root) => isInside(path, root))) return true;
  }
  return false;
}

/** OS 错误 → 回执 key：不存在 / 不可读 / 链接环按 missing 处理（不泄露宿主上是否存在），其余按 failed。 */
function osErrorKey(err: unknown): ImportFailureKey {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EACCES" || code === "EPERM") {
    return "sandbox_import_missing";
  }
  return "sandbox_import_failed";
}

/**
 * 有界读取普通文件：O_NOFOLLOW 拒绝最终分量的符号链接，O_NONBLOCK 让 FIFO 等在 open 阶段不阻塞，
 * fstat 先按 size 预检，再按 64 KiB 分块读取并在累计超过 maxBytes 时立即中止。
 */
function readBoundedRegularFile(realPath: string, maxBytes: number): Buffer {
  let fd: number;
  try {
    fd = openSync(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    throw new SandboxImportError(osErrorKey(err));
  }
  try {
    let st;
    try {
      st = fstatSync(fd);
    } catch (err) {
      throw new SandboxImportError(osErrorKey(err));
    }
    if (!st.isFile()) throw new SandboxImportError("sandbox_import_not_file");
    if (st.size > maxBytes) throw new SandboxImportError("sandbox_import_too_big");

    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      let n: number;
      try {
        n = readSync(fd, chunk, 0, chunk.length, null);
      } catch (err) {
        throw new SandboxImportError(osErrorKey(err));
      }
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new SandboxImportError("sandbox_import_too_big");
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** 词法存在性（含悬空符号链接）；不跟随、不读内容。 */
function lexicallyExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析来源：绝对路径只看自身；相对路径依次看媒体根与仓库根。每个候选先封禁校验再探存在性，
 * 命中后取 realpath 复核一次。
 *
 * 跨群 fail-closed：相对名在两个允许根下都找不到时，若它恰好指向一个真实存在的非媒体 DATA_HOME 文件
 * （如裸写的 fish.db、chatlog/2026-12-09.jsonl、workspace/...），按封禁回执而不是「不存在」——
 * 导入永远不从 DATA_HOME 取文件，这里只决定回执措辞。
 */
function resolveImportSource(source: string, mediaRoot: string): { candidate: string; realPath: string } {
  const absolute = isAbsolute(source);
  const lexical = absolute ? [resolve(source)] : [resolve(mediaRoot, source), resolve(REPO_ROOT, source)];
  let sawBlocked = false;

  for (const candidate of [...new Set(lexical)]) {
    if (isBlockedImportPath(candidate, mediaRoot)) {
      sawBlocked = true;
      continue;
    }
    if (!lexicallyExists(candidate)) continue;
    const realPath = realPathOrNull(candidate);
    if (realPath === null) continue;
    if (isBlockedImportPath(realPath, mediaRoot)) {
      sawBlocked = true;
      continue;
    }
    return { candidate, realPath };
  }

  if (!absolute) {
    const shadowBlocked = [resolve(DATA_HOME, source), resolve(REPO_ROOT, "var", source)].some(
      (path) => lexicallyExists(path) && isBlockedImportPath(path, mediaRoot),
    );
    if (shadowBlocked) sawBlocked = true;
  }
  throw new SandboxImportError(sawBlocked ? "sandbox_import_blocked" : "sandbox_import_missing");
}

/**
 * 沙盒工作区内的相对路径合法性：非空、不以 `/` 结尾、每个分段都非空白且不以 `.` 开头
 * （一并拒绝 `.` / `..` 分段与任意嵌套层的隐藏段，如 `images/`、`./a.png`、`images/.hidden.png`），
 * 且不含绝对路径、反斜杠、NUL 与控制字符。
 */
export function isValidImportDest(dest: string): boolean {
  const segments = dest.split("/");
  return (
    dest.length > 0 &&
    !isAbsolute(dest) &&
    !dest.endsWith("/") &&
    !dest.includes("\\") &&
    !/[\u0000-\u001f\u007f]/.test(dest) &&
    segments.every((segment) => segment.trim().length > 0 && !segment.startsWith("."))
  );
}

/** 显式给出的 dest：去空白后必须是合法的沙盒内相对路径（不再静默规范化，原样交给 sidecar）。 */
function validateExplicitDest(dest: string): string {
  const trimmed = dest.trim();
  if (!isValidImportDest(trimmed)) {
    throw new SandboxImportError("sandbox_import_dest");
  }
  return trimmed;
}

/** 缺省 dest：取来源文件名（单段），拒绝空名、`.`、`..` 与点开头的隐藏名。 */
function defaultImportDest(sourceName: string): string {
  const name = sourceName.trim();
  if (!isValidImportDest(name) || name.includes("/")) {
    throw new SandboxImportError("sandbox_import_dest");
  }
  return name;
}

function failureMessage(deps: ToolPackageDeps, err: SandboxImportError): string {
  switch (err.key) {
    case "sandbox_import_blocked":
      return deps.prompts.messages["sandbox_import_blocked"] ?? "这个文件不允许导入沙盒";
    case "sandbox_import_missing":
      return deps.prompts.messages["sandbox_import_missing"] ?? "要导入的外部文件不存在或不可读";
    case "sandbox_import_not_file":
      return deps.prompts.messages["sandbox_import_not_file"] ?? "要导入的来源不是普通文件";
    case "sandbox_import_too_big":
      return deps.prompts.messages["sandbox_import_too_big"] ?? "要导入的文件过大";
    case "sandbox_import_dest":
      return deps.prompts.messages["sandbox_import_dest"] ?? "dest 不合法";
    default:
      return deps.prompts.messages["sandbox_import_failed"] ?? "导入沙盒文件失败";
  }
}

export function createSandboxImportTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SandboxImportArgs>(manifest),
    execute: async (args, api, context) => {
      const client = resolveSandboxClient(deps);
      if (!client) {
        throw new Error(deps.prompts.messages["sandbox_import_unavailable"] ?? "沙盒服务当前不可用");
      }
      const source = typeof args.source === "string" ? normalizeImportSource(args.source) : "";
      if (source.length === 0) {
        throw new Error(deps.prompts.messages["sandbox_import_source"] ?? "source 不能为空");
      }

      try {
        // 先校验 dest（若显式给出），再做来源解析与有界读取：失败都不占轮内额度
        const explicitDest = typeof args.dest === "string" ? validateExplicitDest(args.dest) : undefined;
        const mediaRoot = deps.mediaRoot;
        const { candidate, realPath } = resolveImportSource(source, mediaRoot);
        const dest = explicitDest ?? defaultImportDest(basename(candidate));
        const data = readBoundedRegularFile(realPath, MAX_SANDBOX_IMPORT_BYTES);

        const slot = await acquireSandboxRoundSlot(deps, "fs", api, context, {
          roundMissing: deps.prompts.messages["sandbox_import_round_missing"] ?? "当前轮次不可用",
          limitReached: deps.prompts.messages["sandbox_import_used"] ?? "这一轮沙盒文件操作次数已满",
        });

        try {
          const res = await client.writeBinary(
            { sessionId: sandboxSessionIdOf(api.conversationId), path: dest, data },
            context?.abortSignal,
          );
          slot.settle(true);
          return { output: [{ type: "text", text: `已将外部文件导入沙盒：${res.path}（${res.bytes} 字节）` }] };
        } catch (err) {
          slot.settle(false);
          if (err instanceof SandboxClientError) {
            if (err.kind === "unavailable") {
              throw new Error(deps.prompts.messages["sandbox_import_unavailable"] ?? "沙盒服务不可用");
            }
            if (err.kind === "bad_request" && err.remoteCode === "payload_too_large") {
              throw new Error(deps.prompts.messages["sandbox_import_too_big"] ?? "要导入的文件过大");
            }
            throw new Error(`${deps.prompts.messages["sandbox_import_failed"] ?? "导入失败"}（${err.message}）`);
          }
          throw err;
        }
      } catch (err) {
        if (err instanceof SandboxImportError) {
          throw new Error(failureMessage(deps, err));
        }
        throw err;
      }
    },
  });
}
