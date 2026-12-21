/**
 * QQ 群聊消息 → 静态 HTML 模板（无网渲染 sidecar `yugang-renderer` 专用）。
 *
 * 安全契约（2026-12-19 Phase 2 设计 §1/§3.3）：
 *   • 只接受强 Schema 校验的结构化 payload，**绝不接受原始 HTML/JS**；
 *   • 所有文本严格 `escapeHtml`（& < > " '），零 `<script>`、零内联事件、零外链；
 *   • 图片 / 头像只允许 `data:image/(png|jpeg|webp|gif);base64,...`（SVG 一律拒绝）；
 *   • 内置严格 CSP：`default-src 'none'; img-src data:; style-src 'unsafe-inline'`。
 *
 * 零第三方依赖：仅 Node 26 内置。
 */

export const CSP_DIRECTIVES = Object.freeze(["default-src 'none'", "img-src data:", "style-src 'unsafe-inline'"]);
export const CSP_HEADER = CSP_DIRECTIVES.join("; ");

/** 逻辑宽 440 CSS px；2× DPR 由 CDP 侧负责，模板只按逻辑像素排版。 */
export const TEMPLATE_WIDTH_CSS = 440;

export const THEMES = Object.freeze(["light", "dark"]);
export const MAX_MESSAGES = 15;
/** 单条消息内嵌图片上限。 */
export const MAX_IMAGES_PER_MESSAGE = 2;
/** 居中时间分隔条：相邻两条消息（距上一条分隔条）相差 ≥ 5 分钟才新插一条（手机 NTQQ 口径）。 */
export const TIME_DIVIDER_GAP_MS = 300_000;

/** 仅允许的 dataURL 形态（严格 base64 字符集，杜绝 `data:` 载荷注入）。 */
export const DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

const SEGMENT_TYPES = new Set([
  "text",
  "at",
  "face",
  "mface",
  "image",
  "reply",
  "record",
  "video",
  "json",
  "file",
  "node",
]);
const SENDER_ROLES = new Set(["owner", "admin", "member"]);

const COLOR_RE = /^#[0-9a-f]{6}$/i;

/**
 * QQ 小表情 id → 名称表（NapCat `face` 段 `id` 即 QQ 表情 ID）：与宿主 `src/screenshot/faces.ts` 的 QQ_FACE_NAMES 键集与名称
 * 逐条一致（297 条 = 282 条腾讯 NTQQ 实机 face_config.json 官方 sysface + 15 条老经典兼容条目；test/screenshot-host.test.ts 双向守卫），
 * 渲染端独立零依赖、无法 import 宿主，故整表镜像。未收录的 id 回退为 `[表情#id]`。
 */
