/**
 * EH 专职子代理的内部工具表（Plan Wave 3 Task 8；Spec §2.2 / §3.2；Review Focus #4 seen-links 严格白名单）：
 * `eh_browse` 执行体是 Task 4 抽出的纯内核 `execEhBrowseKernel`——宿主直连受控 HTTPS，Cookie 只在内核内存里从 browser
 * profile 的 storage-state 拼装，永不进入工具观测文本；本层不碰 Cookie、不读 profile、不往 ehFetch 选项里塞任何东西
 * （内核缺省的 resolveEhFetch 已负责登录态）。
 *
 * 2026-12-21 增补受控沙盒工具子集（`sandbox_import` / `sandbox_exec` / `sandbox_read` / `sandbox_write` / `sandbox_export`）：
 * 全部薄封装 `execSandboxOpKernel`（与主鱼 sandbox_* 工具、沙盒工程师子代理同一份内核），供 EH 管家把抓到的原图整理成
 * zip / cbz 等成品再导出。命名空间严格与主鱼隔离：会话键拼 `#eh` 后缀派生匿名 sessionId（按群复用、sidecar 1h TTL，
 * 支持分批抓图跨轮续打包），经 sha256 派生独立 UID 与 0700 工作目录，绝不碰主鱼群沙盒；导入永远按非特权档（不传 importer，
 * 只认媒体根内相对路径 `eh/*` / `inbound/*`，绝对路径、`browser/`、`meme-inbox/`、凭据一律硬封禁）。
 *
 * 核验 URL 与落盘产物的**唯一**上报通道是 `SubagentToolResult.verifiedUrls` / `mediaPaths`（runner 的 collectEvidence 只认这两个
 * 字段，绝不从观测文本正则抽 URL）：
 *   - verifiedUrls：内核按 scope.round 登记 seen-links 的那一份（搜索 finalUrl、画廊 / 阅读页规范链接、page 的 nextUrl）。这里以
 *     jobId 作 round 让内核登记，调用前后各取一次 `seenLinksOf(jobId)` 快照、只把**新增项**作为本次核验结果上报（同一任务内工具轮
 *     串行，快照差分就是本次调用登记的那几条）；任务结束由 `./index.ts` 统一 `clearSeenLinks(jobId)`，不把 jobId 键残留进程里。
 *     标题里的任意外链、HATH 图片节点地址内核从不登记，这里也就从不上报。沙盒工具整组**绝不**返回 verifiedUrls。
 *   - mediaPaths：内核落盘路径 `<mediaRoot>/eh/<13 位毫秒>-<8 位十六进制>.(png|jpg|webp|gif)`（`wx` 新建），从观测文本按**该固定格式**
 *     识别并复核文件真实存在后再上报；`sandbox_export` 导出的图片扩展名成品同样进 mediaPaths。eh/ 目录跨群共享，不能靠目录差分
 *     （会把别的群同时抓的图算进来），只认本次调用文本里的那几条。
 *   - filePaths（非图片成品）：`sandbox_export` 导出的 zip / cbz / pdf / txt 等（后缀在出口 FILE_EXT 白名单内）记入 tracker.filePaths，
 *     由 `/eh` 命令经 outbox `file` 直发；后缀既非图片也不在白名单的导出件不记（出口也发不出，不占位）。
 *     2026-12-21 增补 `eh_browse(action="pack")` 直接打出的单卷压缩包 `eh/<13 位毫秒>-<8 位十六进制>-<安全名>.zip|cbz`
 *     （`extractEhPackFiles` 按固定格式识别 + 复核真实存在）同样进 filePaths、绝不进 mediaPaths（它不是图，say_media 发不出）。
 *   - 内核抛错（含总开关关闭、509 限流、链接不合法、沙盒不可用）：按 isError 回子代理，不上报任何核验结果，`tracker.lastError` 记最近一次错误。
 *
 * 2026-12-21 增补辅助联网搜索 `search`（紧跟 `eh_browse`，`tools[0]` 仍是 eh_browse）：直接复用主鱼 / 调研子代理同一份纯内核
 * `execSearchKernel`（scopeKey = jobId，每任务最多成功 3 次），专门用来把中文圈译名、画师 / 社团 / 角色别名反查成准确的日文 /
 * 罗马音 / 英文 EH tag，再交给 `eh_browse` 站内检索。**外链安全红线**：`search` 分支与沙盒工具同款——**绝不返回 `verifiedUrls`、
 * 绝不登记 seen-links**（只回 `{ text }`）。搜索摘要里的萌娘百科 / Pixiv / 贴吧等站外杂链，以及未经 `eh_browse` 打开核验的 EH 链接，
 * 对模型可见但只是资料；`/eh` 出口的 `filterDirectEhLinks` 只放行真正经 `eh_browse` 核验过的 EH 链接，所以站外链接与未核验 EH 链接
 * 一个都洗不进成果。失败按 isError 回脱敏截断文本并记 `tracker.lastError`（与调研子代理同口径）。
 *
 * 参数 Schema 与说明文字唯一来自 `agents/eh/tools.json`（`loadAgentBundle` 装配，这里原样透传；沙盒 5 件与 `agents/sandbox/tools.json` 严格对齐，
 * `search` 的参数与 `src/tools/search/schema.json` / `agents/research/tools.json` 同形）。
 *
 * 2026-12-21 增补以图反查出处 `saucenao`（紧跟 `search`，`tools[0]` / `tools[1]` 仍是 eh_browse / search）：客户端在 `src/external/saucenao.ts`
 * （凭据只认 auth.json 的 `saucenao.key`，经 `deps.sauceNaoKey` 透传；围栏读图 → 去截屏纯色边 → 压成 JPEG → multipart POST）。
 * `image` 剥掉 `[图片#N …]` 壳后必须匹配安全形状 `inbound/*` / `eh/*` 直系图片（绝对路径、`..`、`browser/`、`meme-inbox/`、`sandbox/`、
 * 非图片后缀一律硬拒）。**外链安全红线与 `search` 同款：绝不返回 `verifiedUrls`、绝不登记 seen-links**（只回 `{ text }`），回给子代理的文本
 * 只给相似度、库名、日文 / 英文原名、来源、作者 / 社团、页码 / 话数与剩余额度，不吐站外原始 URL（避免模型误抄进正文）。同一任务
 * （jobId）最多成功 2 次（`EH_SAUCENAO_MAX_PER_JOB`，防烧干每日免费额度；失败 / 未配置 / 被拒不扣成功次数）。失败按 isError 回
 * `cleanUpstreamText` 脱敏（再把 sauceNaoKey 字面量一并抹掉）截断 ≤300 字并记 `tracker.lastError`。
 */
