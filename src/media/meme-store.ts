/**
 * 表情包库的读写入口：<mediaRoot>/memes/index.json 与 memes/ 下的图片文件。
 *
 * 为什么集中到这里：索引是「读全量 → 改一条 → 写回全量」，而现在有两个写入方
 * （主人在对话里用 meme_add 收本地图、群里 GIF 自动收图也会落到同一个 meme_add），
 * 读改写撞在一起就会互相覆盖丢条目。所以写入统一走本模块的串行队列，
 * 落盘用「临时文件 + rename」原子替换：要么是旧索引，要么是新索引，不存在半截文件。
 *
 * 这里不放 src/tools：它没有模型可调用的语义，只是文件与索引的实现细节。
 *
 * 写入原语三件：addMeme（收图）/ updateMeme（改描述与标签）/ removeMeme（删图）。
 * 三者都把 caption / tags 先过 sanitizeMemeMetaText 再落库：这两项是模型写的、会在以后每一轮
 * 检索时重新见模型，不净化就等于一条能跨轮存活的后门。历史条目缺 md5 的，由 addMeme 顺带
 * 一次性补全（backfillMissingMd5），不用每次重算全库指纹。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { extname, join, resolve, sep } from "node:path";
import { writeJsonAtomic } from "../lib/fs.ts";
import { BIDI_RE, CONTROL_RE, ZERO_WIDTH_RE } from "../lib/redact.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { DEFAULT_LIMITS } from "../egress/policy.ts";
import { readFileHead } from "./image-ops.ts";

export interface MemeEntry {
  file: string;
  /** 内容指纹（历史条目可能缺这一项，读取侧按可选处理）。 */
  md5?: string;
  caption: string;
  tags: string[];
  at: number;
}

/** 表情包认的图片格式（与出口、收图、look 的白名单一致）。 */
export const MEME_EXT: ReadonlySet<string> = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

/** 图片文件头（与出口的媒体校验同一套）：只看扩展名会被改名的文本骗过去。 */
const IMAGE_MAGIC: readonly Buffer[] = [
  Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  Buffer.from([0xff, 0xd8, 0xff]),
  Buffer.from("GIF8"),
];

function looksLikeImage(head: Buffer): boolean {
  if (IMAGE_MAGIC.some((sig) => head.subarray(0, sig.length).equals(sig))) return true;
  // WebP：RIFF....WEBP
  return head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP";
}

/** 收图来源被拒的理由，由调用方翻成 prompt/messages.md 里的文案。 */
export type MemeSourceCode = "missing" | "type" | "outside" | "link" | "big" | "magic";

export type MemeSourceCheck = { ok: true; file: string } | { ok: false; code: MemeSourceCode };

/**
 * 收图来源的机械校验（fail closed）：媒体目录围栏 → 扩展名 → lstat 拒符号链接 →
 * realpath 再围一次（防目录链接逃逸）→ 大小 → 图片文件头。
 *
 * 为什么每一步都要：meme-inbox/ 是主人本地放图的固定目录，inbound/ 是群友的图；
 * 只要有一环凭扩展名放行，一条 `inbound/x.gif -> /etc/passwd` 就能被收进库。
 * 返回的 `file` 是 realpath，调用方应当用它继续读写（不再被链接换掉）。
 */
export function checkMemeSource(mediaRoot: string, ref: string, maxBytes: number): MemeSourceCheck {
  const root = resolve(mediaRoot);
  const full = resolve(root, ref);
  if (full !== root && !full.startsWith(root + sep)) return { ok: false, code: "outside" };
  if (!MEME_EXT.has(extname(full).toLowerCase())) return { ok: false, code: "type" };

  let real: string;
  try {
    const lstat = lstatSync(full);
    if (lstat.isSymbolicLink()) return { ok: false, code: "link" };
    if (!lstat.isFile()) return { ok: false, code: "type" };
    if (lstat.size > maxBytes) return { ok: false, code: "big" };
    real = realpathSync(full);
  } catch {
    return { ok: false, code: "missing" };
  }

  const realRoot = (() => {
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  })();
  if (real !== realRoot && !real.startsWith(realRoot + sep)) return { ok: false, code: "outside" };

  try {
    const stat = statSync(real);
    if (!stat.isFile()) return { ok: false, code: "type" };
    if (stat.size > maxBytes) return { ok: false, code: "big" };
    if (!looksLikeImage(readFileHead(real, 16))) return { ok: false, code: "magic" };
  } catch {
    return { ok: false, code: "missing" };
  }
  return { ok: true, file: real };
}

