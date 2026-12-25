/**
 * 平台无关的「话没说完 / 未完待续」启发式检测。
 * 用于自由拍末尾静默防硬切：末条命中时自适应拉长尾窗，避免在群友连续打字中途切拍插话。
 * 显式豁免 QQ 句尾语气左括号（`（` / `(`）、日常附和词裸「就是」与纯媒体占位。
 */

const MEDIA_PLACEHOLDER_RE = /\[(?:图片|视频|转发合集)(?:\s[^\]]*)?\]/g;
const TRAILING_INCOMPLETE_PUNCT_RE = /[，,、：:；;…—]$|\.{2,}$/;
const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
  ["\u201c", "\u201d"],
];
const TRAILING_CONNECTIVE_RE =
  /(?:^|[\s，,。！？!?;；：:、])(?:但是|不过|而且|并且|因为|所以|然后|接着|另外|还有|就是说|比如|譬如|如果|要是|假如|虽然|既然|除非|至于|顺便|其实|话说|对了|等下|等一下|稍等|先说|主要是|关键是|问题是|意思是|反正|结果)$/;
const STANDALONE_SETUP_RE =
  /^(?:我跟你们说|我给你说|跟你们说|跟你讲|给你讲|听我说|说个事|讲个事|说起来|对了|话说|顺便说|顺便问|问个事|问一下|请教一下|先说一句|等一下|等我一下|我看看|我想想|突然想到|顺嘴一提|刚发现|刚看到)(?:[啊呀哈哦嘛呢吧])?$/;

function hasUnclosedQuote(text: string): boolean {
  for (const [open, close] of QUOTE_PAIRS) {
    let openCount = 0;
    let closeCount = 0;
    for (const ch of text) {
      if (ch === open) openCount += 1;
      else if (ch === close) closeCount += 1;
    }
    if (openCount > closeCount) return true;
  }
  return false;
}

export function isLikelyIncompleteMessage(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const stripped = trimmed.replace(MEDIA_PLACEHOLDER_RE, "").trim();
  if (stripped.length === 0) return false;
  if (TRAILING_INCOMPLETE_PUNCT_RE.test(stripped)) return true;
  if (hasUnclosedQuote(stripped)) return true;
  if (TRAILING_CONNECTIVE_RE.test(stripped)) return true;
  if ([...stripped].length <= 16 && STANDALONE_SETUP_RE.test(stripped)) return true;
  return false;
}
