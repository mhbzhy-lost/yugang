/**
 * 子代理统一五件套沙盒基座（一会话一持久沙盒树零拷贝共享）。
 *
 * 所有需沙盒的子代理（research / eh / coding / news）在基座层挂载标准五件套
 * `read` / `write` / `edit` / `grep` / `bash`（Schema 与说明单一真源是 `src/tools/{read,write,edit,grep,bash}/`），
 * 经 HTTP 发往无网 yugang-sandbox（按 `scopeDir` + Landlock 隔离）；
 * 同会话零拷贝互读互写，彻底删除 `harvestSubagentSandboxArtifacts` / `HARVEST_EXCLUDED_PREFIXES` / `UNAVAILABLE_ARTIFACT_MARK`。
 * 结算前仅通过只读 `collectReferencedSandboxArtifacts` 核验总结里引用的合法图片与交付包。
 */
import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecretsTwice } from "../lib/redact.ts";
import { loadDefaultMessages } from "../prompt/index.ts";
import { sniffImageMagic } from "../media/image-ops.ts";
import { sanitizeSandboxOutput, type SandboxClient } from "../sandbox/client.ts";
import { loadToolManifests, toolFullDescription } from "../tools/manifest.ts";
import type { ToolManifest } from "../tools/types.ts";
import {
  BASE_SANDBOX_TOOL_NAMES,
  execSandboxOpKernel,
  type BaseSandboxToolName,
} from "../tools/sandbox-shared.ts";
import type { SubagentTool, SubagentToolContext, SubagentToolResult } from "./types.ts";

export { BASE_SANDBOX_TOOL_NAMES, type BaseSandboxToolName };

/** 回给子代理的单条沙盒文本上限（码点）。 */
export const SANDBOX_TOOL_TEXT_MAX_CHARS = 16_000;
/** 总结里最多只读收集的引用产物数。 */
export const COLLECT_MAX_ARTIFACTS = 8;

const IMAGE_EXT: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** 只读交付包后缀白名单（.md / .txt / .json 抓包与报告不入交付清单）。 */
const DELIVERABLE_FILE_EXT: ReadonlySet<string> = new Set([".zip", ".cbz", ".tar", ".gz", ".tgz", ".pdf", ".csv"]);
const SNIFF_EXT: Readonly<Record<string, string>> = {
  ".png": "png",
  ".jpg": "jpg",
  ".jpeg": "jpg",
  ".gif": "gif",
  ".webp": "webp",
};

function sanitizeSandboxToolText(text: string, maxChars: number = SANDBOX_TOOL_TEXT_MAX_CHARS): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return redactSecretsTwice(text, (input) => sanitizeSandboxOutput(input, maxChars), []);
}

interface BaseSandboxSpecs {
  readonly specs: ReadonlyMap<BaseSandboxToolName, { description: string; parameters: Record<string, unknown> }>;
  readonly messages: Readonly<Record<string, string>>;
}

let cachedSpecs: BaseSandboxSpecs | undefined;

export function baseSandboxSpecs(): BaseSandboxSpecs {
  if (cachedSpecs) return cachedSpecs;
  const root = fileURLToPath(new URL("../tools/", import.meta.url));
  const manifests = loadToolManifests(root, { memeTags: [] });
  const specs = new Map<BaseSandboxToolName, { description: string; parameters: Record<string, unknown> }>();
  // 宿主侧：五件套回执头 / 截断 / 按 code 映射的错误文案在中心表 sbx_*，须与五件套包文案合并
  const messages: Record<string, string> = { ...loadDefaultMessages() };
  for (const name of BASE_SANDBOX_TOOL_NAMES) {
    const manifest: ToolManifest | undefined = manifests.get(name);
    if (!manifest) throw new Error(`五件套工具包缺失：src/tools/${name}/`);
    specs.set(name, { description: toolFullDescription(manifest), parameters: manifest.parameters as Record<string, unknown> });
    Object.assign(messages, manifest.messages);
  }
  cachedSpecs = { specs, messages };
  return cachedSpecs;
}

export interface BaseSandboxToolsOptions {
  readonly client: SandboxClient;
  /** 沙盒作用域目录名 `<chatDir>` 或 `_system_<kind>_<hash>`。 */
  readonly scopeDir: string;
}

/**
 * 构建挂给子代理的五件套 `SubagentTool[]`。整组工具绝不返回 `verifiedUrls` / `mediaPaths`。
 */
export function createBaseSandboxTools(options: BaseSandboxToolsOptions): { tools: SubagentTool[] } {
  const { specs, messages } = baseSandboxSpecs();
  const run = async (op: BaseSandboxToolName, args: Record<string, unknown>, ctx: SubagentToolContext): Promise<SubagentToolResult> => {
    try {
      const out = await execSandboxOpKernel(op, {
        args: args as never,
        scopeDir: options.scopeDir,
        client: options.client,
        messages,
        signal: ctx.signal,
      });
      return { text: sanitizeSandboxToolText(out.output.map((item) => item.text).join("\n")) };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return { text: sanitizeSandboxToolText(error instanceof Error ? error.message : String(error)) || "unknown error", isError: true };
    }
  };

  const tools: SubagentTool[] = BASE_SANDBOX_TOOL_NAMES.map((name) => {
    const spec = specs.get(name)!;
    return {
      name,
      description: spec.description,
      parameters: spec.parameters,
      // bash 单条命令上限 180s + 客户端 5s 缓冲，给足 210s 余量防与 180s 看门狗零余量竞态
      ...(name === "bash" ? { stallIdleMs: 210_000 } : {}),
      execute: (args, ctx) => run(name, args, ctx),
    };
  });
  return { tools };
}

