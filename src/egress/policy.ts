/**
 * 出口策略：结构校验 + 溯源校验。
 *
 * 出口是「一条消息序列」而不是一段文本：模型一次可以连说几句，每句都要单独过检。
 * 这里只做机械判定，返回错误码；给模型看的文案在 prompt/messages.md 里。
 */
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { extname, relative, resolve, sep } from "node:path";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../channel/chat-sandbox.ts";
import { fenceReadablePath } from "../tools/fs-shared.ts";

export interface EgressLimits {
  maxChars: number;
  maxNewlines: number;
  /** 一个群每分钟最多几条。 */
  maxPerMinute: number;
  mediaRoot: string;
  maxMediaBytes: number;
}

export const DEFAULT_LIMITS: Omit<EgressLimits, "mediaRoot"> = {
  maxChars: Infinity, // 字数上限已按主人要求移除；换行限制仍在
  maxNewlines: Infinity, // 换行限制已按主人要求移除
  maxPerMinute: Infinity, // 每分钟条数限制已按主人要求移除
  // media 只转发文件不进模型上下文，QQ 端容量大：媒体大小限制放宽到 32MB
  maxMediaBytes: 32 * 1024 * 1024,
};

export interface EgressIntent {
  messages: readonly string[];
  media?: string;
  /** 语音文件（相对 mediaRoot）；与 media 互斥。 */
  voice?: string;
  /** 通用文件（相对 mediaRoot，如 `sandbox/<导出名>.zip`）；与 media / voice 互斥。只有机械命令（/eh）会出站文件，模型工具面没有它。 */
  file?: string;
}

export interface RecentMessage {
  text: string;
  at: number;
}

export interface EgressContext {
  limits: EgressLimits;
  now: number;
  recent: readonly RecentMessage[];
  secrets: readonly string[];
  /**
   * 单条文本最多几「段」（按标点 / 换行 / 空格切，见 splitSpeakSegments）；缺省不限。
   * 只有群聊没被 @ 的自由接话轮的 say_words 会钉这个上限（FREE_SPEAK_MAX_SEGMENTS）。
   */
  maxSegments?: number;
}

export interface Rejection {
  code: RejectionCode;
  vars?: Record<string, string>;
  /** 第几条出的问题，从 0 开始。 */
  index?: number;
}

export const REJECTION_CODES = [
  "empty",
  "too_long",
  "too_many_segments",
  "markdown",
  "secret",
  "duplicate",
  "provenance",
  "media_outside",
  "media_missing",
  "media_type",
  "media_big",
  "media_magic",
  "voice_with_media",
  "file_with_media",
] as const;

export type RejectionCode = (typeof REJECTION_CODES)[number];

/**
 * 群聊没被 @ 的自由接话轮，单次 say_words 最多说几段；被 @ / 私聊 / 没有 trigger 的轮不限。
 * 「一段」= 被标点、换行或空格（含聊天常用的 ~ / ～）隔开的一截，连续与首尾分隔符不产生空段。
 */
export const FREE_SPEAK_MAX_SEGMENTS = 6;

/** 切段规则：空白、任何 Unicode 标点，外加 ~ / ～（二者是 Sm 符号，不在 \p{P} 里）。 */
const SEGMENT_SEPARATOR = /[\s\p{P}~～]+/u;

/** 受保护字符换成私有区占位符后要掩掉的分隔符：标点 + 波浪号（URL 体里没有空白）。 */
const SEGMENT_PUNCT = /[\p{P}~～]/gu;

/**
 * 原子 URL：ASCII URL 字符集（与 seen-links.ts extractLinks 同款，但不含括号，免得吞掉外层括注；
 * 大小写不敏感，HTTPS:// 也算），尾部的英文句末标点留在链接外照常分隔。
 */
const URL_ATOM = /https?:\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+/gi;
const URL_TAIL_PUNCT = /[.,!?;:]+$/;

/**
 * 成对引号 / 书名号 / 括号：迭代剥除开闭符号本身（内部正文保留，内部的分隔符照常切段）；
 * 直引号 '…' 不夹在英文字母中间才算配对（don't 不算）。
 */