export const QQ_FACE_LABELS = Object.freeze({
  // ── 经典段 0–134：腾讯 NTQQ 官方 sysface + 15 条老经典兼容条目（标「兼容」） ──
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
  "54": "闪电", // 老经典兼容（官方表未收录）
  "55": "炸弹",
  "56": "刀",
  "57": "足球", // 老经典兼容（官方表未收录）
  "59": "便便",
  "60": "咖啡",
  "61": "饭", // 老经典兼容（官方表未收录）
  "63": "玫瑰",
  "64": "凋谢",
  "66": "爱心",
  "67": "心碎",
  "69": "礼物", // 老经典兼容（官方表未收录）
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
  "98": "抠鼻",
  "99": "鼓掌",
  "100": "糗大了",
  "101": "坏笑",
  "102": "左哼哼",
  "103": "右哼哼",
  "104": "哈欠",
  "105": "鄙视",
  "106": "委屈",
  "107": "快哭了",
  "108": "阴险",
  "109": "左亲亲",
  "110": "吓",
  "111": "可怜",
  "112": "菜刀",
  "113": "啤酒", // 老经典兼容（官方表未收录）
  "114": "篮球",
  "115": "乒乓", // 老经典兼容（官方表未收录）
  "116": "示爱",
  "117": "瓢虫", // 老经典兼容（官方表未收录）
  "118": "抱拳",
  "119": "勾引",
  "120": "拳头",
  "121": "差劲",
  "122": "爱你",
  "123": "NO",
  "124": "OK",
  "125": "转圈",
  "126": "磕头", // 老经典兼容（官方表未收录）
  "127": "回头", // 老经典兼容（官方表未收录）
  "128": "跳绳", // 老经典兼容（官方表未收录）
  "129": "挥手",
  "130": "激动", // 老经典兼容（官方表未收录）
  "131": "街舞", // 老经典兼容（官方表未收录）
  "132": "献吻", // 老经典兼容（官方表未收录）
  "133": "左太极", // 老经典兼容（官方表未收录）
  "134": "右太极", // 老经典兼容（官方表未收录）
  // ── 现代段 137–357：腾讯 NTQQ 官方 sysface ──
  "137": "鞭炮",
  "144": "喝彩",
  "146": "爆筋",
  "147": "棒棒糖",
  "148": "喝奶",
  "169": "手枪",
  "171": "茶",
  "172": "眨眼睛",
  "173": "泪奔",
  "174": "无奈",
  "175": "卖萌",
  "176": "小纠结",
  "177": "喷血",
  "178": "斜眼笑",
  "179": "doge",
  "180": "惊喜",
  "181": "戳一戳",
  "182": "笑哭",
  "183": "我最美",
  "185": "羊驼",
  "187": "幽灵",
  "193": "大笑",
  "194": "不开心",
  "198": "呃",
  "200": "求求",
  "201": "点赞",
  "202": "无聊",
  "203": "托脸",
  "204": "吃",
  "206": "害怕",
  "210": "飙泪",
  "211": "我不看",
  "212": "托腮",
  "214": "啵啵",
  "215": "糊脸",
  "216": "拍头",
  "217": "扯一扯",
  "218": "舔一舔",
  "219": "蹭一蹭",
  "221": "顶呱呱",
  "222": "抱抱",
  "223": "暴击",
  "224": "开枪",
  "225": "撩一撩",
  "226": "拍桌",
  "227": "拍手",
  "229": "干杯",
  "230": "嘲讽",
  "231": "哼",
  "232": "佛系",
  "233": "掐一掐",
  "235": "颤抖",
  "237": "偷看",
  "238": "扇脸",
  "239": "原谅",
  "240": "喷脸",
  "241": "生日快乐",
  "243": "甩头",
  "244": "扔狗",
  "262": "脑阔疼",
  "263": "沧桑",
  "264": "捂脸",
  "265": "辣眼睛",
  "266": "哦哟",
  "267": "头秃",
  "268": "问号脸",
  "269": "暗中观察",
  "270": "emm",
  "271": "吃瓜",
  "272": "呵呵哒",
  "273": "我酸了",
  "277": "汪汪",
  "278": "汗",
  "281": "无眼笑",
  "282": "敬礼",
  "283": "狂笑",
  "284": "面无表情",
  "285": "摸鱼",
  "286": "魔鬼笑",
  "287": "哦",
  "288": "请",
  "289": "睁眼",
  "290": "敲开心",
  "292": "让我康康",
  "293": "摸锦鲤",
  "294": "期待",
  "295": "拿到红包",
  "297": "拜谢",
  "298": "元宝",
  "299": "牛啊",
  "300": "胖三斤",
  "301": "好闪",
  "302": "左拜年",
  "303": "右拜年",
  "305": "右亲亲",
  "306": "牛气冲天",
  "307": "喵喵",
  "311": "打call",
  "312": "变形",
  "314": "仔细分析",
  "317": "菜汪",
  "318": "崇拜",
  "319": "比心",
  "320": "庆祝",
  "322": "拒绝",
  "323": "嫌弃",
  "324": "吃糖",
  "325": "惊吓",
  "326": "生气",
  "332": "举牌牌",
  "333": "烟花",
  "334": "虎虎生威",
  "336": "豹富",
  "337": "花朵脸",
  "338": "我想开了",
  "339": "舔屏",
  "341": "打招呼",
  "342": "酸Q",
  "343": "我方了",
  "344": "大怨种",
  "345": "红包多多",
  "346": "你真棒棒",
  "347": "大展宏兔",
  "348": "福萝卜",
  "349": "坚强",
  "350": "贴贴",
  "351": "敲敲",
  "352": "咦",
  "353": "拜托",
  "354": "尊嘟假嘟",
  "355": "耶",
  "356": "666",
  "357": "裂开",
  // ── 扩展段 358–417：腾讯 NTQQ 后续新增 ──
  "358": "骰子",
  "359": "包剪锤",
  "360": "亲亲",
  "361": "狗狗笑哭",
  "362": "好兄弟",
  "363": "狗狗可怜",
  "364": "超级赞",
  "365": "狗狗生气",
  "366": "芒狗",
  "367": "狗狗疑问",
  "368": "奥特笑哭",
  "369": "彩虹",
  "370": "祝贺",
  "371": "冒泡",
  "372": "气呼呼",
  "373": "忙",
  "374": "波波流泪",
  "375": "超级鼓掌",
  "376": "跺脚",
  "377": "嗨",
  "378": "企鹅笑哭",
  "379": "企鹅流泪",
  "380": "真棒",
  "381": "路过",
  "382": "emo",
  "383": "企鹅爱心",
  "384": "晚安",
  "385": "太气了",
  "386": "呜呜呜",
  "387": "太好笑",
  "388": "太头疼",
  "389": "太赞了",
  "390": "太头秃",
  "391": "太沧桑",
  "392": "龙年快乐",
  "393": "新年中龙",
  "394": "新年大龙",
  "395": "略略略",
  "396": "狼狗",
  "397": "抛媚眼",
  "398": "超级ok",
  "399": "tui",
  "400": "快乐",
  "401": "超级转圈",
  "402": "别说话",
  "403": "出去玩",
  "404": "闪亮登场",
  "405": "好运来",
  "406": "姐是女王",
  "407": "我听听",
  "408": "臭美",
  "409": "送你花花",
  "410": "么么哒",
  "411": "一起嗨",
  "412": "开心",
  "413": "摇起来",
  "415": "划龙舟",
  "416": "中龙舟",
  "417": "大龙舟",
});

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