export function assertNoBaseToolConflict(domainToolNames: readonly string[]): void {
  const conflicts = domainToolNames.filter((name) => (BASE_SANDBOX_TOOL_NAMES as readonly string[]).includes(name));
  if (conflicts.length > 0) {
    throw new Error(`sandbox_base_tool_conflict: 子代理领域工具与标准五件套重名：${conflicts.join("、")}`);
  }
}

export function prepareBaseSandbox(
  options: { readonly agentName: string; readonly tools: readonly SubagentTool[] } & {
    readonly sandbox?: { readonly client?: SandboxClient; readonly scopeDir?: string };
  },
): { client: SandboxClient; scopeDir: string; tools: SubagentTool[] } | undefined {
  const sandbox = options.sandbox;
  if (!sandbox?.client || !sandbox.scopeDir) return undefined;
  assertNoBaseToolConflict(options.tools.map((tool) => tool.name));
  const { tools } = createBaseSandboxTools({
    client: sandbox.client,
    scopeDir: sandbox.scopeDir,
  });
  return { client: sandbox.client, scopeDir: sandbox.scopeDir, tools };
}

// =====================================================================================
// 只读产物引用核验（取代旧 harvestSubagentSandboxArtifacts）
// =====================================================================================

/** 总结中可能出现的相对路径 token：图片或交付包后缀（不含 .md / .txt / .json），不匹配 URL 路径段。 */
const REFERENCED_ARTIFACT_RE =
  /(?<![A-Za-z0-9_.\-/:\\])(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:png|jpe?g|gif|webp|zip|cbz|tar|gz|tgz|pdf|csv)(?![A-Za-z0-9_.-])/gi;

function readHead(path: string, bytes: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    return buf.subarray(0, readSync(fd, buf, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * 只读核验总结里引用的当前会话沙盒产物（零拷贝、不搬运、不改写总结）：
 *  - 显式排除 `inbound/*` 与任何 `.` 开头隐藏段 / `.` / `..`；
 *  - 逐项 `lstatSync`（禁软链、必须常规文件）+ `realpathSync` 锁在 `chatSandboxRoot` 内；
 *  - 图片须 `sniffImageMagic` 匹配后缀才入 `mediaPaths`（放行 `browser/<runId>/step-NN.png`、`out/plot.png`、`eh/*` 等）；
 *  - 非图片交付包仅收 `.zip`/`.cbz`/`.tar`/`.gz`/`.tgz`/`.pdf`/`.csv` 入 `filePaths`（`.md`/`.txt`/`.json` 不入清单）。
 */
export function collectReferencedSandboxArtifacts(
  chatSandboxRoot: string,
  summary: string,
): { mediaPaths: string[]; filePaths: string[] } {
  const mediaPaths: string[] = [];
  const filePaths: string[] = [];
  if (!chatSandboxRoot || !summary) return { mediaPaths, filePaths };

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolve(chatSandboxRoot));
  } catch {
    return { mediaPaths, filePaths };
  }

  const seen = new Set<string>();
  for (const match of summary.matchAll(REFERENCED_ARTIFACT_RE)) {
    if (seen.size >= COLLECT_MAX_ARTIFACTS) break;
    const candidate = match[0].replace(/^(?:\.\/)+/, "");
    if (!candidate || seen.has(candidate)) continue;
    const segments = candidate.split("/");
    const firstLower = (segments[0] ?? "").toLowerCase();
    if (firstLower === "inbound" || firstLower === "meme-inbox") continue;
    if (segments.some((seg) => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith("."))) continue;

    const fullPath = resolve(canonicalRoot, candidate);
    if (fullPath !== canonicalRoot && !fullPath.startsWith(canonicalRoot + sep)) continue;

    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    let realPath: string;
    try {
      realPath = realpathSync(fullPath);
    } catch {
      continue;
    }
    if (realPath !== canonicalRoot && !realPath.startsWith(canonicalRoot + sep)) continue;

    const ext = extname(candidate).toLowerCase();
    if (IMAGE_EXT.has(ext)) {
      let sniff: ReturnType<typeof sniffImageMagic> = null;
      try {
        sniff = sniffImageMagic(readHead(realPath, 16));
      } catch {
        sniff = null;
      }
      if (!sniff || sniff.convert || sniff.ext !== SNIFF_EXT[ext]) continue;
      seen.add(candidate);
      mediaPaths.push(candidate);
    } else if (DELIVERABLE_FILE_EXT.has(ext)) {
      seen.add(candidate);
      filePaths.push(candidate);
    }
  }
  return { mediaPaths, filePaths };
}
