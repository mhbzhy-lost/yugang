/**
 * engage 状态机已上提为平台无关模块（src/channel/engage-next.ts）；这里是薄 re-export，保留既有导入路径。
 * QQ 侧照旧传 `readonly string[]` 群名单（只认 QQ 群）；说明见 src/channel/engage-next.ts。
 */
export { createEngageNext, engageGroupsIncludes, FREE_BROWSE_JITTER, DEFAULT_FREE_BROWSE_PER_HOUR, FREE_BROWSE_QUIET_MS, FREE_BEAT_SETTLE_MS, FREE_BEAT_INCOMPLETE_SETTLE_MS, FREE_BEAT_MAX_SETTLE_DELAY_MS } from "../channel/engage-next.ts";
export type { EngageGroups, EngageNext, EngageNextDeps, EngageShardItem, EngageTickConfig, EngageTimer, FreeBrowseGate } from "../channel/engage-next.ts";
