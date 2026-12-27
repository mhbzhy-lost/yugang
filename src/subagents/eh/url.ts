/**
 * EH 链接围栏（零 I/O）：域名判定、起点链接规范化与派单任务长度上限。
 *  - `isEhDomainUrl`：只看域名不看路径，任何 EH 站点链接都不得流进普通有网浏览器 / 主鱼 seen-links；
 *  - `canonicalEhUrl`：只认画廊（/g/）与阅读页（/s/）并返回规范链接，其余一律 undefined。
 * 与内核白名单同一事实源（eh-http 的 EH_HOST_RULES_HTML：e-hentai.org / exhentai.org 及其子域，后缀伪造拒绝）。
 */
import { isAllowedEhHost } from "../../tools/eh_browse/eh-http.ts";
import { parseEhGalleryUrl, parseEhReaderUrl } from "../../tools/eh_browse/parser.ts";

/** 派单任务正文上限（码点）：/eh 命令与主鱼派单共用同一道闸，超限即拒。 */
export const EH_DISPATCH_TASK_MAX = 1000;

/**
 * EH 域名判定：去首尾空白与方括号后经 new URL 取主机名。
 * 只看域名不看路径：任何 EH 站点链接（含 /tag/ /uploader/ 等非法子路径）都不得流进普通有网浏览器。
 */
export function isEhDomainUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed) return false;
  let host: string;
  try {
    host = new URL(trimmed).hostname;
  } catch {
    return false;
  }
  return isAllowedEhHost(host, "html");
}

/**
 * 起点链接围栏：只认 e-hentai.org / exhentai.org 的画廊（/g/<gid>/<token>/）或阅读页（/s/<ptoken>/<gid>-<page>），
 * 返回规范链接；非字符串 / 空 / 别的站点或路径一律 undefined。模型偶尔把链接包在方括号里，先剥掉。
 */
export function canonicalEhUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed) return undefined;
  return parseEhGalleryUrl(trimmed)?.canonicalUrl ?? parseEhReaderUrl(trimmed)?.canonicalUrl;
}
