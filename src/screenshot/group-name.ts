/**
 * 截图顶栏群名缓存（纯内存、按 `baseChatKey` 归一）。
 *
 群名是平台外部文本：写入前一律过 `sanitizeExternalText`（空白收敛 / 零宽剔除 / ≤ 64 码点），只进严格转义的渲染模板，绝不进模型上下文。
 `onebot.groupInfo` 在 `get_group_info` 缺 `group_name` 时会给兜底假群名 `群${groupId}`——那不是真实群名，绝不缓存（否则一张截图永远顶着假名）。
 同一群不同人格后缀的会话键（`qq:group:100#傲娇`）共享同一条缓存；私聊 / 非法键一律不缓存。
 零 IO、零依赖宿主状态：`src/app/state.ts` 持有唯一实例，`onGroupNotice` 收到 `group_name` 变更时 remember / invalidate。
 */
import { baseChatKey, isGroupChatKey, parseChatAddress } from "../channel/address.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";

/** 群名经清洗后的码点上限（渲染端顶栏按此截断）。 */
export const SCREENSHOT_GROUP_NAME_MAX = 64;

/** `群${groupId}` 是协议端在拿不到真实群名时的兜底假名：与群号相同才算假（另一群真叫「群100」不算）。 */
export function isPlaceholderGroupName(name: string, groupId: string | undefined): boolean {
  return name === "" || (groupId !== undefined && name === `群${groupId}`);
}

/** 会话键 → 缓存键；非 QQ 群聊（私聊 / 非法键）返回 undefined。 */
function cacheKeyOf(chatKey: string): string | undefined {
  if (!isGroupChatKey(chatKey)) return undefined;
  return baseChatKey(chatKey);
}

export interface ScreenshotGroupNameCache {
  /** 已缓存的真实群名（按 baseChatKey 归一命中）；未缓存 / 非群聊为 undefined。 */
  get(chatKey: string): string | undefined;
  /** 记住群名（清洗后非空且非兜底假名才写）；返回写入的名字，拒绝写入时返回 undefined。 */
  remember(chatKey: string, rawName: string | undefined): string | undefined;
  /** 让缓存失效（群名被清空 / 改成无法采信的值时）。 */
  invalidate(chatKey: string): void;
}

export function createScreenshotGroupNameCache(): ScreenshotGroupNameCache {
  const names = new Map<string, string>();
  return {
    get(chatKey) {
      const key = cacheKeyOf(chatKey);
      return key === undefined ? undefined : names.get(key);
    },
    remember(chatKey, rawName) {
      const key = cacheKeyOf(chatKey);
      if (key === undefined) return undefined;
      const name = sanitizeExternalText(rawName ?? "", { maxLen: SCREENSHOT_GROUP_NAME_MAX });
      const groupId = parseChatAddress(key)?.id;
      if (isPlaceholderGroupName(name, groupId)) {
        names.delete(key);
        return undefined;
      }
      names.set(key, name);
      return name;
    },
    invalidate(chatKey) {
      const key = cacheKeyOf(chatKey);
      if (key !== undefined) names.delete(key);
    },
  };
}
