/**
 * 场合层（群聊 / 私聊）的模型可见装配。
 *
 * system prompt 自上而下按「稳定性严格递减」分层：
 * runtime → people → scene（纯场景） → conduct（群聊）/ ops（主人私聊） → persona（含场景补丁 + 群聊 engage） → group_profile → memory → watched。
 * `scene` section 只渲染通用场合规则（prompt/scenes/<kind>.md），跨全群跨人格共享前缀缓存；
 * 人格补丁（prompt/personas/<名>/group.md / private.md）与群聊开口分寸（engage.md）随人格并入 `persona` section。
 *
 * 会话 → 场合只认 chatKey 的 kind：worker / 未登记会话没有 chatKey，不注入场合（它们既不是群聊也不是私聊）。
 *
 * prompt/scenes/group.md 里的「自由活动群…」段是群搭话协议（段首是稳定锚，决策 18）：
 * free（GROUPS 群）保留，legacy（非搭话群）裁掉——留着只会误导。按段首前缀定位、按空行分段裁剪，
 * 不引入新文案；找不到段（prompt 被改坏）时原样返回，不抛错。
 *
 * 单独成模块是为了让自检脚本能 import 它而不拉起 pi-durable / memory 整张依赖图。
 */
import { parseChatAddress, type ChatKind } from "../channel/address.ts";

/** free 专属小节的段首前缀。 */
export const FREE_SECTION_PREFIX = "自由活动群";

export type SceneEngagement = "legacy" | "free";

/** 会话 → 场合：按 chatKey 的 kind 判定；没有 chatKey 或键非法时没有场合。 */
export function sceneKindOf(chatKey: string | undefined): ChatKind | undefined {
  if (chatKey === undefined || chatKey === "") return undefined;
  return parseChatAddress(chatKey)?.kind;
}

/** 按段首前缀裁掉一个自然段（到下一个空行为止）；找不到该段时原样返回。 */
function stripSection(base: string, prefix: string): string {
  const lines = base.split("\n");
  const start = lines.findIndex((line) => line.startsWith(prefix));
  if (start < 0) return base;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (lines[index].trim() === "") {
      end = index;
      break;
    }
  }
  const kept = [...lines.slice(0, start), ...lines.slice(end)];
  const text = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text.length > 0 ? text : base;
}

/**
 * 场合文本：通用规则（群聊按搭话模式裁剪自由活动段）+ 人格补丁。
 *
 * @param scene       通用场合规则（scenes/group.md 或 scenes/private.md）
 * @param overlay     该人格的场合补丁（personas/<名>/group.md 等），接在最后
 * @param engagement  搭话模式
 */
export function sceneTextOf(
  scene: string,
  overlay: string | undefined,
  engagement: SceneEngagement,
): string {
  const base = engagement === "free" ? scene : stripSection(scene, FREE_SECTION_PREFIX);
  return overlay === undefined ? base : `${base}\n\n${overlay}`;
}
