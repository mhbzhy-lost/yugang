/**
 * 禁言时段表已上提为平台无关模块（src/channel/curfew.ts）；这里是薄 re-export，保留既有导入路径。
 * 说明与时段定义见 src/channel/curfew.ts。
 */
export { CURFEW_END_HOUR, CURFEW_START_HOUR, CURFEW_WINDOWS, isCurfewAt } from "../channel/curfew.ts";
