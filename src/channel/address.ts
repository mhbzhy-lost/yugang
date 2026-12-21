/**
 * 平台无关地址模型（多平台 Spec §3.1）。
 *
 * 所有平台的会话唯一标识统一为三段式 chatKey：`<platform>:<kind>:<id>`
 *   - platform：qq | wechat（PlatformId）
 *   - kind：group | private（ChatKind）
 *   - id：非空，禁止含 `#` 与 `:`（QQ 为纯数字串；微信为 ilink 用户串）
 * 人格后缀沿用既有约定 `<chatKey>#<persona>`：所有消费者必须先经 baseChatKey() 剥离，
 * 再 parseChatAddress()——带后缀的键直接 parse 也能得到正确地址（chatKey 字段为剥离后的基础键）。
 * 存量 QQ 数据 `qq:group:123456` / `qq:private:10001` 完全符合该格式，零迁移。
 *
 * 纯函数、零依赖：门闸 / 防抖 / 自由拍 / runtime / 记忆主体派生全部从这里取，不许各自写正则。
 * 主人映射（MasterMap）按平台隔离：QQ 主人号在微信会话不算主人。
 */
export type PlatformId = "qq" | "wechat";
export type ChatKind = "group" | "private";

export interface ChatAddress {
  platform: PlatformId;
  kind: ChatKind;
  id: string;
  /** 已剥离人格后缀的基础 chatKey（`platform:kind:id`）。 */
  chatKey: string;
}

/** 各平台主人账号（QQ 为号码串，微信为 ilink 用户串）；缺省的平台没有主人。 */
export type MasterMap = Partial<Record<PlatformId, string>>;

const PLATFORMS: readonly PlatformId[] = ["qq", "wechat"];
const KINDS: readonly ChatKind[] = ["group", "private"];

function isPlatform(value: string): value is PlatformId {
  return (PLATFORMS as readonly string[]).includes(value);
}

function isKind(value: string): value is ChatKind {
  return (KINDS as readonly string[]).includes(value);
}

/** 剥离人格后缀：`qq:group:123#鲸鱼娘` → `qq:group:123`；无 `#` 原样返回（与 memory/scope.ts 同口径：最后一个 `#`）。 */
export function baseChatKey(key: string): string {
  const hash = key.lastIndexOf("#");
  return hash >= 0 ? key.slice(0, hash) : key;
}

export function formatChatKey(platform: PlatformId, kind: ChatKind, id: string): string {
  return `${platform}:${kind}:${id}`;
}

/**
 * 解析三段式地址：先剥人格后缀；平台 / 类型不在表内、id 为空或含 `#` / `:` 一律返回 undefined
 * （fail closed：非法键绝不产出 NaN 或被后缀注入的 id）。
 */
export function parseChatAddress(key: string): ChatAddress | undefined {
  const base = baseChatKey(key);
  const matched = /^([a-z]+):([a-z]+):(.+)$/.exec(base);
  if (matched === null) return undefined;
  const platform = matched[1]!;
  const kind = matched[2]!;
  const id = matched[3]!;
  if (!isPlatform(platform) || !isKind(kind)) return undefined;
  if (id.includes("#") || id.includes(":")) return undefined;
  return { platform, kind, id, chatKey: base };
}

export function isGroupChatKey(key: string): boolean {
  return parseChatAddress(key)?.kind === "group";
}

export function isPrivateChatKey(key: string): boolean {
  return parseChatAddress(key)?.kind === "private";
}

/** 群聊键里的裸群号（`qq:group:123` → `123`）；非群聊或非法键返回 undefined（权限闸据它查白名单，fail-closed）。 */
export function groupOfChatKey(key: string): string | undefined {
  const address = parseChatAddress(key);
  return address?.kind === "group" ? address.id : undefined;
}

/** 记忆主体 id：`qq:10001` / `wechat:wxid_abc`（记忆抽取与召回三处统一从这里派生）。 */
export function formatSubjectId(platform: PlatformId, userId: string | number): string {
  return `${platform}:${userId}`;
}

/** 归一化主人映射：兼容旧单字符串（视为 QQ 主人 `{ qq }`）；空串与缺失平台一律剔除。 */
export function normalizeMasters(input?: MasterMap | string): MasterMap {
  if (input === undefined) return {};
  if (typeof input === "string") return input.length > 0 ? { qq: input } : {};
  const result: MasterMap = {};
  for (const platform of PLATFORMS) {
    const value = input[platform];
    if (typeof value === "string" && value.length > 0) result[platform] = value;
  }
  return result;
}

export function hasAnyMaster(masters?: MasterMap | string): boolean {
  return Object.values(normalizeMasters(masters)).length > 0;
}

/** 平台内主人判定：只认该平台的主人号（QQ 主人号在微信会话不算主人）。 */
export function isMasterUser(masters: MasterMap | string | undefined, platform: PlatformId, userId: string | number): boolean {
  const master = normalizeMasters(masters)[platform];
  return master !== undefined && String(userId) === master;
}

/** 会话键所在平台（先剥人格后缀）；非法键返回 undefined，调用方据此 fail closed 或走单平台回退。 */
export function platformOfChatKey(chatKey: string): PlatformId | undefined {
  return parseChatAddress(chatKey)?.platform;
}

/**
 * 触发者是否主人（工具执行期身份闸的统一口径）：
 * - 会话平台可判定：按该平台主人号严格比对（平台隔离）；
 * - 平台不可判定（旧接线 / 测试夹具没给 chatKeyOf）：只在恰好配置了一个平台的主人时按该主人比对，
 *   配了多个平台或一个都没配一律 false（fail closed，不猜平台）。
 */
export function isMasterUserOn(masters: MasterMap | string | undefined, platform: PlatformId | undefined, userId: string | number): boolean {
  if (platform !== undefined) return isMasterUser(masters, platform, userId);
  const entries = Object.values(normalizeMasters(masters));
  return entries.length === 1 && String(userId) === entries[0];
}

/** 私聊会话是否主人私聊：只认该平台的主人号；群聊 / 非法键恒 false。 */
export function isMasterPrivateChat(masters: MasterMap | string | undefined, chatKey: string): boolean {
  const address = parseChatAddress(chatKey);
  if (address === undefined || address.kind !== "private") return false;
  return isMasterUser(masters, address.platform, address.id);
}
