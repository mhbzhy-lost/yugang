/**
 * 看图摘要纯内存有界 LRU（2026-12-21 群聊裁判视觉直读计划 Task 1）。
 *
 * 主鱼 `look`（普通 view 模式）成功看了一张 `inbound/*` 群图后，把进主会话前清洗过的视觉描述回写到这里；后续拍
 * 群聊旁听裁判（engage-planner）在 `[近期旁听]` / `[本拍新消息]` / 引用上下文里把 `[图片 inbound/xxx]` 展开为
 * `[图片 inbound/xxx：摘要]`，既免于重复发 base64 图，也根治「主鱼看过、裁判仍盲猜」的跨拍失忆。
 *
 * 不变量：
 *  - 纯内存、零落盘、零 SQLite 写入；进程重启即空（摘要只是旁听加速，丢了只是退回附图或裸占位符，不影响正确性）。
 *  - 仅认规范化 `inbound/<path>`（`isInboundImageRef`）：`meme-inbox/*`（主人本地待收目录）/ `browser/*`（登录态残留截屏）/
 *    `gen/*` 等绝不入缓存也不从缓存读出；`..` / `.` / 空段 / 反斜杠 / NUL / 控制字符 / 空白 / 零宽 bidi / 半角与全角冒号一律拒
 *    （冒号是为杜绝 `inbound/x.jpg：假摘要` 这种把摘要尾缀塞进 ref 的伪造形态）。
 *  - 摘要入库前过 `sanitizeImageDigest`：折叠换行空白、`sanitizeExternalText` + `neutralizeSpoofedHostTags` 清洗、按码点截断
 *    120、ASCII `[` / `]` 转全角 `［` / `］`——展开后的 `[图片 ref：摘要]` 永远是单层平衡括弧，图里 OCR 出的伪造宿主标签
 *    也进不了裁判上下文。
 */
import { sanitizeExternalText } from "../external/sanitize.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { hasInvisibleChars } from "../lib/redact.ts";

/** 缓存条目上限（进程级、纯内存；逐出最旧，命中提升保活）。 */
export const IMAGE_DIGEST_CACHE_MAX_ENTRIES = 500;

/** 单条摘要上限（码点）：视觉描述两三句话远到不了，只防失控长文。 */
export const IMAGE_DIGEST_MAX_CHARS = 120;

const INBOUND_PREFIX = "inbound/";

/** 引用内禁止出现的字符：反斜杠、C0/C1 控制字符、任意空白、半角 / 全角冒号（无 /g，可对同一串反复 test）。 */
const REF_FORBIDDEN_CHARS_RE = /[\\\u0000-\u001F\u007F-\u009F\s:：]/;

/**
 * 是否为规范化的 `inbound/<path>` 相对引用（QQ 适配器落盘到 `<mediaRoot>/inbound/` 的群图）。
 * 只做词法判定（零 I/O）：realpath / 符号链接 / 普通文件围栏由调用方在读盘前另行经 `resolveInlineImageRef` 核验。
 */
export function isInboundImageRef(ref: string): boolean {
  if (typeof ref !== "string" || !ref.startsWith(INBOUND_PREFIX)) return false;
  if (REF_FORBIDDEN_CHARS_RE.test(ref) || hasInvisibleChars(ref)) return false;
  const path = ref.slice(INBOUND_PREFIX.length);
  if (path.length === 0) return false;
  return path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * 清洗一条看图摘要：视觉描述是外部不可信文本（图里 OCR 出的第三方文本、伪造宿主标签、零宽 bidi 都可能夹带）。
 * 折叠换行与空白为单空格 → 中和伪造宿主标签 → 按码点截断 120 → 把残留的 ASCII `[` / `]` 转为全角 `［` / `］`，
 * 保证裁判侧展开后的 `[图片 ${ref}：${digest}]` 永远是单层平衡括弧。非字符串 / 空白输入返回空串。
 */
export function sanitizeImageDigest(text: string): string {
  const cleaned = neutralizeSpoofedHostTags(sanitizeExternalText(text, { maxLen: IMAGE_DIGEST_MAX_CHARS }));
  if (cleaned.length === 0) return "";
  return cleaned.replace(/\[/g, "［").replace(/\]/g, "］");
}

export interface ImageDigestCache {
  readonly maxEntries: number;
  readonly size: number;
  /** 命中返回清洗后的摘要并提升为最近使用；非 `inbound/*` 引用或未命中返回 undefined。 */
  get(ref: string): string | undefined;
  /** 回写摘要：非 `inbound/*` 引用忽略；入库前清洗，清洗后为空不入库；同 ref 覆盖并刷新新鲜度。 */
  record(ref: string, digest: string): void;
}

/** 有界 LRU（Map 插入序即访问序：命中 / 覆盖时删后重插到尾部，超上限从头部逐出最旧）。 */
export function createImageDigestCache(options: { maxEntries?: number } = {}): ImageDigestCache {
  const wanted = options.maxEntries;
  const maxEntries = Math.max(1, Number.isFinite(wanted) ? Math.floor(wanted as number) : IMAGE_DIGEST_CACHE_MAX_ENTRIES);
  const map = new Map<string, string>();
  return {
    maxEntries,
    get size() {
      return map.size;
    },
    get(ref) {
      if (!isInboundImageRef(ref)) return undefined;
      const hit = map.get(ref);
      if (hit === undefined) return undefined;
      map.delete(ref);
      map.set(ref, hit);
      return hit;
    },
    record(ref, digest) {
      if (!isInboundImageRef(ref)) return;
      const cleaned = sanitizeImageDigest(digest);
      if (!cleaned) return;
      map.delete(ref);
      map.set(ref, cleaned);
      while (map.size > maxEntries) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        map.delete(oldest.value);
      }
    },
  };
}
