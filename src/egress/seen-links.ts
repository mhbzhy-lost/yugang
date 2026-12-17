/**
 * 本轮「模型见过的链接」白名单（2026-11-05）：出口侧允许写 URL 的唯一依据。
 *
 * 规则：`say_words` 的文本里出现的每个 http(s) 链接，都必须是**本轮工具结果里真的
 * 出现过**的那一条。工具结果（video 卡片、bili_video 卡片、search 摘要、新闻成品…）
 * 由宿主在工具执行返回后机械抽取登记；群友消息里的链接不算——想转发别人贴的链接，
 * 得先自己用工具打开一遍，让宿主把 canonical 链接还给模型。这样既不需要 videoBvid
 * 这类专用字段，也不允许模型凭空编 URL 或把陌生人塞进来的链接原样播出去。
 *
 * 生命周期与轮绑定：宿主在轮 settle 时 clearSeenLinks(round)，跨轮不残留（与
 * viewed 登记同款收口方式）；同一 conversation 只保留当前轮的集合，上限
 * SEEN_LINKS_CAP，超出丢最旧的，避免长轮把内存撑大。
 *
 * 大小写（2026-12-17 审查修复 F-bdcbbc689b10）：抽取大小写不敏感，且登记与匹配两侧统一只把
 * scheme（http:// / https://）归一成小写——大写 HTTPS:// 不再因为抽不到而整段跳过白名单核验；
 * 主机与路径的大小写原样保留（不是同一套归一化就不算同一条链接）。
 */

export const SEEN_LINKS_CAP = 40;

/** scheme 归一化：只小写开头的 http:// / https://，其余字符一概不碰。 */
export function normalizeSeenUrl(url: string): string {
  return url.replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase());
}

/** roundId（内部统一 String(round) 归一化）→ 本轮见过的链接（按出现顺序，均为归一化形态）。 */
const seen = new Map<string, string[]>();

/** 从任意工具结果里抽 http(s) 链接：只认绝对 URL（大小写不敏感），去掉尾部标点，scheme 归一化小写，去重保序。 */
export function extractLinks(text: string): string[] {
  const out: string[] = [];
  // 只吃 ASCII URL 字符（RFC 3986 的 unreserved + reserved 常见集）：中文标点、全角括号
  // 与空格天然终止匹配，避免把「链接后面的中文」一起吃进去；尾部标点再削一次。
  // i 标志与 policy.ts 的 URL_ATOM / maskUrls 同款：HTTPS:// 也是链接，不能漏抽
  for (const match of text.matchAll(/https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi)) {
    const url = normalizeSeenUrl((match[0] ?? "").replace(/[.,;:!?]+$/, ""));
    if (url.length === 0 || out.includes(url)) continue;
    out.push(url);
  }
  return out;
}

/** 登记本轮工具结果里出现过的链接（宿主在工具返回后调用；幂等、有上限、与抽取侧同一套 scheme 归一化）。 */
export function recordSeenLinks(round: unknown, urls: readonly string[]): void {
  if (round === undefined || urls.length === 0) return;
  const key = String(round);
  const list = seen.get(key) ?? [];
  for (const raw of urls) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    const url = normalizeSeenUrl(raw);
    if (!list.includes(url)) list.push(url);
  }
  while (list.length > SEEN_LINKS_CAP) list.shift();
  seen.set(key, list);
}

/** 本轮见过的链接；没登记过 = 空集（白名单为空 → 任何 URL 都会被拒）。 */
export function seenLinksOf(round: unknown): ReadonlySet<string> {
  if (round === undefined) return new Set();
  const key = String(round);
  return new Set(seen.get(key) ?? []);
}

/** 轮末清账（宿主 settle 时调用）：不残留到下一轮。 */
export function clearSeenLinks(round: unknown): void {
  if (round === undefined) return;
  const key = String(round);
  seen.delete(key);
}

/** 测试/排障用：清空全部（生产不调用）。 */
export function clearAllSeenLinks(): void {
  seen.clear();
}