const PAIRED_WRAPS: readonly RegExp[] = [
  /《([^《》]*)》/g,
  /〈([^〈〉]*)〉/g,
  /「([^「」]*)」/g,
  /『([^『』]*)』/g,
  /“([^“”]*)”/g,
  /‘([^‘’]*)’/g,
  /（([^（）]*)）/g,
  /\(([^()]*)\)/g,
  /【([^【】]*)】/g,
  /\[([^\[\]]*)\]/g,
  /"([^"]*)"/g,
  /(?<![A-Za-z])'([^']*)'(?![A-Za-z])/g,
];
const PAIR_STRIP_ROUNDS = 8;

/** 数字内标点、千分位逗号、紧跟数字的百分号、字母数字间的连字符与撇号、中英字母间单个排版空格、
 * 字母与数字之间的单个空格（型号词如「V4.1 Flash」「GPT 5」）、英文字母间的单个空格（「Jump Festa」「API Key」等英文词组，
 * 避免一句正常吐槽被切成 >上限 段反复拒发）、非时刻数字与汉字间的单个空格（「5 小时额度」「2026 年」）：不切段。 */
const INLINE_KEEP: readonly RegExp[] = [
  // 须排在数字内标点规则之前：冒号尚未被掩码，才能识别「12:30 见」这类时刻并照常切
  // （`GPT-5 别` 同理：连字符也属词内标点，一并排除）
  /(?<![:：.\-]\d\d?)(?<=\d) (?=\p{Script=Han})/gu,
  /(?<=\d)[.:/\-~～](?=\d)/g,
  /(?<=\d),(?=\d{3}(?!\d))/g,
  /(?<=\d)[%％]/g,
  /(?<=[A-Za-z0-9])-(?=[A-Za-z0-9])/g,
  /(?<=[A-Za-z])'(?=[A-Za-z])/g,
  /(?<=[A-Za-z]) (?=[A-Za-z])/g,
  /(?<=[\p{Script=Han}]) (?=[A-Za-z])/gu,
  /(?<=[A-Za-z]) (?=[\p{Script=Han}])/gu,
  /(?<=[A-Za-z]) (?=\d)/gu,
  /(?<=\d) (?=[A-Za-z])/gu,
];

/** 把受保护字符换成私有区（PUA）占位符：既非空白也非标点，切段正则切不动；切完再逐段还原。 */
class SegmentProtector {
  private readonly toMask = new Map<string, string>();
  private readonly fromMask = new Map<string, string>();

  mask(ch: string): string {
    let masked = this.toMask.get(ch);
    if (masked === undefined) {
      masked = String.fromCharCode(0xe000 + this.toMask.size);
      this.toMask.set(ch, masked);
      this.fromMask.set(masked, ch);
    }
    return masked;
  }

  /** 掩掉一段文本里的全部分隔符（用于 URL 体）。 */
  maskPunct(text: string): string {
    return text.replace(SEGMENT_PUNCT, (sep) => [...sep].map((ch) => this.mask(ch)).join(""));
  }

  restore(text: string): string {
    return text.replace(/[\ue000-\uf8ff]/g, (ch) => this.fromMask.get(ch) ?? ch);
  }
}

/**
 * 把一条待发文本按「段」切开：
 * 1. 先保护 URL —— http(s) 链接整体是一个原子 token，不因内部 : / . ? = & - _ 切段，
 *    链接末尾紧跟的 . , ! ? ; : 留在链接外参与分隔；
 * 2. 再迭代剥除成对引号 / 书名号 / 括号的开闭符号（保留内部正文，最多 8 轮直至稳定），
 *    这样《三体》「没问题」不会被符号本身切碎，但引号内部的逗号 / 空格 / 换行仍照常切段；
 * 3. 再保护数字内标点（12:30 / 3.5 / 2026-12-15 / 3/4 / 3~5）、千分位（1,000）、紧跟数字的
 *    百分号（80%）、字母数字间的连字符（GPT-5）与字母间撇号（don't）；
 * 4. 最后按 /[\s\p{P}~～]+/u 切分并过滤空串。
 */
