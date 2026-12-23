/**
 * 门外的闸：决定这条消息要不要进 agent loop（自由活动模式唯一，2026-11-06 开窗两态退役）。
 *
 * 判定：私聊只认该平台的主人；群白名单按平台取、对谁都生效（名单为空 = 该平台所有群）；
 * 任何人 @（含裸 @）必答，零模型调用；合集判定一律回到 @ 上——自带合集或**引用合集**但没 @
 * 都零成本拒掉（不展开、不进模型；自带合集仍照记 id 缓存，引用合集的展开见协议客户端的
 * @ 前置条件）；其余非 @ 群消息统一 enter:free_pass（进自由拍收集器，非必答：不触发正文
 * 兜底，零出口合法）。
 * 私聊、`/` 指令在闸前各有自己的通道不受影响；recent 流水、chatlog、昵称映射、
 * 合集 id 缓存等旁路记账也都在闸外照常。
 *
 * 平台无关：地址一律经 parseChatAddress 解析，`qq:group:123#鲸鱼娘` / `wechat:group:room1@chatroom`
 * 同样处理；非法键 fail closed（group_not_allowed）。
 */
import { isMasterUser, normalizeMasters, parseChatAddress, type MasterMap, type PlatformId } from "./address.ts";

/** 闸与渲染共用的文案表 = PromptSet.messages；模型可见的字全部从这里来。 */
export type MessageTable = Record<string, string>;

/** 各平台群白名单：显式空数组 = 该平台所有群都放行；**缺省平台 = 该平台没有可放行的群**（fail closed）。 */
export type GroupsByPlatform = Partial<Record<PlatformId, readonly string[]>>;

/** 闸只读这几项；QQ 的 IncomingMessage 与平台无关的 ChannelMessage 都结构化满足。 */
export interface GateMessage {
  chatKey: string;
  groupId?: string | number;
  mentionsBot: boolean;
  repliedForward?: boolean;
  forwardIds?: readonly string[];
}

/** 旧形态（兼容 GROUPS / MASTER_QQ）：master 视作 QQ 主人，groups 视作 QQ 群名单（其它平台没有可放行的群）。 */
export interface GateOptions {
  /** 主人 QQ；私聊只认他。 */
  master: string;
  /** 只在白名单群里说话；空数组 = 所有群。 */
  groups: readonly string[];
  /** 可选：非主人私聊白名单动态判定（热配置现读，绝不提权为主人）。 */
  isWhitelistedPrivate?: (platform: PlatformId, userId: string) => boolean;
}

/** 多平台形态：主人与群名单都按平台给。 */
export interface MultiplatformGateOptions {
  masters: MasterMap;
  groupsByPlatform: GroupsByPlatform;
  /** 可选：非主人私聊白名单动态判定（热配置现读，绝不提权为主人）。 */
  isWhitelistedPrivate?: (platform: PlatformId, userId: string) => boolean;
}

export type AnyGateOptions = GateOptions | MultiplatformGateOptions;

export interface GateInput {
  msg: GateMessage;
}

export type GateDecision =
  | { enter: true; reason: "private" | "friend_private" | "mentioned" | "free_pass" }
  | { enter: false; reason: "stranger_private" | "group_not_allowed" | "next_pending" | "curfew" };

export interface Gate {
  decide(input: GateInput): Promise<GateDecision>;
}

function isLegacyOptions(options: AnyGateOptions): options is GateOptions {
  return !("masters" in options);
}

export function createGate(options: AnyGateOptions): Gate {
  const masters: MasterMap = normalizeMasters(isLegacyOptions(options) ? options.master : options.masters);
  const groupsByPlatform: GroupsByPlatform = isLegacyOptions(options) ? { qq: options.groups } : options.groupsByPlatform;
  const isWhitelistedPrivate = options.isWhitelistedPrivate;

  return {
    async decide({ msg }) {
      const address = parseChatAddress(msg.chatKey);
      // 非法会话键没有可判定的平台与类型：一律拒（不猜、不当群处理）
      if (address === undefined) return { enter: false, reason: "group_not_allowed" };

      // 私聊：先认主人（private），再认热配置好友白名单（friend_private，绝不提权），其余拒收
      if (address.kind === "private") {
        if (isMasterUser(masters, address.platform, address.id)) return { enter: true, reason: "private" };
        if (isWhitelistedPrivate?.(address.platform, address.id) === true) return { enter: true, reason: "friend_private" };
        return { enter: false, reason: "stranger_private" };
      }

      // 群白名单对谁都生效（按平台取名单）：名单里有这个群才放行；显式空数组 = 该平台所有群，
      // 名单里没有这个平台（含旧形态只配了 QQ）= 该平台没有可放行的群（fail closed）
      const allowed = groupsByPlatform[address.platform];
      if (allowed === undefined || (allowed.length > 0 && !allowed.includes(address.id))) {
        return { enter: false, reason: "group_not_allowed" };
      }

      // 任何人 @（含裸 @）必答，零模型调用
      if (msg.mentionsBot) return { enter: true, reason: "mentioned" };

      // 合集不给第二个例外：引用合集和自带合集一样，没 @ 就零成本丢弃。
      // 回复只是引用动作，决定展开的是 @（主人定案 2026-11-04：看合集得 @）。
      if (msg.repliedForward === true) return { enter: false, reason: "next_pending" };
      if ((msg.forwardIds?.length ?? 0) > 0) return { enter: false, reason: "next_pending" };

      // 自由活动模式（2026-11-06 合并：所有 GROUPS 群）：非 @ 一律放行 free_pass
      // （含引用回复鱼，非必答：走 ambient 轮语义与 engage.policy 评估，零出口合法），
      // 进收集器每 engage.freeSeconds 一拍合并。
      // 宵禁在 freeBeat 层拦（不提交拍），不在 gate 拦——夜里消息照常进收集器与 recent，
      // @ 必答照常，白天 @ 时夜里的话作为背景可见。
      return { enter: true, reason: "free_pass" };
    },
  };
}
