/**
 * 出站文本外链白名单过滤：只放行 allowed 里的 URL（归一化比较），其余链接原子替换为中和标记。
 * 宿主侧 Worker 回答（/do 回执、Markdown 卡片）出站前统一过这道闸；沙盒容器侧不挂本模块。
 */
import { normalizeSeenUrl } from "../egress/seen-links.ts";

/** 未核验链接的中和标记（协议定界符，非模型文案）。 */
// literal-guard: protocol 未核验外链占位符（协议）
const UNVERIFIED_LINK_MARK = "[链接已移除]";
/** 与 egress/seen-links 的 extractLinks 同款 URL 原子。 */
const URL_ATOM_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi;

function countChar(text: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) if (text[i] === ch) n += 1;
  return n;
}

/**
 * 剥离 URL 原子末尾不属于链接的字符：标点 `. , ; : ! ?` 与**未配对**的闭合括号 `)` / `]`
 *（Markdown `[文档](https://…)` 的 `)` 或 `(https://…)` 的外层 `)` 会被 URL 原子正则吃进来；
 * 括号配对平衡时属于 URL 本体，如 `wiki/Foo_(bar)`）。
 */
function splitTrailingUrlDelimiters(atom: string): { core: string; trailing: string } {
  let core = atom;
  let trailing = "";
  for (;;) {
    const last = core[core.length - 1];
    if (last === undefined) break;
    const unbalancedClose =
      (last === ")" && countChar(core, ")") > countChar(core, "(")) || (last === "]" && countChar(core, "]") > countChar(core, "["));
    if (!unbalancedClose && !/[.,;:!?]/.test(last)) break;
    trailing = last + trailing;
    core = core.slice(0, -1);
  }
  return { core, trailing };
}

/**
 * 链接白名单：只放行 allowed 里的 URL（归一化比较），其余链接原子替换为中和标记。
 * 校验前先剥离原子末尾的标点与未配对闭合括号（不属于链接），这些尾随字符在放行 / 中和两种结果里都原样保留。
 */
export function filterUnverifiedUrls(text: string, allowed: ReadonlySet<string>): string {
  return text.replace(URL_ATOM_RE, (atom) => {
    const { core, trailing } = splitTrailingUrlDelimiters(atom);
    return allowed.has(normalizeSeenUrl(core)) ? atom : `${UNVERIFIED_LINK_MARK}${trailing}`;
  });
}