import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import { FILE_EXT } from "../../egress/policy.ts";
import { clearSeenLinks, seenLinksOf } from "../../egress/seen-links.ts";
import { preprocessForSauceNao, searchSauceNao, type SauceNaoSearchResult } from "../../external/saucenao.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import type { AgentToolSpec } from "../../prompt/index.ts";
import type { SandboxClient } from "../../sandbox/client.ts";
import { execEhBrowseKernel, type EhBrowseKernelInput } from "../../tools/eh_browse/tool.ts";
import { execSandboxOpKernel, normalizeImportSource, resolveSandboxClient, type SandboxOp } from "../../tools/sandbox-shared.ts";
import { execSearchKernel } from "../../tools/search/tool.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import { exportedMediaRefOf, sanitizeSandboxToolText } from "../sandbox/tools.ts";
import type { SubagentTool, SubagentToolContext, SubagentToolResult } from "../types.ts";

/** 内核级测试注入口（与调研子代理 `ResearchKernelOptions` 同风格）：`search` 的 fetch / 重定向 fetch / 代理；线上缺省由内核按配置走直连或 `deps.xSearchProxy`。 */
export interface EhKernelOptions {
  readonly searchFetch?: typeof fetch;
  readonly searchRedirectFetch?: typeof fetch;
  readonly searchProxyUrl?: string;
  /** saucenao 内核覆写：注入 fetch（单测不碰网络）；线上不传，由客户端按代理配置走 createProxyFetch。 */
  readonly sauceNaoFetch?: typeof fetch;
  /** saucenao 内核覆写：图片预处理桩（单测跳过 sharp）；线上不传，走 preprocessForSauceNao。 */
  readonly sauceNaoPreprocess?: (imagePath: string, mediaRoot: string, signal?: AbortSignal) => Promise<Buffer>;
  /** saucenao 内核覆写：代理地址；线上不传，客户端按 resolveXSearchProxy() 回退。 */
  readonly sauceNaoProxyUrl?: string;
  /** eh_browse pack 内核覆写（线上不传）：第 2 页起每页前延迟毫秒（单测传 0）。 */
  readonly packDelayMs?: number;
  /** eh_browse pack 内核覆写：单卷体积上限（字节）。 */
  readonly packMaxBytes?: number;
  /** eh_browse pack 内核覆写：单次最多抓页数。 */
  readonly packMaxPages?: number;
}

