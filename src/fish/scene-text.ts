/**
 * 场合层（群聊 / 私聊）的模型可见装配。
 *
 * system prompt 自上而下三层：runtime（人格、场合都无关的协议）→ persona（纯人格设定）→ scene（场合规则）。
 * 场合规则分通用与人格两份：prompt/scenes/<kind>.md 是所有人格共用的群聊 / 私聊分寸；
 * prompt/personas/<名>.group.md / <名>.private.md 是该人格自己的口吻补丁，接在通用规则之后。
 * 于是人格书可以是任意设定，同一本人格书既能拼群聊规则也能拼私聊规则。
 *
 * 会话 → 场合只认 chatKey 的 kind：worker / 未登记会话没有 chatKey，不注入场合（它们既不是群聊也不是私聊）。
 *
 * prompt/scenes/group.md 里的「自由活动群…」段是群搭话协议（段首是稳定锚，决策 18）：
 * free（GROUPS 群）保留，legacy（非搭话群）裁掉——留着只会误导。按段首前缀定位、按空行分段裁剪，
 * 不引入新文案；找不到段（prompt 被改坏）时原样返回，不抛错。
 *
 * 本地模型（providerKind === "local"）走群聊时，在通用群聊规则之后、人格补丁之前额外拼入
 * prompt/scenes/group-nscw.md 的大尺度补丁——本地模型审查弱，可以放得更开；线上 API 走现状不变。
 *
 * 单独成模块是为了让自检脚本能 import 它而不拉起 pi-durable / memory 整张依赖图。
 */
import { parseChatAddress, type ChatKind } from "../channel/address.ts";

/** free 专属小节的段首前缀。 */
export const FREE_SECTION_PREFIX = "自由活动群";

export type SceneEngagement = "legacy" | "free";
/** 模型通道类型：local = 本地推理（审查弱），cloud = 线上 API。 */
export type ProviderKind = "local" | "cloud";

/** 模型 provider 通道判定：provider 含 "local" 视为本地推理，其余一律 cloud。 */
export function providerKindOfModel(provider: string | undefined): ProviderKind {
  return provider?.includes("local") ? "local" : "cloud";
}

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

export interface SceneTextLocalOptions {
  readonly groupNscw?: string;
  readonly providerKind?: ProviderKind;
  readonly kind?: ChatKind;
}

/**
 * 场合文本：通用规则（群聊按搭话模式裁剪自由活动段）+ [本地模型群聊大尺度补丁] + 人格补丁。
 *
 * @param scene       通用场合规则（scenes/group.md 或 scenes/private.md）
 * @param overlay     该人格的场合补丁（personas/<名>.group.md 等），接在最后
 * @param engagement  搭话模式
 * @param local       可选的本地模型群聊补丁配置（providerKind === "local" 且 kind === "group" 且 groupNscw 非空时拼入）
 */
export function sceneTextOf(
  scene: string,
  overlay: string | undefined,
  engagement: SceneEngagement,
  local?: SceneTextLocalOptions,
): string {
  const base = engagement === "free" ? scene : stripSection(scene, FREE_SECTION_PREFIX);
  // 本地模型 + 群聊：在通用规则后追加 nscw 大尺度段（空串/空白不拼接，避免多余空行）
  const nscw = local?.groupNscw?.trim();
  const withNscw =
    local?.providerKind === "local" && local?.kind === "group" && Boolean(nscw)
      ? `${base}\n\n${nscw}`
      : base;
  return overlay === undefined ? withNscw : `${withNscw}\n\n${overlay}`;
}
