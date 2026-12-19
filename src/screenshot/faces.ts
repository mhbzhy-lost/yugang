/**
 * QQ 小表情（face 段）与贴表情回应（emoji_likes_list）的纯文案映射，供消息截图渲染使用。
 *
 * 只收录 go-cqhttp / NapCat 社区长期记载、可确信的常用 id（群聊高频的 ~100 条）；
 * 未收录的 id 一律回退 `[表情#id]`——宁可露出数字也不臆造名字（截图会被群友当真）。
 * 本模块零依赖、零 IO；真正的 HTML 转义由渲染端（renderer-server/template.mjs）统一完成。
 */

/** QQ 小表情 id → 名称。键为十进制字符串（NapCat `face` 段 `id` 即此）。 */
export const QQ_FACE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "0": "惊讶",
  "1": "撇嘴",
  "2": "色",
  "3": "发呆",
  "4": "得意",
  "5": "流泪",
  "6": "害羞",
  "7": "闭嘴",
  "8": "睡",
  "9": "大哭",
  "10": "尴尬",
  "11": "发怒",
  "12": "调皮",
  "13": "呲牙",
  "14": "微笑",
  "15": "难过",
  "16": "酷",
  "18": "抓狂",
  "19": "吐",
  "20": "偷笑",
  "21": "可爱",
  "22": "白眼",
  "23": "傲慢",
  "24": "饥饿",
  "25": "困",
  "26": "惊恐",
  "27": "流汗",
  "28": "憨笑",
  "29": "悠闲",
  "30": "奋斗",
  "31": "咒骂",
  "32": "疑问",
  "33": "嘘",
  "34": "晕",
  "35": "折磨",
  "36": "衰",
  "37": "骷髅",
  "38": "敲打",
  "39": "再见",
  "41": "发抖",
  "42": "爱情",
  "43": "跳跳",
  "46": "猪头",
  "49": "拥抱",
  "53": "蛋糕",
  "54": "闪电",
  "55": "炸弹",
  "56": "刀",
  "57": "足球",
  "58": "便便",
  "59": "咖啡",
  "60": "饭",
  "61": "玫瑰",
  "63": "枯萎",
  "64": "嘴唇",
  "66": "爱心",
  "67": "心碎",
  "69": "礼物",
  "74": "太阳",
  "75": "月亮",
  "76": "赞",
  "77": "踩",
  "78": "握手",
  "79": "胜利",
  "85": "飞吻",
  "86": "怄火",
  "89": "西瓜",
  "96": "冷汗",
  "97": "擦汗",
  "99": "鼓掌",
  "100": "糗大了",
  "101": "坏笑",
  "102": "左哼哼",
  "103": "右哼哼",
  "104": "哈欠",
  "105": "鄙视",
  "106": "委屈",
  "107": "快哭了",
  "109": "阴险",
  "110": "亲亲",
  "111": "吓",
  "112": "可怜",
  "116": "菜刀",
  "118": "抱拳",
  "121": "差劲",
  "122": "爱",
  "123": "没有",
  "124": "手枪",
  "125": "票票",
  "277": "狗头",
});

/** 查表情名；未收录返回 undefined。 */
export function qqFaceName(id: string | number | null | undefined): string | undefined {
  return QQ_FACE_NAMES[String(id ?? "").trim()];
}

/**
 * face 段 → 渲染用完整标签：`[狗头]` / `[微笑]`；未命中回退 `[表情#id]`（id 为空亦然）。
 * 渲染端把整串 escapeHtml 后作为表情徽章文本。
 */
export function formatQqFace(id: string | number | null | undefined): string {
  const key = String(id ?? "").trim();
  const name = QQ_FACE_NAMES[key];
  return name ? `[${name}]` : `[表情#${key}]`;
}

/**
 * 贴表情回应（emoji_likes_list.emoji_id）→ 胶囊文案。
 * NapCat 对 Unicode 表情给的是 UTF-32 码点的十进制（如 128516 = 😄、10084 = ❤），对 QQ 小表情给的是 face id（≤ 约 330）；
 * `emoji_type === "1"` 明确表示 QQ 系统表情。判定：emoji_type 为 "1" 或数值 < 1000 的一律按 QQ 小表情查表（未收录回退 `[表情#id]`），
 * 其余视为 Unicode 码点还原（代理区 / 超出 Unicode 标量范围的回退 `[id]`，不出怪字符）；非纯数字原样透传（仍受渲染端 escapeHtml 保护）。
 */
export function formatEmojiLike(emojiId: string | number | null | undefined, emojiType?: unknown): string {
  const key = String(emojiId ?? "").trim();
  if (!/^\d{1,8}$/.test(key)) return key;
  const code = Number(key);
  const isQqFace = (typeof emojiType === "string" || typeof emojiType === "number") && String(emojiType) === "1";
  if (isQqFace || code < 1000) return formatQqFace(key);
  if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return `[${key}]`;
  return String.fromCodePoint(code);
}
