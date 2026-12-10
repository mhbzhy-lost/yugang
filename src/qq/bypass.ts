/**
 * bypass 暂存 —— 「帮我画一张图。pos: 1girl, solo」的机械预处理。
 *
 * pos: / neg: 两个直通段从进模型上下文的文本里剥离，由宿主按 submissionId 暂存（与
 * triggerOf 同生命周期），draw / qwen_draw 出图时 pos 注入最终 positive prompt 头部、
 * neg 追加到最终 negative prompt 尾部。与 `/draw-direct` 的 `pos:` / `neg:` 命名完全一致。
 * 权限：主人（多平台按会话平台取主人号，见 src/channel/address.ts 的 MasterMap；兼容旧单字符串 = QQ 主人）
 * 或 BYPASS_GROUPS 名单内的群（QQ 群号），其余不剥离。
 */
import { isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { BypassPayload } from "../channel/types.ts";

export type { BypassPayload };

/** 正向直通段：前置字符非 ASCII 字母数字（兼容中文句号等 CJK 标点紧邻、也挡住「xxpos:」误配），支持中英文冒号，段取到行尾（文本已单行归一）。 */
export const POS_RE = /(?<![a-z0-9])pos[：:]\s*(.+)$/i;

/** 负向直通段：追加到最终 negative prompt 尾部，支持任意顺序与 pos 组合。 */
export const NEG_RE = /(?<![a-z0-9])neg[：:]\s*(.+)$/i;

/** 直通段标记扫描器：大小写不敏感，只认 pos: / neg:（旧的三段 bypass 语法已彻底下线）。 */
const ANY_BYPASS_TAG_RE = /(?<![a-z0-9])(pos|neg)[：:]\s*/gi;

/** 主人或 BYPASS_GROUPS 名单内的群才有权用直通段；chatKey 给了就按会话平台严格比对主人，否则单平台回退。 */
export function bypassAllowed(
  userId: unknown,
  groupId: unknown,
  master: string | MasterMap,
  groups: readonly string[],
  chatKey?: string,
): boolean {
  if (typeof userId === "string" || typeof userId === "number") {
    if (isMasterUserOn(master, chatKey === undefined ? undefined : platformOfChatKey(chatKey), userId)) return true;
  }
  return groups.includes(String(groupId ?? ""));
}

/** 剥离直通段（pos: / neg: 可任意顺序出现、同类多次出现逗号合并）：无段或全空返回 null；
 *  clean = 首个标记之前的去空白文本（宿主入口也用它做记忆文本剥离）。 */
export function splitBypass(text: string): ({ clean: string } & BypassPayload) | null {
  const hits: Array<{ kind: "pos" | "neg"; index: number; bodyStart: number }> = [];
  for (const m of text.matchAll(ANY_BYPASS_TAG_RE)) {
    if (m.index === undefined) continue;
    hits.push({
      kind: m[1]!.toLowerCase() as "pos" | "neg",
      index: m.index,
      bodyStart: m.index + m[0].length,
    });
  }
  if (hits.length === 0) return null;

  let pos = "";
  let neg = "";
  for (let i = 0; i < hits.length; i++) {
    const cur = hits[i]!;
    const end = i + 1 < hits.length ? hits[i + 1]!.index : text.length;
    const val = text.slice(cur.bodyStart, end).trim();
    if (!val) continue;
    if (cur.kind === "pos") pos = pos ? `${pos}, ${val}` : val;
    else neg = neg ? `${neg}, ${val}` : val;
  }
  if (!pos && !neg) return null;
  return {
    clean: text.slice(0, hits[0]!.index).trim(),
    ...(pos ? { pos } : {}),
    ...(neg ? { neg } : {}),
  };
}
