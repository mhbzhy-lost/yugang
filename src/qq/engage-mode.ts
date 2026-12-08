/**
 * 搭话模式判定已上提为平台无关模块（src/channel/engage-mode.ts）；这里是薄 re-export，保留既有导入路径。
 * QQ 侧照旧传 `readonly string[]`（只认 QQ 群）；说明见 src/channel/engage-mode.ts。
 */
export { engageModeOf } from "../channel/engage-mode.ts";
