/**
 * 萌娘百科（moegirl.uk 公益镜像）MediaWiki API 只读拉取 + Wikitext 轻清洗。
 *
 * 保护公益镜像站的三条纪律：
 *   1. 只读 API（action=query），零第三方依赖；
 *   2. `skipTitle` 断点续传前置跳过——已完整导入的标题根本不发 revisions 正文请求；
 *   3. 正文按每批 25 篇合并请求，批次间礼貌延迟 `delayMs`（缺省 150ms），单批失败仅重试 1 次。
 *
 * 产物为 `RawWikiMeme[]`（meaning 放清洗后的精炼正文，origin 附分类标签与信息框别名），
 * 直接复用 `prompt/slang-wiki-enrich.md` + `importWikiDataset({ idPrefix: "moegirl" })`。
 */
import { isAbortError, toAbortError } from "../lib/abort.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { renderPromptMessage, requireMessage } from "../prompt/index.ts";
import { normalizeTerm } from "./store.ts";
import type { RawWikiMeme } from "./wiki-import.ts";

export const DEFAULT_MOEGIRL_API = "https://moegirl.uk/api.php";

export const DEFAULT_MOEGIRL_CATEGORIES = [
  "Category:中国网络流行语句",
  "Category:ACG圈成句",
  "Category:弹幕网站成句",
  "Category:欧美网络流行语句",
  "Category:汉语新词",
  "Category:弹幕网站用语",
  "Category:定型文",
  "Category:空耳歌词",
] as const;

const SUMMARY_MAX = 700;
const ALIAS_MAX_LEN = 40;
const ALIASES_CAP = 12;
const TITLE_MAX_LEN = 25;
const MIN_SUMMARY_LEN = 15;
const REVISIONS_BATCH = 25;
const CATEGORY_PAGE_CAP = 50;
const DEFAULT_DELAY_MS = 150;

/** 顶部提示/导航/维护类模板：整块剥除，不进 LLM 正文。 */
const REMOVE_TEMPLATE_RE =
  /^(用梗适度|消歧义|敏感内容|about|not|navbox|导航|不完整|需要|来源请求|长期关注及更新|萌娘百科收录|主条目|参见|重定向|redirect|otheruses|disambig|cquote|提示|锚点|anchor|toc|目录)/i;
const INFOBOX_TEMPLATE_RE = /^用语信息/;
const RUBY_TEMPLATE_RE = /^rubyh?$/i;
const HEIMU_TEMPLATE_RE = /^(黑幕|heimu)/i;
/** [[File:...]] / [[Image:...]] / [[Category:...]] 等媒体/分类链接：整块剥除（含嵌套图注）。 */
const MEDIA_LINK_RE = /^(file|image|文件|图像|檔案|category|分类|分類):/i;
const CJK_OR_ALNUM_RE = /[a-zA-Z0-9\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 从 start 处的 open 记号找配对 close（计嵌套），返回结束后一下标；不配对返回 -1。 */
function findClosing(text: string, start: number, open: string, close: string): number {
  let depth = 1;
  let i = start + open.length;
  while (i < text.length) {
    if (text.startsWith(open, i)) {
      depth += 1;
      i += open.length;
    } else if (text.startsWith(close, i)) {
      depth -= 1;
      i += close.length;
      if (depth === 0) return i;
    } else {
      i += 1;
    }
  }
  return -1;
}

/** 按顶层 `|` 切分模板参数（忽略嵌套 {{...}} / [[...]] 内的竖线）。 */
function splitTemplateParts(inner: string): string[] {
  const parts: string[] = [];
  let brace = 0;
  let bracket = 0;
  let current = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner.startsWith("{{", i)) {
      brace += 1;
      current += "{{";
      i += 1;
      continue;
    }
    if (inner.startsWith("}}", i)) {
      brace = Math.max(0, brace - 1);
      current += "}}";
      i += 1;
      continue;
    }
    if (inner.startsWith("[[", i)) {
      bracket += 1;
      current += "[[";
      i += 1;
      continue;
    }
    if (inner.startsWith("]]", i)) {
      bracket = Math.max(0, bracket - 1);
      current += "]]";
      i += 1;
      continue;
    }
    const ch = inner[i]!;
    if (ch === "|" && brace === 0 && bracket === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/** 模板遍：剥提示/导航模板、收 {{用语信息}} 字段、折叠 rubyh/黑幕，未知模板保留可读位置参数。 */
function foldTemplates(text: string, infoboxFields?: Map<string, string>): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("{{", i);
    if (start < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const end = findClosing(text, start, "{{", "}}");
    if (end < 0) {
      out += text.slice(start);
      break;
    }
    const parts = splitTemplateParts(text.slice(start + 2, end - 2));
    const name = (parts[0] ?? "").trim();
    if (REMOVE_TEMPLATE_RE.test(name)) {
      // 整块丢弃
    } else if (INFOBOX_TEMPLATE_RE.test(name) && infoboxFields) {
      for (const part of parts.slice(1)) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const key = part.slice(0, eq).trim();
        const value = part.slice(eq + 1).trim();
        if (key && value && !infoboxFields.has(key)) infoboxFields.set(key, value);
      }
    } else if (RUBY_TEMPLATE_RE.test(name) || HEIMU_TEMPLATE_RE.test(name)) {
      out += foldTemplates(parts[1] ?? "", infoboxFields);
    } else {
      const positional = parts
        .slice(1)
        .filter((part) => !part.includes("="))
        .map((part) => foldTemplates(part, infoboxFields));
      out += positional.join(" ");
    }
    i = end;
  }
  return out;
}