export function memeIndexPath(mediaRoot: string): string {
  return join(resolve(mediaRoot), "memes", "index.json");
}

/** 读索引（每次现读：索引就几 KB，带缓存会让刚收的图最多晚 60 秒才可搜）。 */
export function loadMemeIndex(mediaRoot: string): MemeEntry[] {
  const indexUrl = memeIndexPath(mediaRoot);
  if (!existsSync(indexUrl)) return [];
  try {
    const parsed = JSON.parse(readFileSync(indexUrl, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as MemeEntry[]) : [];
  } catch {
    return [];
  }
}

/** 写前读索引：存在但损坏/非数组时备份 .corrupt.<ts> 并抛错拒写，绝不清空原库。 */
export function loadMemeIndexForWrite(mediaRoot: string): MemeEntry[] {
  const indexUrl = memeIndexPath(mediaRoot);
  if (!existsSync(indexUrl)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(indexUrl, "utf8")) as unknown;
  } catch {
    const backup = `${indexUrl}.corrupt.${Date.now()}`;
    try {
      copyFileSync(indexUrl, backup);
    } catch {
      /* 尽力备份 */
    }
    throw new Error("meme_index_corrupt");
  }
  if (!Array.isArray(parsed)) {
    const backup = `${indexUrl}.corrupt.${Date.now()}`;
    try {
      copyFileSync(indexUrl, backup);
    } catch {
      /* 尽力备份 */
    }
    throw new Error("meme_index_corrupt");
  }
  return parsed as MemeEntry[];
}

export function md5OfFile(path: string): string {
  return createHash("md5").update(readFileSync(path)).digest("hex");
}

/** 库里有没有这份内容（GIF 自动收图在起模型轮之前先用它挡一次）。 */
export function hasMemeMd5(mediaRoot: string, md5: string): boolean {
  return loadMemeIndex(mediaRoot).some((e) => e.md5 === md5);
}

/**
 * 写入串行化：同一个索引文件的读改写排成一队，后来的写入一定能看到前一次的落盘结果。
 * 队列尾部吞掉失败（写失败只让调用方看到，不会把后面排队的人一起变成 rejected）。
 */
const queues = new Map<string, Promise<unknown>>();

export function withMemeStore<T>(mediaRoot: string, task: () => T | Promise<T>): Promise<T> {
  const key = memeIndexPath(mediaRoot);
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  queues.set(key, run.then(
    () => undefined,
    () => undefined,
  ));
  return run;
}

export interface AddMemeInput {
  mediaRoot: string;
  /** 可选源文件根目录（如当前会话沙盒根）；缺省与 mediaRoot 相同。 */
  sourceRoot?: string;
  /** 源文件（绝对路径或相对 sourceRoot 的引用）；来源校验在这里再做一次，不信调用方。 */
  source: string;
  caption: string;
  tags: readonly string[];
  now?: number;
  /** 单张上限：与出口的 maxMediaBytes 同一个数，缺省取出口默认值。 */
  maxBytes?: number;
}

export type AddMemeResult =
  | { status: "added"; entry: MemeEntry; count: number }
  | { status: "duplicate"; entry: MemeEntry }
  | { status: "rejected"; code: MemeSourceCode };

/** 大小写无关去重（保留首次出现的写法），同时去掉空白项。 */
export function dedupeMemeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** caption 与单个 tag 的落库长度上限（按码点计）。 */
export const MEME_CAPTION_MAX = 60;
export const MEME_TAG_MAX = 24;

const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;

/**
 * 表情包元数据落库净化：中和伪造的宿主控制帧 → 剔双向排版 / 零宽 / 控制字符 → 剔 URL →
 * 折叠空白 → 按码点截断。caption 与 tags 会在以后每一轮检索时重新见模型，所以这里比
 * sanitizeExternalText 更狠：链接一律不留（表情包描述没有必须带外链的理由）。
 */