/** agents/eh/tools.json 的工具名（声明集必须与它严格相等）：eh_browse + search + saucenao + 5 个受控沙盒操作（无 edit / grep，打包用不上）。 */
export const EH_SUBAGENT_TOOL_NAMES = [
  "eh_browse",
  "search",
  "saucenao",
  "sandbox_import",
  "sandbox_exec",
  "sandbox_read",
  "sandbox_write",
  "sandbox_export",
] as const;
export type EhSubagentToolName = (typeof EH_SUBAGENT_TOOL_NAMES)[number];

/** 单次任务最多成功调用 `saucenao` 的次数（同一 jobId 计数）：SauceNAO 免费额度每天 100 次，防一张图反复反查烧干额度；失败 / 未配置不扣。 */
export const EH_SAUCENAO_MAX_PER_JOB = 2;

/**
 * `saucenao` 的 `image` 可接受形状（剥掉 `[图片#N …]` 壳后）：只认媒体根直系的 `inbound/*`（群友附图 / 引用图）与 `eh/*`（eh_browse 落盘的
 * 原图 / 封面）图片文件；绝对路径、`..`、子目录、`browser/`、`meme-inbox/`、`sandbox/`、非图片后缀一律硬拒（真正的围栏仍由 readLookImage 做）。
 */
const EH_SAUCENAO_IMAGE_REF_RE = /^(?:inbound|eh)\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp)$/i;

/** EH 管家专用沙盒命名空间后缀：`${conversationId}#eh` 经 sha256 派生独立 sessionId（sidecar 按 sessionId 分工作目录与 UID，1h TTL 按群复用）。 */
export const EH_SANDBOX_NAMESPACE_SUFFIX = "#eh";

/** 任务所属会话 → EH 管家沙盒命名空间（与主鱼 `${conversationId}` 派生的 sessionId 不同，绝不共享工作目录）。 */
export function ehSandboxConversationIdOf(conversationId: string): string {
  return `${conversationId}${EH_SANDBOX_NAMESPACE_SUFFIX}`;
}

const SANDBOX_OP_OF: Readonly<Partial<Record<EhSubagentToolName, SandboxOp>>> = {
  sandbox_import: "import",
  sandbox_exec: "exec",
  sandbox_read: "read",
  sandbox_write: "write",
  sandbox_export: "export",
};

/** 导出成品的图片后缀：进 mediaPaths（可直接 say_media / look）；其余按 FILE_EXT 白名单分流到 filePaths。 */
const IMAGE_EXT: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/** 内核落盘文件名格式（writeEhImage：`${Date.now()}-${randomBytes(4).hex}.${ext}`，ext ∈ detectImageExtFromBytes）。 */
const EH_MEDIA_RE = /eh\/\d{13}-[0-9a-f]{8}\.(?:png|jpg|webp|gif)/g;