export function splitSpeakSegments(text: string): string[] {
  const protector = new SegmentProtector();
  // 1. URL 原子化：整段 URL 体用单码点掩码，避免边界暴露 [A-Za-z]；尾部句末标点留在链接外
  let masked = text.replace(URL_ATOM, (match) => {
    const tail = URL_TAIL_PUNCT.exec(match)?.[0] ?? "";
    const body = tail.length === 0 ? match : match.slice(0, -tail.length);
    return protector.mask(body) + tail;
  });
  // 2. 成对引号 / 书名号 / 括号：迭代剥除开闭符号本身（嵌套靠多轮收敛）
  for (let round = 0; round < PAIR_STRIP_ROUNDS; round++) {
    const next = PAIRED_WRAPS.reduce((acc, re) => acc.replace(re, "$1"), masked);
    if (next === masked) break;
    masked = next;
  }
  // 3. 数字内标点 / 千分位 / 百分号 / 词内连字符、撇号与英文词间单空格：不切
  for (const re of INLINE_KEEP) masked = masked.replace(re, (match) => protector.mask(match));
  // 4. 切段：首尾与连续分隔符不产生空段
  return masked
    .split(SEGMENT_SEPARATOR)
    .filter(Boolean)
    .map((segment) => protector.restore(segment));
}

/** 一条文本按 splitSpeakSegments 切出来几段。 */
export function countSpeakSegments(text: string): number {
  return splitSpeakSegments(text).length;
}

/** 群聊没被 @ 的自由接话轮，单条气泡最多几个字（链接不计入）；被 @ / 私聊 / 回注 / 无 trigger 的轮不限。 */
export const FREE_SPEAK_MAX_CHARS = 40;

/** 自由拍字数统计：先抹掉整条 http(s) 链接（机械字段，不占字数），再按 Unicode 码点计。 */
export function countFreeSpeakChars(text: string): number {
  return [...text.replace(URL_ATOM, "").trim()].length;
}

/** 一条超限气泡的定位信息：index 为 0-based 全局下标，preview 为压平空白后的前 10 码点，length 为计链接豁免后的字数。 */
export interface FreeSpeakTooLongItem { readonly index: number; readonly preview: string; readonly length: number; }
const FREE_SPEAK_PREVIEW_MAX = 10;

/** 收集本次调用里全部超过 maxChars 的气泡（逐条列出，不做短路），供调用方一次性回报给模型。 */
export function findFreeSpeakTooLongBubbles(bubbles: readonly string[], maxChars = FREE_SPEAK_MAX_CHARS): FreeSpeakTooLongItem[] {
  const out: FreeSpeakTooLongItem[] = [];
  for (const [index, bubble] of bubbles.entries()) {
    const length = countFreeSpeakChars(bubble);
    if (length <= maxChars) continue;
    const points = [...bubble.replace(/\s+/g, " ").trim()];
    const preview = points.length > FREE_SPEAK_PREVIEW_MAX ? `${points.slice(0, FREE_SPEAK_PREVIEW_MAX).join("")}…` : points.join("");
    out.push({ index, preview, length });
  }
  return out;
}

/** null 表示放行。 */
export function validateOutbound(intent: EgressIntent, ctx: EgressContext): Rejection | null {
  const messages = (intent.messages ?? []).map((m) => (m ?? "").trim());

  // 出口拆成四个工具后，无字发图/发语音/发文件是常态：只有「无字 && 无 media && 无 voice && 无 file」才算空消息。
  // 每轮开口次数的门禁不在这里（quota 已删），由 say-shared 的轮闸统一管。
  if (messages.length === 0 && intent.media === undefined && intent.voice === undefined && intent.file === undefined) return { code: "empty" };

  for (const [index, text] of messages.entries()) {
    const single = validateOne(text, ctx);
    if (single) return { ...single, index };
    if (ctx.recent.some((m) => sameText(m.text, text))) return { code: "duplicate", index };
  }

  if (intent.media !== undefined && intent.voice !== undefined) return { code: "voice_with_media" };
  if (intent.file !== undefined && (intent.media !== undefined || intent.voice !== undefined)) return { code: "file_with_media" };
  if (intent.media !== undefined) {
    const media = validateMedia(intent.media, ctx.limits);
    if (media) return media;
  }
  if (intent.voice !== undefined) {
    const voice = validateVoice(intent.voice, ctx.limits);
    if (voice) return voice;
  }
  if (intent.file !== undefined) {
    const file = validateFile(intent.file, ctx.limits);
    if (file) return file;
  }

  return null;
}