/** 链接遍：剥 [[File/Image/Category:...]]（含嵌套），折叠 [[目标|显示]] / [[词]] 为可读文本。 */
function foldLinks(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("[[", i);
    if (start < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const end = findClosing(text, start, "[[", "]]");
    if (end < 0) {
      out += text.slice(start);
      break;
    }
    const inner = text.slice(start + 2, end - 2);
    if (!MEDIA_LINK_RE.test(inner.trim())) {
      const segments = inner.split("|");
      out += segments[segments.length - 1] ?? "";
    }
    i = end;
  }
  return out;
}

/** 单段 Wikitext → 可读纯文本（模板/链接/外链/HTML/标记），不做空白收敛与截断。 */
function stripWikitext(text: string, infoboxFields?: Map<string, string>): string {
  let out = foldTemplates(text, infoboxFields);
  out = foldLinks(out);
  // 外链 [https://... 显示文字] → 显示文字；裸 URL 一律剥除（防污染闸门禁 URL）
  out = out.replace(/\[(?:https?:)?\/\/[^\s\]]*(?:\s+([^\]]*))?\]/g, "$1");
  out = out.replace(/(?:https?:)?\/\/[^\s[\]<>{}|]+/g, " ");
  out = out.replace(/\bwww\.[^\s[\]<>{}|]+/g, " ");
  // 残留 HTML 标签、粗斜体、标题等号、水平线与不配对的 wiki 记号
  out = out.replace(/<[^>]+>/g, " ");
  out = out.replace(/'{2,5}/g, "");
  out = out.replace(/^\s*={1,6}\s*(.*?)\s*={1,6}\s*$/gm, "$1");
  out = out.replace(/^-{4,}\s*$/gm, " ");
  out = out.replace(/[{}[\]|]/g, " ");
  return out;
}

/**
 * 清洗萌百条目 Wikitext：提取 {{用语信息}} 高价值字段（其他表述切分进 infoboxAliases），
 * 剥注释/ref/媒体链接/提示导航模板，折叠 rubyh/黑幕/内链，压缩空白并截断前 700 字。
 */
