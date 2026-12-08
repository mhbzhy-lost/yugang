/**
 * 门外的闸已上提为平台无关模块（src/channel/gate.ts）；这里是薄 re-export，保留既有导入路径。
 * QQ 侧照旧用旧形态 `createGate({ master, groups })`（视作 QQ 主人与 QQ 群名单）；
 * 判定逻辑与说明见 src/channel/gate.ts。
 */
export { createGate } from "../channel/gate.ts";
export type { Gate, GateDecision, GateInput, GateMessage, GateOptions, MessageTable, MultiplatformGateOptions, GroupsByPlatform } from "../channel/gate.ts";