class PayloadError extends Error {
  constructor(message) {
    super(message);
    this.name = "PayloadError";
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value, field, { max = 500, allowEmpty = true } = {}) {
  if (typeof value !== "string") throw new PayloadError(`${field} 必须是字符串`);
  if (!allowEmpty && value.length === 0) throw new PayloadError(`${field} 不能为空`);
  if (value.length > max) throw new PayloadError(`${field} 超长（>${max}）`);
  return value;
}

function optionalString(value, field, opts) {
  if (value === undefined || value === null) return undefined;
  return requireString(value, field, opts);
}

function requireDataUrl(value, field) {
  if (typeof value !== "string" || !DATA_URL_RE.test(value)) {
    throw new PayloadError(`${field} 必须是 data:image/(png|jpeg|webp|gif);base64 形态的 dataUrl`);
  }
  return value;
}

function normalizeSegment(raw, idx) {
  if (!isPlainObject(raw)) throw new PayloadError(`segments[${idx}] 必须是对象`);
  const type = raw["type"];
  if (typeof type !== "string" || !SEGMENT_TYPES.has(type)) {
    throw new PayloadError(`segments[${idx}].type 非法：${String(type)}`);
  }
  switch (type) {
    case "text":
      return { type, text: requireString(raw["text"], `segments[${idx}].text`, { max: 4000 }) };
    case "at":
      return {
        type,
        qq: requireString(raw["qq"], `segments[${idx}].qq`, { max: 32 }),
        name: optionalString(raw["name"], `segments[${idx}].name`, { max: 128 }) ?? "",
      };
    case "face":
      return { type, id: requireString(raw["id"], `segments[${idx}].id`, { max: 32 }), label: optionalString(raw["label"], `segments[${idx}].label`, { max: 32 }) };
    case "mface":
      return {
        type,
        label: optionalString(raw["label"], `segments[${idx}].label`, { max: 32 }) ?? "[商城表情]",
        url: optionalString(raw["url"], `segments[${idx}].url`, { max: 32 }),
      };
    case "image":
      return {
        type,
        dataUrl: requireDataUrl(raw["dataUrl"], `segments[${idx}].dataUrl`),
        summary: optionalString(raw["summary"], `segments[${idx}].summary`, { max: 64 }),
      };
    case "reply":
      return {
        type,
        text: requireString(raw["text"], `segments[${idx}].text`, { max: 500 }),
        senderName: optionalString(raw["senderName"], `segments[${idx}].senderName`, { max: 128 }),
        time: optionalNonNegativeNumber(raw["time"], `segments[${idx}].time`, Number.MAX_SAFE_INTEGER),
        imageDataUrl:
          raw["imageDataUrl"] === undefined || raw["imageDataUrl"] === null
            ? undefined
            : requireDataUrl(raw["imageDataUrl"], `segments[${idx}].imageDataUrl`),
      };
    case "record":
      return { type, duration: requireNonNegativeNumber(raw["duration"], `segments[${idx}].duration`, 3600) };
    case "video":
    case "json":
    case "file":
      return { type, summary: optionalString(raw["summary"], `segments[${idx}].summary`, { max: 64 }) };
    case "node":
      return { type, summary: optionalString(raw["summary"], `segments[${idx}].summary`, { max: 64 }) };
    default:
      throw new PayloadError(`segments[${idx}].type 不支持：${type}`);
  }
}

function requireNonNegativeNumber(value, field, max) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    throw new PayloadError(`${field} 必须是 0..${max} 的数字`);
  }
  return value;
}