export function cleanMoegirlWikitext(wikitext: string): { infoboxAliases: string[]; summary: string } {
  if (typeof wikitext !== "string" || wikitext.length === 0) {
    return { infoboxAliases: [], summary: "" };
  }
  const pre = wikitext
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<ref[^>]*\/>/gi, " ")
    .replace(/<ref[\s\S]*?<\/ref>/gi, " ");
  const infoboxFields = new Map<string, string>();
  const body = sanitizeExternalText(stripWikitext(pre, infoboxFields), { maxLen: SUMMARY_MAX });

  const infoboxAliases: string[] = [];
  for (const piece of (infoboxFields.get("其他表述") ?? "").split(/[、，,／/;；]/)) {
    const cleaned = sanitizeExternalText(stripWikitext(piece), { maxLen: ALIAS_MAX_LEN });
    if (cleaned && !infoboxAliases.includes(cleaned)) infoboxAliases.push(cleaned);
    if (infoboxAliases.length >= ALIASES_CAP) break;
  }

  const infoParts: string[] = [];
  for (const [key, label] of [
    ["用语名称", requireMessage(undefined, "moegirl_field_name")],
    ["其他表述", requireMessage(undefined, "moegirl_field_aliases")],
    ["流行出处", requireMessage(undefined, "moegirl_field_origin")],
    ["流行时间", requireMessage(undefined, "moegirl_field_time")],
    ["相关条目", requireMessage(undefined, "moegirl_field_related")],
  ] as const) {
    const raw = infoboxFields.get(key);
    if (!raw) continue;
    const cleaned = sanitizeExternalText(stripWikitext(raw), { maxLen: 200 });
    if (cleaned) infoParts.push(`${label}：${cleaned}`);
  }
  const infoboxSummary = infoParts.length > 0 ? renderPromptMessage(undefined, "moegirl_info_header", { text: infoParts.join("；") }) : "";
  const summary = sanitizeExternalText([infoboxSummary, body].filter(Boolean).join(" "), {
    maxLen: SUMMARY_MAX,
  });
  return { infoboxAliases, summary };
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(toAbortError(signal?.reason));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface CategoryTitle {
  title: string;
  category: string;
}

/**
 * 逐分类分页拉取成员标题（cmnamespace=0，处理 continue.cmcontinue），去重过滤后
 * 按每批 25 篇拉取 Wikitext 正文并清洗为 RawWikiMeme[]。
 * `skipTitle` 在拉正文前生效（断点续传保护镜像站）；`limit` 同样在正文请求前截断。
 */
