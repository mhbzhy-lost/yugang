/**
 * 搭话模式的纯判定（不 import runtime / pi-durable / memory）：
 *
 * 2026-11-06 合并后只有两种模式：GROUPS 群全部 free（自由活动模式），
 * 私聊 / worker / 群外会话 legacy（裁掉群搭话协议段）。开窗两态（next）已退役。
 *
 * chatKey 形如 `platform:group:<id>`（含 `#人格` 后缀也认），群名单按平台隔离：
 * 传旧形态 `readonly string[]` 时只认 QQ 群（兼容 GROUPS），传 `{ [platform]: string[] }`
 * 时各平台只看自己的名单。
 */
import { engageGroupsIncludes } from "./engage-next.ts";

/** chatKey → 搭话模式：白名单内的群 free；其余（私聊 / worker / 群外 / 非法键）legacy。 */
export function engageModeOf(chatKey: string, groups: readonly string[] | Partial<Record<"qq" | "wechat", readonly string[]>>): "legacy" | "free" {
  return engageGroupsIncludes(groups, chatKey) ? "free" : "legacy";
}
