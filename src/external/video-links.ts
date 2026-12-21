/**
 * B 站 canonical 链接的唯一定义（2026-11-05）。
 *
 * 为什么单独一份：链接既由 video 工具渲染给模型（它看过的视频必须能直接抄这条发出去），
 * 又由 say_words 的出口白名单按 BV 认（链接写法可能带 query / 尾斜杠，按字符串比会漏）。
 * 两处必须是同一套 URL 形与同一个 BV 提取规则，否则又会出现「看过了却发不出来」。
 *
 * 只认 bilibili.com 域（含子域）下的 /video/<BV>，其它域即使带 BV 字样也不算——
 * 白名单不能变成「任意站点 + 一个 BV」就能过。
 */

const VIDEO_URL_PREFIX = "https://www.bilibili.com/video/";
const OPUS_URL_PREFIX = "https://www.bilibili.com/opus/";

/** 视频 canonical 链接：`https://www.bilibili.com/video/<BV>`。 */
export function biliVideoUrl(bvid: string): string {
  return `${VIDEO_URL_PREFIX}${bvid}`;
}

/** 图文动态 canonical 链接：`https://www.bilibili.com/opus/<id>`。 */
export function biliOpusUrl(opusId: string): string {
  return `${OPUS_URL_PREFIX}${opusId}`;
}

/** 从 URL 里认 BV 号：只认 bilibili.com 域（含子域）+ `/video/` 路径，其它一律 undefined。 */
export function bvidOfUrl(url: string): string | undefined {
  if (!/^https?:\/\/(?:[a-z0-9-]+\.)*bilibili\.com\//i.test(url)) return undefined;
  return url.match(/BV[0-9A-Za-z]{10}/)?.[0];
}

/**
 * 严格版 BV 提取（bili_search 用）：用 URL 解析主机名，只认 http(s) +
 * bilibili.com（含子域）+ pathname 以 `/video/BV…` 开头；
 * av 号、/opus/、/read/、query 里夹带 BV、伪造域名一律 undefined。
 */
export function biliVideoBvidOfUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host !== "bilibili.com" && !host.endsWith(".bilibili.com")) return undefined;
  return parsed.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/)?.[1];
}

/** URL 字符边界：ASCII 可打印、非空白，且排除会截断链接的 `<> " ' ) ]`；任何非 ASCII 字符（中文 / 全角标点 / 省略号 / emoji）都终止匹配。 */
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"')\]\u0080-\uFFFF]+/gi;

/**
 * 从一段不可信正文里抽出全部严格 http(s) URL（在首个非 ASCII 字符处截断、再剥离末尾 ASCII 标点、经 URL 解析归一 scheme / host 大小写）。
 *
 * 为什么以 ASCII 为界：群友贴链接常紧贴中文评论或全角标点（`https://b23.tv/abc笑死`、`…BV1u6URz5Em4（快看）`、`…/abc。`、`…/abc…`），
 * 这些都不是链接的一部分；若吞进去会污染 pathname（BV 链接认不出、误判成外链），评论也会被当成链接吞掉（F-1f5d8db78d96）。
 * 裸域名（无 scheme）不匹配，不猜 scheme。
 */
function extractHttpUrls(text: string): URL[] {
  const out: URL[] = [];
  for (const match of text.matchAll(URL_IN_TEXT_RE)) {
    const raw = match[0].replace(/[.,;:!?~]+$/u, "");
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") out.push(parsed);
  }
  return out;
}

/**
 * 严格 B 站视频链接判定：只认 `b23.tv/<非空路径>` 短链与 `*.bilibili.com/video/BV…`（经 biliVideoBvidOfUrl）。
 * av 号 / 专栏 / 图文动态 / 伪造域（query 或路径里夹带 b23 / BV 字样）一律不算——
 * 它们不是 video 工具能直接打开的 BV 链接，应落为普通外链。
 */
function isBiliVideoUrl(parsed: URL): boolean {
  if (parsed.hostname === "b23.tv" && /^\/[0-9A-Za-z_-]+(?:\/.*)?$/.test(parsed.pathname)) return true;
  return biliVideoBvidOfUrl(parsed.href) !== undefined;
}

/**
 * `*.bilibili.com/opus/<digits>` 图文动态：不是视频链接（hasBiliVideoLink 不认），但 video 工具 watch 路径原生支持
 * （图文分支，见 src/tools/video/tool.ts 的 opusIdOf），所以也不该被标成「video 工具不直接支持」的外链（F-090a3b28dfac / F-807de00671df）。
 * 口径与 opusIdOf 一致：host 经 URL 解析已小写（大小写不敏感），路径 `/opus/` 与工具同样大小写敏感。
 */
function isBiliOpusUrl(parsed: URL): boolean {
  const host = parsed.hostname;
  if (host !== "bilibili.com" && !host.endsWith(".bilibili.com")) return false;
  return /^\/opus\/\d+(?:\/|$)/.test(parsed.pathname);
}

/** 正文是否含 B 站视频链接（b23.tv 短链或 bilibili.com/video/BV…；大小写不敏感、在首个非 ASCII 字符处截断）。 */
export function hasBiliVideoLink(text: string): boolean {
  return extractHttpUrls(text).some(isBiliVideoUrl);
}

/**
 * 正文是否含「video 工具不直接支持」的严格 http(s) 外链（抖音 / YouTube / av 号 / 专栏等）。
 * B 站视频链接（hasBiliVideoLink 认可的那种）与 B 站图文动态（/opus/<id>，video 工具原生支持）都不算外链；无 scheme 的裸域名不算。
 */
export function hasOtherExternalHttpLink(text: string): boolean {
  return extractHttpUrls(text).some((url) => !(isBiliVideoUrl(url) || isBiliOpusUrl(url)));
}