export async function fetchMoegirlDataset(options: {
  api?: string;
  categories?: readonly string[];
  limit?: number;
  delayMs?: number;
  skipTitle?: (title: string) => boolean;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
} = {}): Promise<RawWikiMeme[]> {
  const api = options.api ?? DEFAULT_MOEGIRL_API;
  const categories = options.categories ?? DEFAULT_MOEGIRL_CATEGORIES;
  const fetchImpl = options.fetchImpl ?? fetch;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const signal = options.signal;

  const getJson = async (params: Record<string, string>): Promise<Record<string, any>> => {
    const url = new URL(api);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw toAbortError(signal.reason);
      try {
        const res = await fetchImpl(url.toString(), {
          signal: signal ?? AbortSignal.timeout(30_000),
          headers: { accept: "application/json" },
        });
        if (res.ok) return (await res.json()) as Record<string, any>;
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
      }
    }
    throw new Error(`萌娘百科 API 请求失败（已重试 1 次）：${params["list"] ?? params["prop"]} ${params["cmtitle"] ?? ""}`);
  };

  // 1. 逐分类分页收集标题：过滤子页/纯符号/超长，按归一化标题跨分类去重
  const titles = new Map<string, CategoryTitle>();
  for (const category of categories) {
    let cmcontinue: string | undefined;
    for (let page = 0; page < CATEGORY_PAGE_CAP; page++) {
      const params: Record<string, string> = {
        action: "query",
        list: "categorymembers",
        cmtitle: category,
        cmnamespace: "0",
        cmlimit: "max",
        format: "json",
      };
      if (cmcontinue) params["cmcontinue"] = cmcontinue;
      const json = await getJson(params);
      const members: unknown = json?.query?.categorymembers;
      if (Array.isArray(members)) {
        for (const member of members) {
          const title: unknown = (member as Record<string, unknown>)?.["title"];
          if (typeof title !== "string") continue;
          if (title.includes("/")) continue;
          const len = [...title].length;
          if (len === 0 || len > TITLE_MAX_LEN) continue;
          if (!CJK_OR_ALNUM_RE.test(title)) continue;
          const norm = normalizeTerm(title);
          if (!norm || titles.has(norm)) continue;
          titles.set(norm, { title, category });
        }
      }
      const next: unknown = json?.continue?.cmcontinue;
      cmcontinue = typeof next === "string" && next ? next : undefined;
      if (!cmcontinue) break;
    }
  }

  // 2. 断点续传前置跳过 + limit 截断（都发生在 revisions 正文请求之前）
  let candidates = [...titles.values()].filter((entry) => !(options.skipTitle?.(entry.title) ?? false));
  if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit >= 0) {
    candidates = candidates.slice(0, Math.floor(options.limit));
  }

  // 3. 每批 25 篇合并拉正文，批次间礼貌延迟；跳过 REDIRECT 与残页
  const out: RawWikiMeme[] = [];
  const seenOutput = new Set<string>();
  for (let i = 0; i < candidates.length; i += REVISIONS_BATCH) {
    if (i > 0) await sleep(delayMs, signal);
    const batch = candidates.slice(i, i + REVISIONS_BATCH);
    const json = await getJson({
      action: "query",
      prop: "revisions",
      rvprop: "content",
      rvslots: "main",
      redirects: "1",
      titles: batch.map((entry) => entry.title).join("|"),
      format: "json",
    });
    const redirectFrom = new Map<string, string>();
    const rawRedirects: unknown = json?.query?.redirects;
    if (Array.isArray(rawRedirects)) {
      for (const r of rawRedirects) {
        const rec = r as Record<string, unknown>;
        if (typeof rec?.["to"] === "string" && typeof rec?.["from"] === "string") {
          redirectFrom.set(normalizeTerm(rec["to"]), normalizeTerm(rec["from"]));
        }
      }
    }
    const rawPages: unknown = json?.query?.pages;
    const pages = Array.isArray(rawPages) ? rawPages : Object.values(rawPages ?? {});
    for (const page of pages) {
      const rec = page as Record<string, any>;
      if (!rec || rec.missing !== undefined || typeof rec.title !== "string") continue;
      const title: string = rec.title;
      if (title.includes("/") || [...title].length > TITLE_MAX_LEN) continue;
      const revision = Array.isArray(rec.revisions) ? rec.revisions[0] : undefined;
      const content: unknown = revision?.slots?.main?.["*"] ?? revision?.["*"];
      if (typeof content !== "string") continue;
      if (/^\s*#(?:REDIRECT|重定向)/i.test(content)) continue;
      const { infoboxAliases, summary } = cleanMoegirlWikitext(content);
      if ([...summary].length < MIN_SUMMARY_LEN) continue;
      const meme = sanitizeExternalText(title, { maxLen: 80 });
      const norm = normalizeTerm(meme);
      if (!norm || seenOutput.has(norm)) continue;
      seenOutput.add(norm);
      const originNorm = redirectFrom.get(norm) ?? norm;
      const category = titles.get(originNorm)?.category ?? titles.get(norm)?.category ?? "";
      const categoryLabel = category.replace(/^Category:/i, "");
      const origin = sanitizeExternalText(
        [
          renderPromptMessage(undefined, "moegirl_category_line", { category: categoryLabel }),
          infoboxAliases.length > 0 ? renderPromptMessage(undefined, "moegirl_aliases_line", { aliases: infoboxAliases.join("、") }) : "",
        ]
          .filter(Boolean)
          .join("；"),
        { maxLen: 600 },
      );
      out.push({
        meme,
        meaning: summary,
        origin,
        examples: [],
        ...(categoryLabel ? { type: categoryLabel } : {}),
        ...(infoboxAliases.length > 0 ? { infoboxAliases } : {}),
        ...(category ? { sourceCategory: category } : {}),
      });
    }
  }
  return out;
}