export function sanitizeMemeMetaText(raw: string, maxLen: number): string {
  if (!raw) return "";
  const cleaned = neutralizeSpoofedHostTags(raw)
    .replace(BIDI_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(CONTROL_RE, "")
    .replace(URL_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, Math.max(0, maxLen)).join("");
}

function sanitizeMemeTags(tags: readonly string[]): string[] {
  return dedupeMemeTags(tags.map((t) => sanitizeMemeMetaText(t, MEME_TAG_MAX)));
}

/** 库内文件只认裸文件名：带路径分隔符 / 空名 / `.` `..` 的一律拒绝，防穿越。 */
function isBareMemeFile(file: unknown): file is string {
  return typeof file === "string" && file.length > 0 && file !== "." && file !== ".." && !file.includes("/") && !file.includes("\\");
}

/** memes/<file> 的绝对路径（裸文件名 + 解析后仍在 memes/ 里才算数）。 */
function resolveMemeFile(memesDir: string, file: unknown): string | undefined {
  if (!isBareMemeFile(file)) return undefined;
  const dir = resolve(memesDir);
  const full = resolve(dir, file);
  return full.startsWith(dir + sep) ? full : undefined;
}

function memesDirOf(mediaRoot: string): string {
  return join(resolve(mediaRoot), "memes");
}

/**
 * 给历史条目补 md5：只处理缺 md5 且文件读得出来的条目，逐个 try/catch——文件丢了、
 * 被目录占住、读一半出错都不会让整次写入失败，也不编造指纹。原地改 entries，返回是否有改动
 * （调用方据此决定要不要写回）。全部补齐之后再跑是 O(N) 的空扫，不再读任何文件。
 */
export function backfillMissingMd5(memesDir: string, entries: MemeEntry[]): boolean {
  let changed = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || entry.md5) continue;
    const full = resolveMemeFile(memesDir, entry.file);
    if (!full) continue;
    try {
      if (!statSync(full).isFile()) continue;
      entry.md5 = md5OfFile(full);
      changed = true;
    } catch {
      /* 文件丢了 / 读不出来：留着下次再试 */
    }
  }
  return changed;
}

export function findMemeByFile(mediaRoot: string, file: string): MemeEntry | undefined {
  if (!isBareMemeFile(file)) return undefined;
  return loadMemeIndex(mediaRoot).find((e) => e.file === file);
}

export function findMemeByMd5(mediaRoot: string, md5: string): MemeEntry | undefined {
  return loadMemeIndex(mediaRoot).find((e) => e.md5 === md5);
}

/**
 * 收一张图：来源校验 → 按 md5 去重 → 读成内存 → 写进 memes/ → 原子替换 index.json。
 * 整个过程在串行队列里完成，所以并发收图不会丢条目。
 *
 * 校验放在队列里、内容以同一次读取的 bytes 为准：工具层扫过一遍之后再被换掉（TOCTOU）
 * 也没用——写进库的就是校验过的那份字节。
 */
export function addMeme(input: AddMemeInput): Promise<AddMemeResult> {
  return withMemeStore(input.mediaRoot, () => {
    const root = resolve(input.mediaRoot);
    const memesDir = join(root, "memes");
    const maxBytes = input.maxBytes ?? DEFAULT_LIMITS.maxMediaBytes;
    const check = checkMemeSource(input.sourceRoot ?? root, input.source, maxBytes);
    if (!check.ok) return { status: "rejected" as const, code: check.code };

    const bytes = readFileSync(check.file);
    if (bytes.length > maxBytes) return { status: "rejected" as const, code: "big" };
    if (!looksLikeImage(bytes.subarray(0, 16))) return { status: "rejected" as const, code: "magic" };

    const md5 = createHash("md5").update(bytes).digest("hex");
    const entries = loadMemeIndexForWrite(root);
    // 判重之前先给历史条目补 md5：老库里没指纹的同一张图才会被认出来，不会一收再收
    const healed = backfillMissingMd5(memesDir, entries);
    const existing = entries.find((e) => e.md5 === md5);
    if (existing) {
      // 补全结果要落盘（哪怕这次是判重），下一次就不用再读文件算指纹
      if (healed) writeJsonAtomic(memeIndexPath(root), entries, { indent: 1, trailingNewline: true });
      return { status: "duplicate" as const, entry: existing };
    }

    const ext = extname(check.file).toLowerCase();
    const file = `${md5.slice(0, 10)}${ext}`;
    mkdirSync(memesDir, { recursive: true });
    writeFileSync(join(memesDir, file), bytes);
    const entry: MemeEntry = {
      file,
      md5,
      caption: sanitizeMemeMetaText(input.caption, MEME_CAPTION_MAX),
      tags: sanitizeMemeTags(input.tags),
      at: input.now ?? Date.now(),
    };
    entries.push(entry);
    writeJsonAtomic(memeIndexPath(root), entries, { indent: 1, trailingNewline: true });
    return { status: "added" as const, entry, count: entries.length };
  });
}