/** pack 成品落盘格式（writeEhPackFile：`${Date.now()}-${randomBytes(4).hex}-${安全名}`，安全名以 .zip / .cbz 结尾）。 */
export const EH_PACK_FILE_RE = /eh\/\d{13}-[0-9a-f]{8}-[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.(?:zip|cbz)/g;

/** 本次任务的证据账本：落盘图 / 导出文件按出现顺序累积；`calls` / `okCalls` 供结局判定（全部失败 → 按 failed 回注）。 */
export interface EhEvidenceTracker {
  readonly mediaPaths: readonly string[];
  /** 非图片成品：sandbox_export 导出的 `sandbox/<安全名>` 与 eh_browse pack 打出的 `eh/<ts>-<8hex>-<安全名>.zip|cbz`，供 /eh 经 outbox file 直发。 */
  readonly filePaths: readonly string[];
  readonly calls: number;
  readonly okCalls: number;
  readonly lastError?: string;
}

export interface EhSubagentToolsInput {
  readonly deps: ToolPackageDeps;
  /** `loadAgentBundle(agentsRoot, "eh")` 的工具声明（name / description / parameters）。 */
  readonly specs: readonly AgentToolSpec[];
  /** 任务所属会话（eh_browse 内核 scope.conversationId；沙盒命名空间由它拼 `#eh` 派生）。 */
  readonly conversationId: string;
  /** 异步任务 id：内核 scopeKey / round（seen-links 按 jobId 登记），任务结束由调用方 clearSeenLinks(jobId)。 */
  readonly jobId: string;
  /** 缺省 resolveSandboxClient(deps)（注入桩 sandboxClient → sandboxUrl 现建 → undefined 即不可用，执行期按 isError 回子代理）。 */
  readonly client?: SandboxClient | undefined;
  /** 内核级测试桩（search 的 fetch / 代理）；线上不传。 */
  readonly kernelOptions?: EhKernelOptions;
}

/** 从内核观测文本里识别落盘图（固定文件名格式 + 文件必须真实存在于 mediaRoot 下），按出现顺序去重。 */
export function extractEhMediaPaths(textOutput: string, mediaRoot: string): string[] {
  const out: string[] = [];
  for (const match of textOutput.matchAll(EH_MEDIA_RE)) {
    const rel = match[0];
    if (out.includes(rel)) continue;
    if (!existsSync(join(mediaRoot, rel))) continue;
    out.push(rel);
  }
  return out;
}

/** 从内核观测文本里识别 pack 成品压缩包（固定格式 + 文件必须真实存在于 mediaRoot 下），按出现顺序去重；与 EH_MEDIA_RE 互不重叠。 */
export function extractEhPackFiles(textOutput: string, mediaRoot: string): string[] {
  const out: string[] = [];
  for (const match of textOutput.matchAll(EH_PACK_FILE_RE)) {
    const rel = match[0];
    if (out.includes(rel)) continue;
    if (!existsSync(join(mediaRoot, rel))) continue;
    out.push(rel);
  }
  return out;
}

/**
 * `saucenao` 回给子代理的观测文本：只有相似度、库名、日文 / 英文原名、来源、作者 / 社团、页码 / 话数与剩余额度——
 * 刻意不吐 ext_urls 里的站外原始 URL（Pixiv / Twitter / Danbooru 等），避免模型把未经核验的链接抄进正文；空字段的行不出。
 */
export function formatSauceNaoResult(result: SauceNaoSearchResult): string {
  const quota: string[] = [];
  if (result.shortRemaining !== undefined) quota.push(`短窗 ${result.shortRemaining} 次`);
  if (result.longRemaining !== undefined) quota.push(`今日 ${result.longRemaining} 次`);
  const quotaText = quota.length > 0 ? `；剩余额度：${quota.join(" / ")}` : "";
  const { candidates } = result;
  if (candidates.length === 0) return `SauceNAO 没有找到任何候选${quotaText}`;
  const lines = [`SauceNAO 反查到 ${candidates.length} 条候选（按相似度降序${quotaText}）：`];
  candidates.forEach((c, i) => {
    lines.push(`${i + 1}. 相似度 ${c.similarity.toFixed(2)}%${c.indexName ? `｜${c.indexName}` : ""}`);
    const row = (label: string, value: string | undefined): void => {
      if (value) lines.push(`   ${label}：${value}`);
    };
    row("日文名", c.jpName);
    row("英文名", c.engName);
    row("标题", c.title);
    row("来源作品", c.source);
    row("作者 / 社团", c.creator);
    row("页码 / 话数", c.part);
  });
  return lines.join("\n");
}

interface MutableTracker {
  mediaPaths: string[];
  filePaths: string[];
  calls: number;
  okCalls: number;
  lastError?: string;
}

export function createEhSubagentTools(input: EhSubagentToolsInput): { tools: SubagentTool[]; tracker: EhEvidenceTracker } {
  const tracker: MutableTracker = { mediaPaths: [], filePaths: [], calls: 0, okCalls: 0 };
  const mediaRoot = input.deps.mediaRoot;
  const jobId = input.jobId;
  const client = input.client === undefined ? resolveSandboxClient(input.deps) : input.client;
  const messages = input.deps.prompts.messages;
  // search 的代理回退读 deps.xSearchProxy（与主鱼 search 工具、调研子代理同口径）；内核级桩只给测试用
  const searchProxyUrl = input.kernelOptions?.searchProxyUrl ?? input.deps.xSearchProxy;
  // saucenao：凭据只在内存里从 deps 取（绝不进观测文本）；预处理 / fetch / 代理三项内核级桩只给测试用
  const sauceNaoKey = typeof input.deps.sauceNaoKey === "string" && input.deps.sauceNaoKey.trim().length > 0 ? input.deps.sauceNaoKey.trim() : undefined;
  const sauceNaoPreprocess = input.kernelOptions?.sauceNaoPreprocess ?? preprocessForSauceNao;
  const sauceNaoFetch = input.kernelOptions?.sauceNaoFetch;
  const sauceNaoProxyUrl = input.kernelOptions?.sauceNaoProxyUrl;
  // 同一任务（jobId = 本工具表）成功反查次数：runEhSubagent 每 job 只建一张表，所以这个闭包计数就是 jobId 计数
  let sauceNaoOk = 0;
  // 沙盒命名空间严格与主鱼隔离：`${conversationId}#eh`，sidecar 据此派生另一套 sessionId / UID / 工作目录
  const sandboxConversationId = ehSandboxConversationIdOf(input.conversationId);
  // 声明集必须与期望集完全相等：多出的声明在下面逐条拒启；缺声明（tools.json 为空 / 漏写任一工具）同样拒启，
  // 绝不静默零工具运行（子代理会空转几轮后按无产出失败）
  const declared = new Set(input.specs.map((spec) => spec.name));
  const missing = EH_SUBAGENT_TOOL_NAMES.filter((name) => !declared.has(name));
  if (missing.length > 0) throw new Error(`agents/eh/tools.json 缺少工具声明：${missing.join("、")}`);

  const tools: SubagentTool[] = input.specs.map((spec): SubagentTool => {
    const name = spec.name as EhSubagentToolName;
    if (!EH_SUBAGENT_TOOL_NAMES.includes(name)) {
      // agents/eh/tools.json 只允许登记 EH_SUBAGENT_TOOL_NAMES；多出来的声明直接拒启，避免悄悄扩大子代理工具面
      throw new Error(`agents/eh/tools.json 登记了未知工具：${spec.name}`);
    }
    const sandboxOp = SANDBOX_OP_OF[name];
    return {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      execute: async (args, toolCtx: SubagentToolContext): Promise<SubagentToolResult> => {
        tracker.calls += 1;
        if (sandboxOp !== undefined) {
          try {
            const out = await execSandboxOpKernel(sandboxOp, {
              args: args as never,
              conversationId: sandboxConversationId,
              client,
              messages,
              mediaRoot,
              // 不传 importer：子代理没有本轮 trigger、模型输出不可信，sandbox_import 永远按非主人档（只认媒体根内相对路径）
              signal: toolCtx.signal,
            });
            tracker.okCalls += 1;
            // 回给子代理的全部文本（含回执）先脱敏清洗；整组沙盒工具绝不返回 verifiedUrls（脚本 / 文件里的 URL 一律不洗白）
            const body = sanitizeSandboxToolText(out.output.map((item) => item.text).join("\n"));
            if (sandboxOp !== "export") return { text: body };
            const ref = exportedMediaRefOf(body);
            if (ref === undefined) return { text: body };
            const ext = extname(ref).toLowerCase();
            if (IMAGE_EXT.has(ext)) {
              // 图片成品与 eh/ 原图同口径：记相对 mediaRoot 的 sandbox/<安全名>，回注 / 直发都能直接用
              if (!tracker.mediaPaths.includes(ref)) tracker.mediaPaths.push(ref);
              return { text: body, mediaPaths: [ref] };
            }
            if (FILE_EXT.has(ext) && !tracker.filePaths.includes(ref)) tracker.filePaths.push(ref);
            return { text: body };
          } catch (error) {
            const body = sanitizeSandboxToolText(error instanceof Error ? error.message : String(error)) || "unknown error";
            tracker.lastError = body;
            return { text: body, isError: true };
          }
        }
        if (name === "search") {
          // 辅助联网搜索：只把清洗后的搜索文本回给子代理，绝不返回 verifiedUrls、绝不登记 seen-links——
          // 搜索摘要里的站外链接与未经 eh_browse 核验的 EH 链接都只是资料，不得洗白进成果（/eh 出口 filterDirectEhLinks 只放行 eh_browse 核验项）
          try {
            const output = await execSearchKernel({
              args: args as never,
              scope: { conversationId: input.conversationId, scopeKey: jobId, round: jobId },
              deps: input.deps,
              ...(input.kernelOptions?.searchFetch !== undefined ? { fetch: input.kernelOptions.searchFetch } : {}),
              ...(input.kernelOptions?.searchRedirectFetch !== undefined ? { redirectFetch: input.kernelOptions.searchRedirectFetch } : {}),
              ...(searchProxyUrl !== undefined ? { proxyUrl: searchProxyUrl } : {}),
              signal: toolCtx.signal,
            });
            tracker.okCalls += 1;
            return { text: output.output.map((item) => item.text).join("\n") };
          } catch (error) {
            const body = cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 300) || "unknown error";
            tracker.lastError = body;
            return { text: body, isError: true };
          }
        }
        if (name === "saucenao") {
          // 以图反查出处：与 search 同款外链红线——只回候选文本，绝不返回 verifiedUrls、绝不登记 seen-links（站外来源链与未核验 EH 链接都不洗白）
          try {
            // 1) 路径形状：剥掉 [图片#N …] 壳后只认 inbound/* 与 eh/* 直系图片文件（绝对路径 / .. / browser/ / meme-inbox/ / sandbox/ / 非图片后缀硬拒）
            const ref = normalizeImportSource(typeof args.image === "string" ? args.image : "");
            if (!EH_SAUCENAO_IMAGE_REF_RE.test(ref)) throw new Error(messages["research_eh_saucenao_image"] ?? "research_eh_saucenao_image");
            // 2) 凭据：没配 sauceNaoKey 就连网都不出
            if (sauceNaoKey === undefined) throw new Error(messages["research_eh_saucenao_nokey"] ?? "research_eh_saucenao_nokey");
            // 3) 配额：同一任务最多成功 EH_SAUCENAO_MAX_PER_JOB 次（被拒不扣成功次数）
            if (sauceNaoOk >= EH_SAUCENAO_MAX_PER_JOB) throw new Error(messages["research_eh_saucenao_used"] ?? "research_eh_saucenao_used");
            // 4) 围栏读图 → 去截屏纯色边 → 压成 JPEG → multipart POST（api_key 只在 URL 里，错误文案由客户端先抹掉）
            const image = await sauceNaoPreprocess(ref, mediaRoot, toolCtx.signal);
            const result = await searchSauceNao({
              apiKey: sauceNaoKey,
              image,
              signal: toolCtx.signal,
              ...(sauceNaoFetch !== undefined ? { fetch: sauceNaoFetch } : {}),
              ...(sauceNaoProxyUrl !== undefined ? { proxyUrl: sauceNaoProxyUrl } : {}),
            });
            sauceNaoOk += 1;
            tracker.okCalls += 1;
            return { text: formatSauceNaoResult(result) };
          } catch (error) {
            // 失败文案脱敏（已知秘密字面量 + 通用凭证形态）→ 清洗 → 截断 ≤300 字；sauceNaoKey 字面量再抹一遍，绝不回显
            const body = cleanUpstreamText(error instanceof Error ? error.message : String(error), sauceNaoKey ? [sauceNaoKey] : [], 300) || "unknown error";
            tracker.lastError = body;
            return { text: body, isError: true };
          }
        }
        const before = seenLinksOf(jobId);
        try {
          // 内核自己按 action 分派并逐字段校验（typeof / 解析器），这里只做类型桥接
          const result = await execEhBrowseKernel({
            args: args as unknown as EhBrowseKernelInput["args"],
            scope: { conversationId: input.conversationId, scopeKey: jobId, round: jobId },
            deps: input.deps,
            signal: toolCtx.signal,
            ...(input.kernelOptions?.packDelayMs !== undefined ? { packDelayMs: input.kernelOptions.packDelayMs } : {}),
            ...(input.kernelOptions?.packMaxBytes !== undefined ? { packMaxBytes: input.kernelOptions.packMaxBytes } : {}),
            ...(input.kernelOptions?.packMaxPages !== undefined ? { packMaxPages: input.kernelOptions.packMaxPages } : {}),
          });
          tracker.okCalls += 1;
          const textOutput = result.output.map((item) => item.text).join("\n");
          const verifiedUrls = [...seenLinksOf(jobId)].filter((url) => !before.has(url));
          const mediaPaths = extractEhMediaPaths(textOutput, mediaRoot);
          for (const rel of mediaPaths) if (!tracker.mediaPaths.includes(rel)) tracker.mediaPaths.push(rel);
          // pack 成品压缩包只进 filePaths 供 /eh 直发文件，绝不进 mediaPaths（zip 不是图，say_media 发不出）
          for (const rel of extractEhPackFiles(textOutput, mediaRoot)) if (!tracker.filePaths.includes(rel)) tracker.filePaths.push(rel);
          return { text: textOutput, verifiedUrls, mediaPaths };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          tracker.lastError = text;
          return { text, isError: true };
        }
      },
    };
  });

  return { tools, tracker };
}

/** 任务结束清账：jobId 键只是 seen-links 的临时交接缓冲，绝不残留（回注轮由协调器按自己的 subId 重新登记）。 */
export function releaseEhSeenLinks(jobId: string): void {
  clearSeenLinks(jobId);
}