function optionalNonNegativeNumber(value, field, max) {
  if (value === undefined || value === null) return undefined;
  return requireNonNegativeNumber(value, field, max);
}

function normalizeMessage(raw, idx) {
  if (!isPlainObject(raw)) throw new PayloadError(`messages[${idx}] 必须是对象`);
  const messageId = requireString(raw["messageId"], `messages[${idx}].messageId`, { max: 64, allowEmpty: false });
  const userId = requireString(raw["userId"], `messages[${idx}].userId`, { max: 32, allowEmpty: false });
  const senderName = requireString(raw["senderName"], `messages[${idx}].senderName`, { max: 128, allowEmpty: false });
  const time = requireNonNegativeNumber(raw["time"], `messages[${idx}].time`, Number.MAX_SAFE_INTEGER);
  const rawSegments = raw["segments"];
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
    throw new PayloadError(`messages[${idx}].segments 必须是非空数组`);
  }
  const segments = rawSegments.slice(0, 64).map(normalizeSegment);
  const imageCount = segments.filter((s) => s.type === "image").length;
  if (imageCount > MAX_IMAGES_PER_MESSAGE) {
    throw new PayloadError(`messages[${idx}] 内嵌图片超过 ${MAX_IMAGES_PER_MESSAGE} 张`);
  }

  const senderRole = raw["senderRole"] === undefined || raw["senderRole"] === null ? "member" : raw["senderRole"];
  if (typeof senderRole !== "string" || !SENDER_ROLES.has(senderRole)) {
    throw new PayloadError(`messages[${idx}].senderRole 非法：${String(senderRole)}`);
  }

  let senderLevel;
  if (raw["senderLevel"] !== undefined && raw["senderLevel"] !== null) {
    senderLevel = requireNonNegativeNumber(raw["senderLevel"], `messages[${idx}].senderLevel`, 100);
  }

  let senderTitleColor;
  if (raw["senderTitleColor"] !== undefined && raw["senderTitleColor"] !== null) {
    if (typeof raw["senderTitleColor"] !== "string" || !COLOR_RE.test(raw["senderTitleColor"])) {
      throw new PayloadError(`messages[${idx}].senderTitleColor 必须是 #rrggbb`);
    }
    senderTitleColor = raw["senderTitleColor"];
  }

  let emojiLikes;
  if (raw["emojiLikes"] !== undefined && raw["emojiLikes"] !== null) {
    if (!Array.isArray(raw["emojiLikes"])) throw new PayloadError(`messages[${idx}].emojiLikes 必须是数组`);
    emojiLikes = raw["emojiLikes"].slice(0, 12).map((like, likeIdx) => {
      if (!isPlainObject(like)) throw new PayloadError(`messages[${idx}].emojiLikes[${likeIdx}] 必须是对象`);
      return {
        emojiId: requireString(like["emojiId"], `messages[${idx}].emojiLikes[${likeIdx}].emojiId`, { max: 32, allowEmpty: false }),
        count: requireNonNegativeNumber(like["count"], `messages[${idx}].emojiLikes[${likeIdx}].count`, 10_000),
      };
    });
  }

  let avatarDataUrl;
  if (raw["avatarDataUrl"] !== undefined && raw["avatarDataUrl"] !== null) {
    avatarDataUrl = requireDataUrl(raw["avatarDataUrl"], `messages[${idx}].avatarDataUrl`);
  }

  const senderCard = optionalString(raw["senderCard"], `messages[${idx}].senderCard`, { max: 128 });
  const senderTitle = optionalString(raw["senderTitle"], `messages[${idx}].senderTitle`, { max: 64 });

  return {
    messageId,
    userId,
    senderName,
    senderCard,
    senderTitle,
    senderTitleColor,
    senderRole,
    senderLevel,
    time,
    avatarDataUrl,
    segments,
    emojiLikes,
  };
}