function validateOne(text: string, ctx: EgressContext): Rejection | null {
  if (text.length === 0) return { code: "empty" };
  if (text.length > ctx.limits.maxChars) {
    return { code: "too_long", vars: { length: String(text.length), limit: String(ctx.limits.maxChars) } };
  }
  // 段数上限（只有自由接话轮的 say_words 钉了 maxSegments）：超出以 too_many_segments 回模型压短重写
  if (ctx.maxSegments !== undefined && Number.isFinite(ctx.maxSegments)) {
    const segments = countSpeakSegments(text);
    if (segments > ctx.maxSegments) {
      return { code: "too_many_segments", vars: { count: String(segments), limit: String(ctx.maxSegments) } };
    }
  }

  const markup = findMarkup(text);
  if (markup) return { code: "markdown", vars: { what: markup } };

  const secret = findSecret(text);
  if (secret) return { code: "secret", vars: { what: secret } };

  const overlap = findProvenanceLeak(text, ctx.secrets);
  if (overlap) return { code: "provenance", vars: { overlap: String(overlap) } };

  return null;
}


const MARKUP_RULES: readonly [RegExp, string][] = [
  [/^#{1,6}\s/m, "markdown 标题"],
  [/```/, "代码块"],
  [/^\s*([-*+]|\d+[.)])\s/m, "列表"],
  [/^\s*\|.*\|\s*$/m, "表格"],
  [/\*\*[^*\n]+\*\*/, "加粗"],
  [/^>\s/m, "引用块"],
];

function findMarkup(text: string): string | null {
  for (const [re, what] of MARKUP_RULES) if (re.test(text)) return what;
  return null;
}

const SECRET_RULES: readonly [RegExp, string][] = [
  [/sk-[A-Za-z0-9_-]{8,}/, "里面有疑似 API key"],
  [/\/(Users|home)\/[^\s，。]+/, "里面有本机绝对路径"],
  [/~\/[^\s，。]+/, "里面有本机路径"],
  [/\bey[A-Za-z0-9_-]{10,}\./, "里面有疑似 token"],
  [/\bBearer\s+[A-Za-z0-9._-]{10,}/, "里面有鉴权头"],
];

function findSecret(text: string): string | null {
  for (const [re, what] of SECRET_RULES) if (re.test(text)) return what;
  return null;
}

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const VOICE_EXT = new Set([".wav", ".mp3", ".silk", ".amr"]);
const MAGIC: readonly Buffer[] = [
  Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  Buffer.from([0xff, 0xd8, 0xff]),
  Buffer.from("GIF8"),
];

/** lexical 围栏之后的符号链接复检：链接分量或 realpath 越界都按越界拒；不存在交给调用方的存在性检查。 */
function fencedMediaOrOutside(root: string, full: string): boolean {
  const fence = fenceReadablePath(root, full);
  return !fence.ok && fence.reason !== "missing";
}

/** 文件围栏校验只用得到这两个上限：媒体根与单文件大小上限（validateFile 的入参形状）。 */
export type FileFenceLimits = Pick<EgressLimits, "mediaRoot" | "maxMediaBytes">;

/**
 * 媒体 / 语音 / 文件共用的文件围栏校验，按固定顺序判定：
 * lexical 围栏 → 符号链接复检 → 后缀白名单（仅 `opts.exts` 存在时）→ `statSync`（必须是普通文件、不超 `maxMediaBytes`）
 * → `opts.rejectEmpty` 为真时拒绝 0 字节空文件 → `opts.checkMagic` 为真时再读文件头 16B 校验图片 magic；
 * `stat` / `open` / `read` 任一失败一律归 `media_missing`。
 */
function validateFencedFile(
  rawPath: string,
  limits: FileFenceLimits,
  opts: { exts?: ReadonlySet<string>; checkMagic?: boolean; rejectEmpty?: boolean },
): Rejection | null {
  const root = resolve(limits.mediaRoot);
  const full = resolve(root, rawPath);
  if (full !== root && !full.startsWith(root + sep)) return { code: "media_outside" };
  if (fencedMediaOrOutside(root, full)) return { code: "media_outside" };

  if (opts.exts) {
    const ext = extname(full).toLowerCase();
    if (!opts.exts.has(ext)) return { code: "media_type", vars: { ext: ext || "(无)" } };
  }

  try {
    const st = statSync(full);
    if (!st.isFile()) return { code: "media_missing" };
    if (opts.rejectEmpty && st.size === 0) return { code: "media_missing" };
    if (st.size > limits.maxMediaBytes) {
      return { code: "media_big", vars: { size: (st.size / 1048576).toFixed(1) } };
    }
    if (opts.checkMagic) {
      const buf = Buffer.alloc(16);
      const fd = openSync(full, "r");
      let bytesRead = 0;
      try {
        bytesRead = readSync(fd, buf, 0, 16, 0);
      } finally {
        closeSync(fd);
      }
      const head = buf.subarray(0, bytesRead);
      const isImage =
        MAGIC.some((sig) => head.subarray(0, sig.length).equals(sig)) ||
        (head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP");
      if (!isImage) return { code: "media_magic" };
    }
  } catch {
    return { code: "media_missing" };
  }
  return null;
}

/** 判断一个媒体（图片）路径能否发出去：围栏 + 图片后缀白名单 + 文件头 magic。look 工具读图走自己的 `fenceReadablePath` 围栏，不经这里。 */
export function validateMedia(rawPath: string, limits: EgressLimits): Rejection | null {
  return validateFencedFile(rawPath, limits, { exts: IMAGE_EXT, checkMagic: true });
}

/** 语音文件校验：必须在 mediaRoot 内、是允许的音频后缀、存在且不超上限；不校验图片 magic。 */
export function validateVoice(rawPath: string, limits: EgressLimits): Rejection | null {
  return validateFencedFile(rawPath, limits, { exts: VOICE_EXT });
}

/** 媒体根内只进不出的禁区（相对首段）：浏览器截屏与待收表情包目录，与沙盒透明同步 / 成品提取的硬封禁同口径。 */
const FILE_FORBIDDEN_DIRS: ReadonlySet<string> = new Set(["browser", "meme-inbox"]);

/** `full` 是否落在 `root` 下的禁区首段内（root 之外一律 false，交给越界判定）；小写折叠——macOS / OrbStack 默认大小写不敏感，`BROWSER/x` 与 `browser/x` 是同一个文件。 */
function insideForbiddenMediaDir(root: string, full: string): boolean {
  const first = relative(root, full).split(sep)[0]?.toLowerCase();
  return first !== undefined && first !== ".." && FILE_FORBIDDEN_DIRS.has(first);
}

/**
 * 禁区判定按词法 + realpath 双侧比：`browser/x` 这类字面路径一眼可见；媒体根内的符号链接指向禁区时
 * realpath 仍在媒体根内（fenceReadablePath 不拒），必须再按 realpath 比一次。根或目标不可解算时交给后续存在性检查。
 */
function landsInForbiddenMediaDir(root: string, full: string): boolean {
  if (insideForbiddenMediaDir(root, full)) return true;
  try {
    return insideForbiddenMediaDir(realpathSync(root), realpathSync(full));
  } catch {
    return false;
  }
}

const GLOBAL_MEDIA_ROOT_DIRS: ReadonlySet<string> = new Set(["memes", "personas"]);

export type OutboundTargetResult =
  | { ok: true; root: string; full: string; real: string; fromLegacy: boolean }
  | { ok: false; reason: "meme_inbox" | "outside" | "missing" | "link" };

/**
 * 双根出站路径解析器（`say_media`、`say_voice`、`commands/eh.ts` 与 `emit.ts` 共用，覆盖 `media` / `voice` / `file`）：
 *  - `meme-inbox/*`：硬拒（`meme_inbox`）；
 *  - `memes/*` 与 `personas/*`：直走全局 `mediaRoot`；
 *  - 其余相对路径（含本会话 `browser/<runId>/step-NN.png`）：走当前会话 `chatSandboxRoot`，
 *    仅 `missing` 时对 `LEGACY_FALLBACK_MEDIA_DIRS`（不含 `browser/`）只读回退旧全局 `mediaRoot`。
 *    非法/缺失 `chatKey` 一律 fail-closed 返回 `outside`。
 */
export function resolveOutboundTarget(opts: {
  sandboxRoot?: string;
  mediaRoot: string;
  chatKey?: string;
  relPath: string;
}): OutboundTargetResult {
  if (typeof opts.relPath !== "string" || opts.relPath.includes("\0")) {
    return { ok: false, reason: "outside" };
  }
  const normalized = opts.relPath.trim().replaceAll("\\", "/");
  if (normalized.length === 0 || normalized.startsWith("/")) {
    return { ok: false, reason: "outside" };
  }
  const parts = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (parts.length === 0 || parts.some((s) => s === "..")) {
    return { ok: false, reason: "outside" };
  }
  const firstSeg = parts[0]!.toLowerCase();
  if (firstSeg === "meme-inbox") {
    return { ok: false, reason: "meme_inbox" };
  }
  const mediaRootResolved = resolve(opts.mediaRoot);
  if (GLOBAL_MEDIA_ROOT_DIRS.has(firstSeg)) {
    const full = resolve(mediaRootResolved, normalized);
    if (full !== mediaRootResolved && !full.startsWith(mediaRootResolved + sep)) {
      return { ok: false, reason: "outside" };
    }
    const fence = fenceReadablePath(mediaRootResolved, full);
    if (!fence.ok) return fence;
    return { ok: true, root: mediaRootResolved, full, real: fence.real, fromLegacy: false };
  }
  const chatRoot = chatSandboxRoot(effectiveSandboxRoot(opts.sandboxRoot, mediaRootResolved), opts.chatKey);
  if (!chatRoot) {
    return { ok: false, reason: "outside" };
  }
  return resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: mediaRootResolved, relPath: normalized });
}

/**
 * 通用文件能否发出去：媒体根 lexical 围栏 → `browser/` / `meme-inbox/` 禁区（词法 + realpath 双侧）
 * → 符号链接复检 → 普通非空文件且不超 `maxMediaBytes`；任意后缀与无后缀一律放行，不校验图片 magic。
 */
export function validateFile(rawPath: string, limits: FileFenceLimits): Rejection | null {
  const root = resolve(limits.mediaRoot);
  const full = resolve(root, rawPath);
  if (full !== root && !full.startsWith(root + sep)) return { code: "media_outside" };
  if (landsInForbiddenMediaDir(root, full)) return { code: "media_outside" };
  return validateFencedFile(rawPath, limits, { rejectEmpty: true });
}

/**
 * 待发文本与 secret 的最长连续重合长度，达到阈值即判为抄写。
 *
 * 链接豁免（2026-11-05）：出口白名单**要求**模型原样抄本轮工具结果里的 canonical 链接
 * （`https://www.bilibili.com/video/BV…` 有 40+ 字符），这与「不许抄工具结果」直接冲突——
 * 线上出现过模型连改 6 次都被拒、最后只好只发 BV 号的事故。所以比对前先把两侧的 http(s)
 * 链接整体抹掉：链接是机械字段，不算抄写；正文措辞照旧要自己写。
 *
 * 预筛（2026-12-17 审查修复 F-b96873dcf67e）：DP 是 O(n·m)，模型上万字 say_words × 40 条 4,000 字
 * secret 会同步阻塞主事件循环数秒。比对前先用 16 字 n-gram 哈希索引做一遍 O(n + m) 预筛：所有
 * secret 的 16 字窗口（固定步长）建成一张表，正文逐位置查表；一条 secret 的任何窗口都没在正文里
 * 出现 = 它与正文的最长公共子串必然短于 minOverlap，直接跳过 DP。只有命中候选的 secret 才进 DP 精判。
 */
export function findProvenanceLeak(text: string, secrets: readonly string[], minOverlap = 24): number | null {
  const maskedText = maskUrls(text);
  if (maskedText.length < minOverlap) return null;
  for (const masked of prefilterSecretCandidates(maskedText, secrets, minOverlap)) {
    const n = longestCommonSubstring(maskedText, masked, minOverlap);
    if (n >= minOverlap) return n;
  }
  return null;
}

/** 预筛窗口长度：任何长度 ≥ minOverlap（缺省 24）的公共子串都包含一个完整窗口（见 stride 推导）。 */
const PREFILTER_WINDOW = 16;

/**
 * O(n + m) 预筛：返回可能存在 ≥ minOverlap 公共子串的（已抹链接）secret，顺序与入参一致。
 *
 * 正确性：secret 按固定步长 stride 索引 window 字窗口，正文按步长 1 逐位置查表。设公共子串落在
 * secret 的 [a, a+L)（L ≥ minOverlap）：下一个被索引的窗口起点 j 满足 a ≤ j ≤ a + stride − 1，
 * 窗口完整落在公共子串内只需 j + window ≤ a + L，即 L ≥ stride + window − 1；取
 * stride = minOverlap − window 得 L ≥ minOverlap − 1，恒成立。于是任何 ≥ minOverlap 的公共子串
 * 必让对应 secret 成为候选；候选误报（窗口命中但重合不足 minOverlap）由随后的 DP 精判兜住。
 * minOverlap ≤ window 时退化为步长 1 的全量 n-gram。
 */
function prefilterSecretCandidates(text: string, secrets: readonly string[], minOverlap: number): string[] {
  const window = Math.max(1, Math.min(PREFILTER_WINDOW, minOverlap));
  const stride = Math.max(1, minOverlap - window);
  const masked: string[] = [];
  const index = new Map<string, number[]>();
  for (const secret of secrets) {
    if (!secret) continue;
    const m = maskUrls(secret);
    if (m.length < minOverlap) continue;
    const id = masked.push(m) - 1;
    for (let j = 0; j + window <= m.length; j += stride) {
      const gram = m.slice(j, j + window);
      const bucket = index.get(gram);
      if (bucket === undefined) index.set(gram, [id]);
      // 同一 secret 内重复出现的窗口只记一次（secret 顺序处理，桶内 id 单调不降，只需比较末项）
      else if (bucket[bucket.length - 1] !== id) bucket.push(id);
    }
  }
  if (masked.length === 0) return [];
  const hit = new Uint8Array(masked.length);
  for (let i = 0; i + window <= text.length; i++) {
    const bucket = index.get(text.slice(i, i + window));
    if (bucket === undefined) continue;
    for (const id of bucket) hit[id] = 1;
  }
  const out: string[] = [];
  for (let id = 0; id < masked.length; id++) if (hit[id] === 1) out.push(masked[id]!);
  return out;
}

/** 把 http(s) 链接替换成单个空格（保留其余文本的相对顺序）。 */
function maskUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s，。！？、；）)】」』"']+/gi, " ");
}