export interface UpdateMemeInput {
  mediaRoot: string;
  /** 库内裸文件名（index.json 的 file 字段）；带路径分隔符或穿越的一律当 not_found。 */
  file: string;
  /** 整体替换描述。 */
  caption?: string;
  /** 整体替换标签（再接 appendTags）。 */
  tags?: readonly string[];
  /** 在替换后的标签之后追加（大小写无关去重）。 */
  appendTags?: readonly string[];
  /** 兼容字段：改标不算重新入库，at 保持首次入库时间。 */
  now?: number;
}

export type UpdateMemeResult =
  | { status: "updated"; entry: MemeEntry; previous: MemeEntry }
  | { status: "not_found"; file: string };

function cloneMemeEntry(entry: MemeEntry): MemeEntry {
  return { ...entry, tags: Array.isArray(entry.tags) ? [...entry.tags] : [] };
}

/**
 * 改一张已入库图的描述 / 标签：同 file 的历史重复条目顺带只留这一条，file / md5 / at 不动。
 * 没传的 caption / tags 沿用旧值，但沿用前同样过净化（触达即自愈：存量未清洗条目不得借改标继续带着伪宿主标签 / 外链）。
 * 索引原子替换，改一半断电只会看到旧索引或新索引。
 */
export function updateMeme(input: UpdateMemeInput): Promise<UpdateMemeResult> {
  const { file } = input;
  if (!isBareMemeFile(file)) return Promise.resolve({ status: "not_found", file });
  return withMemeStore(input.mediaRoot, () => {
    const root = resolve(input.mediaRoot);
    const entries = loadMemeIndexForWrite(root);
    const matches = entries.filter((e) => e.file === file);
    const first = matches[0];
    if (!first) return { status: "not_found" as const, file };

    const previous = cloneMemeEntry(first);
    const baseTags = sanitizeMemeTags(input.tags ?? previous.tags);
    const tags = input.appendTags ? dedupeMemeTags([...baseTags, ...sanitizeMemeTags(input.appendTags)]) : baseTags;
    const entry: MemeEntry = {
      file: previous.file,
      md5: previous.md5,
      caption: sanitizeMemeMetaText(input.caption ?? previous.caption, MEME_CAPTION_MAX),
      tags,
      at: previous.at,
    };

    const next: MemeEntry[] = [];
    let placed = false;
    for (const e of entries) {
      if (e.file !== file) {
        next.push(e);
        continue;
      }
      if (!placed) {
        next.push(entry);
        placed = true;
      }
    }
    writeJsonAtomic(memeIndexPath(root), next, { indent: 1, trailingNewline: true });
    return { status: "updated" as const, entry, previous };
  });
}

export interface RemoveMemeInput {
  mediaRoot: string;
  /** 库内裸文件名；带路径分隔符或穿越的一律当 not_found。 */
  file: string;
}

export type RemoveMemeResult =
  | { status: "removed"; entry: MemeEntry; removedEntries: number; count: number }
  | { status: "not_found"; file: string };

/**
 * 删一张图：索引里所有同 file 的条目一起清掉，先原子落盘索引，再删 memes/<file>。
 * 顺序不能反——中间崩了最多留一个没人引用的孤儿文件，不会留下指向空文件的悬空条目。
 */
export function removeMeme(input: RemoveMemeInput): Promise<RemoveMemeResult> {
  const { file } = input;
  if (!isBareMemeFile(file)) return Promise.resolve({ status: "not_found", file });
  return withMemeStore(input.mediaRoot, () => {
    const root = resolve(input.mediaRoot);
    const target = resolveMemeFile(memesDirOf(root), file);
    if (!target) return { status: "not_found" as const, file };
    const entries = loadMemeIndexForWrite(root);
    const first = entries.find((e) => e.file === file);
    if (!first) return { status: "not_found" as const, file };
    const keep = entries.filter((e) => e.file !== file);
    writeJsonAtomic(memeIndexPath(root), keep, { indent: 1, trailingNewline: true });
    rmSync(target, { force: true });
    return { status: "removed" as const, entry: cloneMemeEntry(first), removedEntries: entries.length - keep.length, count: keep.length };
  });
}