/**
 * 强校验并归一化 payload。任何非法字段抛 `PayloadError`（服务端映射为 400）。
 * @param {unknown} input
 */
export function validateRenderPayload(input) {
  if (!isPlainObject(input)) throw new PayloadError("payload 必须是 JSON 对象");
  const theme = input["theme"];
  if (typeof theme !== "string" || !THEMES.includes(theme)) {
    throw new PayloadError("theme 仅支持 light | dark");
  }
  const rawMessages = input["messages"];
  if (!Array.isArray(rawMessages) || rawMessages.length < 1 || rawMessages.length > MAX_MESSAGES) {
    throw new PayloadError(`messages 长度必须为 1..${MAX_MESSAGES}`);
  }
  const messages = rawMessages.map(normalizeMessage);
  return {
    theme,
    groupName: optionalString(input["groupName"], "groupName", { max: 128 }),
    dateLabel: optionalString(input["dateLabel"], "dateLabel", { max: 64 }),
    messages,
  };
}

/* ───────────── 渲染 ───────────── */

function formatClock(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 由 userId 哈希派生稳定的占位底色（无头像时用）。 */
function fallbackHue(userId) {
  let h = 0;
  for (let i = 0; i < userId.length; i += 1) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return h % 360;
}

const graphemeSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "grapheme" }) : undefined;

/**
 * 首个完整字素簇（头像占位用）：Emoji 代理对、ZWJ 组合、区域指示符等都不被切成半个码点；无 Intl.Segmenter 时退回首个码点。
 * 全空白 / 空串给 `?`。
 */
export function firstGlyph(name) {
  const trimmed = String(name ?? "").trim();
  if (!trimmed) return "?";
  if (graphemeSegmenter) {
    for (const { segment } of graphemeSegmenter.segment(trimmed)) return segment || "?";
  }
  return Array.from(trimmed)[0] ?? "?";
}

function renderAvatar(msg) {
  if (msg.avatarDataUrl) {
    return `<div class="avatar"><img src="${msg.avatarDataUrl}" alt=""></div>`;
  }
  return `<div class="avatar avatar-fallback" style="background:hsl(${fallbackHue(msg.userId)},45%,55%)">${escapeHtml(firstGlyph(msg.senderName))}</div>`;
}

function renderBadges(msg) {
  const out = [];
  if (msg.senderRole === "owner") out.push(`<span class="badge badge-owner">群主</span>`);
  if (msg.senderRole === "admin") out.push(`<span class="badge badge-admin">管理员</span>`);
  if (msg.senderTitle) {
    // 自定义头衔色只作浅色描边 / 前景（实底 + 任意底色对比度不可控）；默认柔和紫实底白字
    const attrs = msg.senderTitleColor
      ? ` class="badge badge-title badge-title-custom" style="color:${msg.senderTitleColor}"`
      : ` class="badge badge-title"`;
    out.push(`<span${attrs}>${escapeHtml(msg.senderTitle)}</span>`);
  }
  // senderLevel 仍按契约校验（宿主会传），但手机 NTQQ 不显示刺眼的绿色 Lv.xx 胶囊，这里不再渲染
  return out.join("");
}