/** 经典 DP，使用 Uint32Array 防超长输入溢出，达到 stopAt 立即早退。 */
export function longestCommonSubstring(a: string, b: string, stopAt?: number): number {
  if (a.length === 0 || b.length === 0 || (stopAt !== undefined && stopAt <= 0)) return 0;
  if (a === b) return stopAt !== undefined && Number.isFinite(stopAt) ? Math.min(a.length, stopAt) : a.length;
  let prev = new Uint32Array(b.length + 1);
  let cur = new Uint32Array(b.length + 1);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      if (a.charCodeAt(i - 1) === b.charCodeAt(j - 1)) {
        const v = prev[j - 1] + 1;
        cur[j] = v;
        if (v > best) {
          best = v;
          if (stopAt !== undefined && best >= stopAt) return best;
        }
      } else {
        cur[j] = 0;
      }
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return best;
}

const DUPLICATE_CONTAIN_MIN_CHARS = 8;
const DUPLICATE_OVERLAP_MIN_CHARS = 10;

function sameText(a: string, b: string): boolean {
  const na = normalize(a);
  const nb = normalize(b);
  if (na.length === 0 || nb.length === 0) return false;
  if (na === nb) return true;
  // 子串 / 长连续重合检测先剥离 URL，避免两条不同话里附带同一条合法链接被误判复读
  const pa = normalize(maskUrls(a));
  const pb = normalize(maskUrls(b));
  const shorter = pa.length <= pb.length ? pa : pb;
  const longer = pa.length <= pb.length ? pb : pa;
  if (shorter.length >= DUPLICATE_CONTAIN_MIN_CHARS && longer.includes(shorter)) return true;
  if (shorter.length >= DUPLICATE_OVERLAP_MIN_CHARS && longestCommonSubstring(pa, pb, DUPLICATE_OVERLAP_MIN_CHARS) >= DUPLICATE_OVERLAP_MIN_CHARS) {
    return true;
  }
  return false;
}

function normalize(text: string): string {
  return text.replace(/[\s，。！？、,.!?~～…♪♡]/g, "").toLowerCase();
}
