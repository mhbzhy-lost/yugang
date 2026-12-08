/**
 * bypass 暂存 —— 「帮我画一张图。bypass: 1girl, solo」的机械预处理。
 *
 * bypass: 段从进模型上下文的文本里剥离，由宿主按 submissionId 暂存（与
 * triggerOf 同生命周期），draw / qwen_draw 出图时注入最终 positive prompt 头部。
 * 权限：主人（多平台按会话平台取主人号，见 src/channel/address.ts 的 MasterMap；兼容旧单字符串 = QQ 主人）
 * 或 BYPASS_GROUPS 名单内的群（QQ 群号），其余不剥离。
 */
import { isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
/** bypass 段：前置字符非 ASCII 字母数字（兼容中文句号等 CJK 标点紧邻、也挡住「xxbypass:」误配），支持中英文冒号，段取到行尾（文本已单行归一）。宿主入口也用它定位 bypass 段做记忆文本剥离。 */
export const BYPASS_RE = /(?<![a-z0-9])bypass[：:]\s*(.+)$/i;

/** 人物级 bypass（多角色轮专用）：附加到左右分区精修段。 */
export const PBYPASS_RE = /(?<![a-z0-9])pbypass[：:]\s*(.+)$/i;

/** 负向 bypass：追加到最终 negative prompt 尾部，支持任意顺序与 bypass / pbypass 组合。 */
export const NBYPASS_RE = /(?<![a-z0-9])nbypass[：:]\s*(.+)$/i;

const ANY_BYPASS_TAG_RE = /(?<![a-z0-9])(pbypass|nbypass|bypass)[：:]\s*/gi;

/** 主人或 BYPASS_GROUPS 名单内的群才有权用 bypass；chatKey 给了就按会话平台严格比对主人，否则单平台回退。 */
export function bypassAllowed(
  userId: unknown,
  groupId: unknown,
  master: string | MasterMap,
  groups: readonly string[],
  chatKey?: string,
): boolean {
  const id = String(userId ?? "");
  if (id && isMasterUserOn(master, chatKey === undefined ? undefined : platformOfChatKey(chatKey), userId)) return true;
  return groups.includes(String(groupId ?? ""));
}

/** 剥离 bypass 段（含可选 pbypass 人物段与 nbypass 负向段，三者可任意顺序出现）：无段或全空返回 null；
 *  stash=场景级（bypass:）；pstash=人物级（pbypass:）；nstash=负向级（nbypass:）。clean 剥掉全部指令段。 */
export function splitBypass(text: string): { clean: string; stash: string; pstash?: string; nstash?: string } | null {
  const hits: Array<{ kind: "bypass" | "pbypass" | "nbypass"; index: number; bodyStart: number }> = [];
  for (const m of text.matchAll(ANY_BYPASS_TAG_RE)) {
    if (m.index === undefined) continue;
    hits.push({
      kind: m[1]!.toLowerCase() as "bypass" | "pbypass" | "nbypass",
      index: m.index,
      bodyStart: m.index + m[0].length,
    });
  }
  if (hits.length === 0) return null;

  let stash = "";
  let pstash: string | undefined;
  let nstash: string | undefined;
  for (let i = 0; i < hits.length; i++) {
    const cur = hits[i]!;
    const end = i + 1 < hits.length ? hits[i + 1]!.index : text.length;
    const val = text.slice(cur.bodyStart, end).trim();
    if (!val) continue;
    if (cur.kind === "bypass") stash = stash ? `${stash}, ${val}` : val;
    else if (cur.kind === "pbypass") pstash = pstash ? `${pstash}, ${val}` : val;
    else nstash = nstash ? `${nstash}, ${val}` : val;
  }
  if (!stash && !pstash && !nstash) return null;
  const cut = hits[0]!.index;
  return {
    clean: text.slice(0, cut).trim(),
    stash,
    ...(pstash ? { pstash } : {}),
    ...(nstash ? { nstash } : {}),
  };
}