/** 被引用消息缩略图已渲染时不再重复输出的纯占位文本。 */
const REPLY_IMAGE_PLACEHOLDER_TEXT = "[图片]";

/**
 * NTQQ 风格引用卡：无左竖线的浅灰圆角卡；顶行「发信人 + 时间 + ↑」，可选缩略图，正文 2 行截断。
 * 只有 senderName 或 time 至少一个非空才输出顶行（占位 [引用消息] 不带空名字标签）；已有缩略图时纯 [图片] 占位不再输出文本行。
 */
function renderQuote(seg) {
  const senderName = String(seg.senderName ?? "").trim();
  const timeText = formatClock(seg.time);
  const head =
    senderName || timeText
      ? `<div class="quote-head">${senderName ? `<span class="quote-name">${escapeHtml(senderName)}</span>` : ""}${timeText ? `<span class="quote-time">${escapeHtml(timeText)}</span>` : ""}<span class="quote-jump" aria-hidden="true">↑</span></div>`
      : "";
  const image = seg.imageDataUrl ? `<div class="quote-img"><img src="${seg.imageDataUrl}" alt=""></div>` : "";
  const text =
    seg.text && !(seg.imageDataUrl && seg.text.trim() === REPLY_IMAGE_PLACEHOLDER_TEXT)
      ? `<div class="quote-text">${escapeHtml(seg.text)}</div>`
      : "";
  return `<div class="quote">${head}${image}${text}</div>`;
}

function renderSegment(seg) {
  switch (seg.type) {
    case "text":
      return escapeHtml(seg.text);
    case "at":
      return `<span class="at">@${escapeHtml(seg.name || seg.qq)}</span>`;
    case "face": {
      const label = seg.label ?? (QQ_FACE_LABELS[seg.id] ? `[${QQ_FACE_LABELS[seg.id]}]` : `[表情#${seg.id}]`);
      return `<span class="face" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
    }
    case "mface":
      return `<span class="mface">${escapeHtml(seg.label ?? "[商城表情]")}</span>`;
    case "image":
      return `<span class="bubble-image"><img src="${seg.dataUrl}" alt="${escapeHtml(seg.summary ?? "图片")}"></span>`;
    case "reply":
      return renderQuote(seg);
    case "record":
      return `<span class="bubble-record"><span class="record-icon"></span>语音 ${Math.round(seg.duration)}"</span>`;
    case "video":
      return `<span class="bubble-card">[视频]${seg.summary ? ` ${escapeHtml(seg.summary)}` : ""}</span>`;
    case "json":
      return `<span class="bubble-card">[卡片]${seg.summary ? ` ${escapeHtml(seg.summary)}` : ""}</span>`;
    case "file":
      return `<span class="bubble-card">[文件]${seg.summary ? ` ${escapeHtml(seg.summary)}` : ""}</span>`;
    case "node":
      return `<span class="bubble-card">[转发]${seg.summary ? ` ${escapeHtml(seg.summary)}` : ""}</span>`;
    default:
      return "";
  }
}

function renderBubble(msg) {
  const body = msg.segments.map(renderSegment).join("");
  const quoteCount = msg.segments.filter((s) => s.type === "reply").length;
  const images = msg.segments.filter((s) => s.type === "image").length;
  const classes = ["bubble"];
  if (quoteCount > 0) classes.push("has-quote");
  if (images > 0) classes.push("has-image");
  // 纯图片消息（没有任何文字 / @ / 表情 / 引用段）：裸圆角图，不套白底气泡（对齐手机 NTQQ）
  if (images > 0 && msg.segments.every((s) => s.type === "image")) classes.push("bubble-media-only");
  return `<div class="${classes.join(" ")}">${body}</div>`;
}

function renderLikes(msg) {
  if (!msg.emojiLikes || msg.emojiLikes.length === 0) return "";
  const pills = msg.emojiLikes
    .map((like) => `<span class="like-pill"><span class="like-emoji">${escapeHtml(like.emojiId)}</span><span class="like-count">${like.count}</span></span>`)
    .join("");
  return `<div class="likes">${pills}</div>`;
}

function renderMessage(msg) {
  const name = msg.senderCard || msg.senderName;
  return `<div class="msg">
  ${renderAvatar(msg)}
  <div class="msg-body">
    <div class="msg-head">${renderBadges(msg)}<span class="name">${escapeHtml(name)}</span></div>
    ${renderBubble(msg)}
    ${renderLikes(msg)}
  </div>
</div>`;
}

/**
 * 消息流：按需在消息间插入居中时间分隔条——首条带合法 time 的消息前必有，此后与上一条分隔条相差 ≥ TIME_DIVIDER_GAP_MS 再插；
 * 无 time（0 / 非法）的消息既不触发也不推进水位。
 */
function renderChat(messages) {
  let lastDividerTime = 0;
  const out = [];
  for (const msg of messages) {
    const t = msg.time;
    if (Number.isFinite(t) && t > 0 && (lastDividerTime === 0 || t - lastDividerTime >= TIME_DIVIDER_GAP_MS)) {
      out.push(`<div class="time-divider">${escapeHtml(formatClock(t))}</div>`);
      lastDividerTime = t;
    }
    out.push(renderMessage(msg));
  }
  return out.join("\n");
}

/** 通栏纯白顶栏（手机 NTQQ 顶部栏）：返回箭头 + 加粗群名 + 淡灰日期；群名 / 日期缺省留空，顶栏始终渲染。 */
function renderHeader(payload) {
  return `<div class="header"><span class="header-back" aria-hidden="true">‹</span><div class="header-group">${escapeHtml(payload.groupName ?? "")}</div><div class="header-date">${escapeHtml(payload.dateLabel ?? "")}</div></div>`;
}

const STYLE = `
:root{--bg:#F2F3F5;--header-bg:#FFFFFF;--bubble:#FFFFFF;--text:#191919;--sub:#8C8C8C;--at:#1E6FD9;--quote:#6E6E6E;--quote-bg:#F2F3F5;--divider:#EAECEF;--owner:#F5B247;--admin:#5AC8B8;--title:#B589E8;--card:#F2F3F5;--pill:#FFFFFF;--pill-border:#E5E6EB}
[data-theme="dark"]{--bg:#111111;--header-bg:#1C1C1E;--bubble:#262626;--text:#EDEDED;--sub:#8E8E93;--at:#5FA3FF;--quote:#A0A0A5;--quote-bg:rgba(255,255,255,0.08);--divider:#2A2A2A;--owner:#E59F32;--admin:#3CA89A;--title:#9B6FD6;--card:#2C2C2E;--pill:#2E2E2E;--pill-border:#3A3A3A}
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:var(--bg);color:var(--text);font-family:"Noto Sans CJK SC","Noto Sans SC","PingFang SC","Microsoft YaHei","Noto Color Emoji","Apple Color Emoji",sans-serif;font-size:15px;line-height:1.45;-webkit-font-smoothing:antialiased}
body{width:${TEMPLATE_WIDTH_CSS}px;padding:0;margin:0;word-break:break-word;overflow-wrap:anywhere}
.header{display:flex;align-items:center;gap:6px;height:44px;padding:0 14px;background:var(--header-bg);border-bottom:1px solid var(--divider)}
.header-back{flex:0 0 auto;font-size:26px;line-height:1;font-weight:300;color:var(--text);transform:translateY(-1px)}
.header-group{flex:1 1 auto;min-width:0;font-size:16px;font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.header-date{flex:0 0 auto;font-size:12px;color:var(--sub)}
.chat{padding:10px 14px 16px}
.time-divider{font-size:11.5px;color:var(--sub);text-align:center;margin:4px 0 12px;line-height:16px}
.msg{display:flex;align-items:flex-start;gap:10px;margin:0 0 12px}
.avatar{width:36px;height:36px;border-radius:50%;overflow:hidden;flex:0 0 36px;background:var(--card)}
.avatar-fallback{display:flex;align-items:center;justify-content:center;color:#fff;font-size:16px;font-weight:600}
.avatar img{width:100%;height:100%;display:block;object-fit:cover}
.msg-body{flex:1 1 auto;min-width:0;max-width:316px}
.msg-head{display:flex;align-items:center;flex-wrap:wrap;gap:4px;margin:0 0 4px 2px;min-height:18px}
.name{font-size:12px;color:var(--sub);max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge{display:inline-block;font-size:10px;line-height:14px;padding:1px 5px;border-radius:4px;font-weight:500;color:#fff;white-space:nowrap}
.badge-owner{background:var(--owner)}
.badge-admin{background:var(--admin)}
.badge-title{background:var(--title)}
.badge-title-custom{background:transparent;border:1px solid currentColor;line-height:12px;padding:0 5px}
.bubble{position:relative;display:inline-block;max-width:100%;padding:9px 12px;border-radius:10px;background:var(--bubble);font-size:15px;line-height:1.48;white-space:pre-wrap;vertical-align:top}
.bubble.has-quote{padding-top:8px}
.quote{background:var(--quote-bg);border-radius:7px;padding:7px 10px;margin:0 0 8px;font-size:12.5px;line-height:1.4;color:var(--quote)}
.quote-head{display:flex;align-items:center;gap:6px;min-width:0}
.quote-name{color:var(--quote);max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.quote-time{flex:0 0 auto;color:var(--sub);font-size:11px}
.quote-jump{flex:0 0 auto;margin-left:auto;color:var(--sub);font-size:11px}
.quote-img img{display:block;max-width:110px;max-height:110px;border-radius:4px;margin:4px 0 2px;object-fit:cover}
.quote-text{overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;white-space:pre-wrap}
.at{color:var(--at)}
.face{font-size:13px;color:var(--sub)}
.mface{font-size:13px;color:var(--sub)}
.bubble-image{display:block;margin:6px 0 0}
.bubble-image img{display:block;max-width:240px;max-height:260px;border-radius:6px}
.bubble-media-only{background:transparent;padding:0;border-radius:0}
.bubble-media-only .bubble-image:first-child{margin-top:0}
.bubble-media-only .bubble-image img{max-width:240px;max-height:300px;border-radius:10px}
.bubble-record{display:inline-flex;align-items:center;gap:6px;min-width:96px;color:var(--text)}
.record-icon{width:14px;height:14px;border-radius:50%;background:var(--at);display:inline-block}
.bubble-card{display:inline-block;background:var(--card);border-radius:6px;padding:8px 10px;font-size:13px;max-width:240px}
.likes{margin-top:5px;display:flex;flex-wrap:wrap;gap:6px}
.like-pill{display:inline-flex;align-items:center;gap:3px;background:var(--pill);border:1px solid var(--pill-border);border-radius:999px;padding:1px 7px;font-size:12px;line-height:16px}
.like-emoji{font-size:12px}
.truncated-tip{position:fixed;left:0;right:0;bottom:0;z-index:999;margin:0 14px 10px;padding:7px 10px;border-radius:6px;background:var(--card);color:var(--sub);font-size:12px;text-align:center}
`;

/**
 * 把已校验 payload 渲染为完整 HTML 文档。
 * @param {ReturnType<typeof validateRenderPayload>} payload
 * @param {{ truncated?: boolean }} [opts]
 */
export function renderQqMessagesHtml(payload, opts = {}) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.messages)) {
    throw new PayloadError("renderQqMessagesHtml 需要已校验的 payload");
  }
  const theme = THEMES.includes(payload.theme) ? payload.theme : "light";
  const chat = renderChat(payload.messages);
  const tip = opts.truncated ? `<div class="truncated-tip">内容过长，已截断显示</div>` : "";
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP_HEADER}">
<meta name="viewport" content="width=${TEMPLATE_WIDTH_CSS}">
<title>QQ 消息截图</title>
<style>${STYLE}</style>
</head>
<body>
${renderHeader(payload)}
<div class="chat">
${chat}
</div>
${tip}
</body>
</html>
`;
}

/** PayloadError 的判定辅助（服务端用于区分 400 与 5xx）。 */
export function isPayloadError(err) {
  return err instanceof PayloadError;
}
