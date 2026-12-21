/**
 * 宿主消息截图编排层（Phase 2 · Task 3）：`src/screenshot/{faces,avatar-cache,fetch-messages,client,index}.ts`。
 *
 * 锁定 Review Focus #2 / #3：
 *  - 跨群 fail-closed：`get_msg` 锚点缺 `group_id` 或不等于当前群一律拒绝（严禁把缺失当同群）；兼容 `message` 为 CQ 字符串；
 *  - 切片：无锚点剔除命令自身 `excludeMessageId`；锚点在最近 50 条内从锚点向后取；锚点更早则回退按 `messageSeq` 拉取并保留锚点；
 *    单条模式保留 `emoji_likes_list` 与 1 层同群引用预览；附图单条 ≤ 2、整图 ≤ 6，失败降级 `[图片]`，并发 ≤ 3；
 *  - 磁盘：头像按真实魔数原子写盘缓存 24h；截图校验 PNG 魔数后原子落盘、失败零残留，按 7 天 / 200 张清理；
 *  - 双入口共享群级单飞锁：同群并发第二次立即抛 `ScreenshotInFlightError`，不同群互不阻塞。
 * 全程不依赖网络、Docker 与 Chromium（渲染客户端打本地 http 桩）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupMemberRecord, OneBotSegment, RawOneBotMessage } from "../src/qq/types.ts";
import { compareMessageChronology } from "../src/qq/onebot.ts";
import { AVATAR_CACHE_TTL_MS, AVATAR_MIME_BY_EXT, QQ_AVATAR_URL, loadAvatarDataUrl } from "../src/screenshot/avatar-cache.ts";
import { QQ_EMOJI_ALIASES, QQ_FACE_NAMES, formatEmojiLike, formatQqFace, formatQqMface, qqFaceName, resolveQqEmojiInput } from "../src/screenshot/faces.ts";
import { QQ_FACE_LABELS } from "../renderer-server/template.mjs";
import { validateRenderPayload } from "../renderer-server/template.mjs";
import { createScreenshotGroupNameCache, isPlaceholderGroupName } from "../src/screenshot/group-name.ts";
import {
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGES_TOTAL,
  MEMBER_META_TTL_MS,
  PREFETCH_CONCURRENCY,
  ScreenshotFetchError,
  buildScreenshotPayload,
  createDefaultShrinkImage,
  createMemberMetaCache,
  type ScreenshotOneBot,
} from "../src/screenshot/fetch-messages.ts";
import {
  SCREENSHOT_FILE_RE,
  SCREENSHOT_MAX_FILES,
  SCREENSHOT_RETENTION_MS,
  ScreenshotRenderError,
  cleanupScreenshots,
  renderQqMessagesPng,
} from "../src/screenshot/client.ts";
import {
  ScreenshotInFlightError,
  createQqScreenshotService,
  resetScreenshotInFlightForTest,
  type QqScreenshotServiceDeps,
  type ScreenshotRequest,
} from "../src/screenshot/index.ts";
/** 1×1 透明 PNG 的真实字节（魔数校验用）。 */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
/** 只带 JPEG 魔数的字节（sniffImageMagic 只看文件头）。 */
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
/** RIFF....WEBP 魔数。 */
const WEBP_MAGIC = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0x00, 0x00, 0x00]), Buffer.from("WEBP")]);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString("base64")}`;

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `yugang-${prefix}-`));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function range(from: number, count: number): number[] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => from + i);
}

/** 当前群（groupId 缺省 100）的一条原始消息：message_seq = Number(id)，time 单调；extra 允许任意 OneBot 顶层字段（如语音 duration）。 */
function rawMsg(id: string, extra: Partial<RawOneBotMessage> & { groupId?: string } & Record<string, unknown> = {}): RawOneBotMessage {
  const { groupId, ...rest } = extra;
  return {
    message_id: id,
    message_seq: Number(id),
    time: 1_700_000_000 + Number(id),
    group_id: groupId ?? "100",
    user_id: "2000",
    sender: { user_id: "2000", nickname: "张三", role: "member" },
    message: [{ type: "text", data: { text: `消息${id}` } }],
    ...rest,
  };
}

function member(userId: string, patch: Partial<GroupMemberRecord> = {}): GroupMemberRecord {
  return {
    groupId: "100",
    userId,
    nickname: `成员${userId}`,
    card: "",
    role: "member",
    title: "",
    level: "1",
    qqLevel: 20,
    sex: "male",
    age: 18,
    area: "",
    joinTime: 0,
    lastSentTime: 0,
    titleExpireTime: 0,
    shutUpTimestamp: 0,
    unfriendly: false,
    cardChangeable: true,
    isRobot: false,
    ...patch,
  };
}

interface FakeHistoryOpts {
  count: number;
  messageSeq?: number;
  reverseOrder?: boolean;
}

/** 把 OneBot 三个只读接口打成可编程桩：记录每次调用（含参数），按 handler 回包（桩内抛错即模拟底层报错）。 */
function fakeOneBot(opts: {
  getMessage?: (id: string) => RawOneBotMessage | null;
  history?: (groupId: string, o: FakeHistoryOpts) => RawOneBotMessage[];
  members?: GroupMemberRecord[];
} = {}) {
  const calls: string[] = [];
  const getMessageCalls: string[] = [];
  const historyCalls: Array<{ groupId: string } & FakeHistoryOpts> = [];
  let memberCalls = 0;
  let failMembers = false;
  const onebot: ScreenshotOneBot = {
    getMessage: async (id) => {
      const key = String(id);
      getMessageCalls.push(key);
      calls.push(`get_msg:${key}`);
      return opts.getMessage ? opts.getMessage(key) : null;
    },
    groupMsgHistory: async (groupId, o = {}) => {
      const groupIdText = String(groupId);
      const req = {
        count: o.count ?? 20,
        ...(o.messageSeq !== undefined ? { messageSeq: o.messageSeq } : {}),
        ...(o.reverseOrder !== undefined ? { reverseOrder: o.reverseOrder } : {}),
      };
      historyCalls.push({ groupId: groupIdText, ...req });
      calls.push(`history:${groupIdText}:count=${req.count}${req.messageSeq !== undefined ? `:seq=${req.messageSeq}` : ""}${req.reverseOrder ? ":rev" : ""}`);
      const list = opts.history ? opts.history(groupIdText, req) : range(1, req.count).map((n) => rawMsg(String(n), { groupId: groupIdText }));
      return [...list].sort(compareMessageChronology);
    },
    groupMembersFull: async () => {
      memberCalls += 1;
      calls.push("members");
      if (failMembers) throw new Error("get_group_member_list 超时");
      return opts.members ?? [];
    },
  };
  const deps = {
    onebot,
    members: createMemberMetaCache(onebot),
    loadAvatar: async () => undefined,
  };
  return { onebot, deps, calls, getMessageCalls, historyCalls, get memberCalls() { return memberCalls; }, set failMembers(v: boolean) { failMembers = v; } };
}

// ─── faces ───

test("faces：常用 QQ 小表情 id 映射为 [名]，未命中回退 [表情#id]；贴表情 emojiId 为 Unicode 码点时还原为真实字符", () => {
  assert.ok(Object.keys(QQ_FACE_NAMES).length >= 90, "常用表情表应覆盖 ~100 条");
  assert.equal(formatQqFace("277"), "[汪汪]", "277 按腾讯 NTQQ face_config.json 是汪汪（旧表错标狗头；狗头 = 179 doge）");
  assert.equal(formatQqFace("179"), "[doge]");
  assert.equal(formatQqFace(178), "[斜眼笑]");
  assert.equal(formatQqFace("182"), "[笑哭]");
  assert.equal(formatQqFace("319"), "[比心]");
  assert.equal(formatQqFace("14"), "[微笑]");
  assert.equal(formatQqFace(66), "[爱心]");
  assert.equal(formatQqFace("999999"), "[表情#999999]");
  assert.equal(formatQqFace(""), "[表情#]");
  assert.equal(formatQqFace(undefined), "[表情#]");
  assert.equal(formatQqFace("constructor"), "[表情#constructor]", "原型链键不得冒充表情名");
  assert.equal(qqFaceName("__proto__"), undefined);
  assert.equal(formatEmojiLike(String(0x1f60d)), "😍", "QQ 贴表情的 emoji_id 是 UTF-32 码点十进制（😍 = U+1F60D）");
  assert.equal(formatEmojiLike(String(0x2764)), "❤", "BMP 内的 Unicode 表情同样还原");
  assert.equal(formatEmojiLike("66"), "[爱心]", "QQ 小表情 id 走表情表");
  assert.equal(formatEmojiLike("999"), "[表情#999]", "< 1000 一律按 QQ 小表情（未收录回退），不会被当成码点变怪字符");
  assert.equal(formatEmojiLike("66", "1"), "[爱心]");
  assert.equal(formatEmojiLike("999", "1"), "[表情#999]");
  assert.equal(formatEmojiLike("128525", "2"), "😍");
  assert.equal(formatEmojiLike(String(0xd800)), "[55296]", "代理区不是合法标量值，回退 [id]");
  assert.equal(formatEmojiLike("abc"), "abc", "非数字原样透传（渲染端仍 escapeHtml）");
});

/** macmini QQ 客户端实机 `face_config.json` 导出的 282 条官方 sysface（id → 官方中文名，2026-12-21）；宿主表情表的真源夹具。 */
const NTQQ_OFFICIAL_SYSFACE: Record<string, string> = {
  "0": "惊讶", "1": "撇嘴", "2": "色", "3": "发呆", "4": "得意", "5": "流泪", "6": "害羞", "7": "闭嘴", "8": "睡", "9": "大哭", "10": "尴尬", "11": "发怒",
  "12": "调皮", "13": "呲牙", "14": "微笑", "15": "难过", "16": "酷", "18": "抓狂", "19": "吐", "20": "偷笑", "21": "可爱", "22": "白眼", "23": "傲慢", "24": "饥饿",
  "25": "困", "26": "惊恐", "27": "流汗", "28": "憨笑", "29": "悠闲", "30": "奋斗", "31": "咒骂", "32": "疑问", "33": "嘘", "34": "晕", "35": "折磨", "36": "衰",
  "37": "骷髅", "38": "敲打", "39": "再见", "41": "发抖", "42": "爱情", "43": "跳跳", "46": "猪头", "49": "拥抱", "53": "蛋糕", "55": "炸弹", "56": "刀", "59": "便便",
  "60": "咖啡", "63": "玫瑰", "64": "凋谢", "66": "爱心", "67": "心碎", "74": "太阳", "75": "月亮", "76": "赞", "77": "踩", "78": "握手", "79": "胜利", "85": "飞吻",
  "86": "怄火", "89": "西瓜", "96": "冷汗", "97": "擦汗", "98": "抠鼻", "99": "鼓掌", "100": "糗大了", "101": "坏笑", "102": "左哼哼", "103": "右哼哼", "104": "哈欠", "105": "鄙视",
  "106": "委屈", "107": "快哭了", "108": "阴险", "109": "左亲亲", "110": "吓", "111": "可怜", "112": "菜刀", "114": "篮球", "116": "示爱", "118": "抱拳", "119": "勾引", "120": "拳头",
  "121": "差劲", "122": "爱你", "123": "NO", "124": "OK", "125": "转圈", "129": "挥手", "137": "鞭炮", "144": "喝彩", "146": "爆筋", "147": "棒棒糖", "148": "喝奶", "169": "手枪",
  "171": "茶", "172": "眨眼睛", "173": "泪奔", "174": "无奈", "175": "卖萌", "176": "小纠结", "177": "喷血", "178": "斜眼笑", "179": "doge", "180": "惊喜", "181": "戳一戳", "182": "笑哭",
  "183": "我最美", "185": "羊驼", "187": "幽灵", "193": "大笑", "194": "不开心", "198": "呃", "200": "求求", "201": "点赞", "202": "无聊", "203": "托脸", "204": "吃", "206": "害怕",
  "210": "飙泪", "211": "我不看", "212": "托腮", "214": "啵啵", "215": "糊脸", "216": "拍头", "217": "扯一扯", "218": "舔一舔", "219": "蹭一蹭", "221": "顶呱呱", "222": "抱抱", "223": "暴击",
  "224": "开枪", "225": "撩一撩", "226": "拍桌", "227": "拍手", "229": "干杯", "230": "嘲讽", "231": "哼", "232": "佛系", "233": "掐一掐", "235": "颤抖", "237": "偷看", "238": "扇脸",
  "239": "原谅", "240": "喷脸", "241": "生日快乐", "243": "甩头", "244": "扔狗", "262": "脑阔疼", "263": "沧桑", "264": "捂脸", "265": "辣眼睛", "266": "哦哟", "267": "头秃", "268": "问号脸",
  "269": "暗中观察", "270": "emm", "271": "吃瓜", "272": "呵呵哒", "273": "我酸了", "277": "汪汪", "278": "汗", "281": "无眼笑", "282": "敬礼", "283": "狂笑", "284": "面无表情", "285": "摸鱼",
  "286": "魔鬼笑", "287": "哦", "288": "请", "289": "睁眼", "290": "敲开心", "292": "让我康康", "293": "摸锦鲤", "294": "期待", "295": "拿到红包", "297": "拜谢", "298": "元宝", "299": "牛啊",
  "300": "胖三斤", "301": "好闪", "302": "左拜年", "303": "右拜年", "305": "右亲亲", "306": "牛气冲天", "307": "喵喵", "311": "打call", "312": "变形", "314": "仔细分析", "317": "菜汪", "318": "崇拜",
  "319": "比心", "320": "庆祝", "322": "拒绝", "323": "嫌弃", "324": "吃糖", "325": "惊吓", "326": "生气", "332": "举牌牌", "333": "烟花", "334": "虎虎生威", "336": "豹富", "337": "花朵脸",
  "338": "我想开了", "339": "舔屏", "341": "打招呼", "342": "酸Q", "343": "我方了", "344": "大怨种", "345": "红包多多", "346": "你真棒棒", "347": "大展宏兔", "348": "福萝卜", "349": "坚强", "350": "贴贴",
  "351": "敲敲", "352": "咦", "353": "拜托", "354": "尊嘟假嘟", "355": "耶", "356": "666", "357": "裂开", "358": "骰子", "359": "包剪锤", "360": "亲亲", "361": "狗狗笑哭", "362": "好兄弟",
  "363": "狗狗可怜", "364": "超级赞", "365": "狗狗生气", "366": "芒狗", "367": "狗狗疑问", "368": "奥特笑哭", "369": "彩虹", "370": "祝贺", "371": "冒泡", "372": "气呼呼", "373": "忙", "374": "波波流泪",
  "375": "超级鼓掌", "376": "跺脚", "377": "嗨", "378": "企鹅笑哭", "379": "企鹅流泪", "380": "真棒", "381": "路过", "382": "emo", "383": "企鹅爱心", "384": "晚安", "385": "太气了", "386": "呜呜呜",
  "387": "太好笑", "388": "太头疼", "389": "太赞了", "390": "太头秃", "391": "太沧桑", "392": "龙年快乐", "393": "新年中龙", "394": "新年大龙", "395": "略略略", "396": "狼狗", "397": "抛媚眼", "398": "超级ok",
  "399": "tui", "400": "快乐", "401": "超级转圈", "402": "别说话", "403": "出去玩", "404": "闪亮登场", "405": "好运来", "406": "姐是女王", "407": "我听听", "408": "臭美", "409": "送你花花", "410": "么么哒",
  "411": "一起嗨", "412": "开心", "413": "摇起来", "415": "划龙舟", "416": "中龙舟", "417": "大龙舟",
};
/** 老经典兼容条目（官方表未收录，跨端实测一致）：历史截图 / 贴表情一直在用，保留。 */
const LEGACY_COMPAT_SYSFACE: Record<string, string> = {
  "54": "闪电", "57": "足球", "61": "饭", "69": "礼物", "113": "啤酒", "115": "乒乓", "117": "瓢虫", "126": "磕头", "127": "回头",
  "128": "跳绳", "130": "激动", "131": "街舞", "132": "献吻", "133": "左太极", "134": "右太极",
};

test("faces：全量 282 条腾讯 NTQQ 官方 sysface + 15 条老经典兼容条目逐条对齐（共 297），旧错位 / 臆造条目清零，并与渲染端 QQ_FACE_LABELS 键集与名称逐条一致", () => {
  // 审查台账 F-39c3305d94a1 点名的错位 ID（腾讯官方机器人 Emoji 表 + 跨端实测表）
  const expected: Record<string, string> = {
    "60": "咖啡",
    "61": "饭",
    "63": "玫瑰",
    "64": "凋谢",
    "66": "爱心",
    "67": "心碎",
    "69": "礼物",
    "107": "快哭了",
    "108": "阴险",
    "109": "左亲亲",
    "110": "吓",
    "111": "可怜",
    "112": "菜刀",
    "116": "示爱",
    "118": "抱拳",
    "121": "差劲",
    "122": "爱你",
    "123": "NO",
    "124": "OK",
    "125": "转圈",
    "98": "抠鼻",
    "59": "便便",
    "113": "啤酒",
    "114": "篮球",
    "115": "乒乓",
    "117": "瓢虫",
    "119": "勾引",
    "120": "拳头",
    "126": "磕头",
    "127": "回头",
    "128": "跳绳",
    "129": "挥手",
    "133": "左太极",
    "134": "右太极",
  };
  for (const [id, name] of Object.entries(expected)) assert.equal(QQ_FACE_NAMES[id], name, `face ${id} 应为 ${name}`);
  assert.equal(formatQqFace("60"), "[咖啡]");
  assert.equal(formatQqFace("63"), "[玫瑰]");
  assert.equal(formatQqFace("109"), "[左亲亲]");
  assert.equal(formatQqFace("111"), "[可怜]");
  assert.equal(formatQqFace("123"), "[NO]");
  assert.equal(formatQqFace("124"), "[OK]");
  assert.equal(formatEmojiLike("109", "1"), "[左亲亲]", "贴表情回应同样受益于校对");
  // 全量官方 sysface：逐条同名；键集恰好 = 官方 282 ∪ 兼容 15，按 id 升序（resolveQqEmojiInput 的「较低 id 优先」确定性依赖此序）
  assert.equal(Object.keys(NTQQ_OFFICIAL_SYSFACE).length, 282);
  for (const [id, name] of Object.entries(NTQQ_OFFICIAL_SYSFACE)) assert.equal(QQ_FACE_NAMES[id], name, `face ${id} 应为官方名 ${name}`);
  for (const [id, name] of Object.entries(LEGACY_COMPAT_SYSFACE)) assert.equal(QQ_FACE_NAMES[id], name, `兼容条目 face ${id} 应为 ${name}`);
  assert.deepEqual(
    Object.keys(QQ_FACE_NAMES),
    [...Object.keys(NTQQ_OFFICIAL_SYSFACE), ...Object.keys(LEGACY_COMPAT_SYSFACE)].map(Number).sort((x, y) => x - y).map(String),
    "键集必须恰好是官方 282 + 兼容 15，不多不少",
  );
  assert.equal(Object.keys(QQ_FACE_NAMES).length, 297);
  // 本轮全量并入的扩展段抽样：382 emo / 384 晚安 / 410 么么哒 / 417 大龙舟；经典段里官方表自带的 169 手枪；兼容条目 54 闪电
  assert.equal(formatQqFace("382"), "[emo]");
  assert.equal(formatQqFace("384"), "[晚安]");
  assert.equal(formatQqFace("410"), "[么么哒]");
  assert.equal(formatQqFace("417"), "[大龙舟]");
  assert.equal(formatQqFace("169"), "[手枪]", "169 手枪 在官方 face_config.json 里（不再是臆造名）");
  assert.equal(formatQqFace("54"), "[闪电]");
  // 旧表臆造 / 未核实条目不得保留：58 / 65 不再冒充便便 / 嘴唇，275 邪恶 / 276 笑不出 / 315 加我 不在官方表
  for (const bad of ["58", "65", "275", "276", "315"]) {
    assert.equal(QQ_FACE_NAMES[bad], undefined, `face ${bad} 未核实，宁可回退 [表情#id]`);
  }
  for (const id of Object.keys(QQ_FACE_NAMES)) assert.ok(!["没有", "票票", "爱", "嘴唇", "枯萎"].includes(QQ_FACE_NAMES[id]!), `${id}=${QQ_FACE_NAMES[id]}`);
  // 旧表整段错位（181 笑哭 / 277 狗头 / 282 6 / 285 舔屏 / 307 摸鱼 / 311 牛啊 …）一律以官方真源为准
  for (const [id, stale] of [["181", "笑哭"], ["182", "哦"], ["277", "狗头"], ["281", "无眼看"], ["282", "6"], ["285", "舔屏"], ["287", "叹气"], ["289", "崩溃"], ["290", "幽魂"], ["299", "让我看看"], ["305", "敬礼"], ["307", "摸鱼"], ["311", "牛啊"], ["312", "拜托"]] as const) {
    assert.notEqual(QQ_FACE_NAMES[id], stale, `face ${id} 的旧错位名「${stale}」不得保留`);
  }
  // 两表一致（双向）：渲染端表与宿主表键集相同且逐条同名；宿主表内无重名（resolveQqEmojiInput 的名称匹配才有唯一解）
  assert.deepEqual(Object.keys(QQ_FACE_LABELS), Object.keys(QQ_FACE_NAMES), "渲染端 QQ_FACE_LABELS 与宿主 QQ_FACE_NAMES 的键集必须一致");
  for (const [id, name] of Object.entries(QQ_FACE_LABELS)) {
    assert.equal(QQ_FACE_NAMES[id], name, `两表不一致：id=${id} 宿主=${QQ_FACE_NAMES[id]} 渲染端=${name}`);
  }
  const names = Object.values(QQ_FACE_NAMES);
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, names.length, "宿主表内不得有重名");
});

test("resolveQqEmojiInput：中文名 / 口语别名 / 官方编号 / Unicode 码点统一解析为标准 id + 真实 label（滑稽 ≠ 比心 ≠ 笑哭 ≠ 狗头）；其它输入返回 undefined", () => {
  const cases: [string, string, string][] = [
    // 别名（大小写不敏感；自动去空白 / 前导 / / 外围 []）
    ["滑稽", "178", "[斜眼笑]"], ["斜眼", "178", "[斜眼笑]"], ["狗头", "179", "[doge]"], ["doge", "179", "[doge]"], ["Doge", "179", "[doge]"], ["/doge", "179", "[doge]"],
    ["问号", "268", "[问号脸]"], ["点赞", "201", "[点赞]"], ["赞", "76", "[赞]"], ["大拇指", "76", "[赞]"], ["👍", "76", "[赞]"],
    ["比心", "319", "[比心]"], ["笔芯", "319", "[比心]"], ["爱心", "66", "[爱心]"], ["心", "66", "[爱心]"], ["❤", "66", "[爱心]"], ["❤️", "66", "[爱心]"],
    ["笑哭", "182", "[笑哭]"], ["😂", "182", "[笑哭]"], ["吃瓜", "271", "[吃瓜]"], ["捂脸", "264", "[捂脸]"], ["暗中观察", "269", "[暗中观察]"], ["暗观察", "269", "[暗中观察]"],
    ["鼓掌", "99", "[鼓掌]"], ["ok", "124", "[OK]"], ["OK", "124", "[OK]"], ["no", "123", "[NO]"], ["NO", "123", "[NO]"],
    ["打call", "311", "[打call]"], ["打 call", "311", "[打call]"], ["[打call]", "311", "[打call]"],
    ["喵", "307", "[喵喵]"], ["喵喵", "307", "[喵喵]"], ["贴贴", "350", "[贴贴]"], ["666", "356", "[666]"], ["裂开", "357", "[裂开]"], ["尊嘟假嘟", "354", "[尊嘟假嘟]"],
    ["敬礼", "282", "[敬礼]"], ["摸鱼", "285", "[摸鱼]"], ["牛啊", "299", "[牛啊]"], ["庆祝", "320", "[庆祝]"], ["崇拜", "318", "[崇拜]"],
    // 精确中文名（表内任意条目，含本轮全量并入的扩展段与兼容条目）
    ["斜眼笑", "178", "[斜眼笑]"], ["微笑", "14", "[微笑]"], [" 微笑 ", "14", "[微笑]"], ["EMM", "270", "[emm]"],
    ["晚安", "384", "[晚安]"], ["emo", "382", "[emo]"], ["么么哒", "410", "[么么哒]"], ["大龙舟", "417", "[大龙舟]"], ["手枪", "169", "[手枪]"], ["闪电", "54", "[闪电]"],
    ["超级ok", "398", "[超级ok]"], ["TUI", "399", "[tui]"],
    // 纯数字编号：QQ 表情 id（去前导零）或 Unicode 码点，label 经 formatEmojiLike
    ["124", "124", "[OK]"], ["076", "76", "[赞]"], ["382", "382", "[emo]"], ["417", "417", "[大龙舟]"], ["128077", "128077", "👍"], ["128514", "128514", "😂"], ["999", "999", "[表情#999]"],
  ];
  for (const [raw, id, label] of cases) assert.deepEqual(resolveQqEmojiInput(raw), { id, label }, `resolveQqEmojiInput(${JSON.stringify(raw)})`);
  // 全量 297 条官方名称零 prompt 成本覆盖：每一条都能按名解析回自己的 id（工具侧只暴露 8 个常用名）
  for (const [id, name] of Object.entries(QQ_FACE_NAMES)) {
    assert.deepEqual(resolveQqEmojiInput(name), { id, label: `[${name}]` }, `官方名「${name}」必须解析为 #${id}`);
  }
  // 四个最易混淆的表情各归其位：滑稽 / 狗头 / 比心 / 笑哭 两两不同
  assert.deepEqual(["滑稽", "狗头", "比心", "笑哭"].map((key) => resolveQqEmojiInput(key)!.id), ["178", "179", "319", "182"]);
  // 别名表的目标 id 必须都是真源表已收录的 id
  for (const [alias, id] of Object.entries(QQ_EMOJI_ALIASES)) {
    assert.ok(QQ_FACE_NAMES[id], `别名 ${alias} → ${id} 必须是 QQ_FACE_NAMES 已收录的 id`);
    assert.equal(resolveQqEmojiInput(alias)!.id, id);
  }
  // 拒绝：空串 / 纯空白 / 不在别名表的 emoji 字符与复合 emoji（QQ 不认，不猜码点）/ 7 位以上数字 / 非数字杂串 / 原型链键 / 非字符串
  for (const bad of ["", "   ", "/", "[]", "😀", "🎉", "👨‍👩‍👧", "1234567", "abc", "0x1f600", "__proto__", "constructor"]) {
    assert.equal(resolveQqEmojiInput(bad), undefined, `resolveQqEmojiInput(${JSON.stringify(bad)}) 必须返回 undefined`);
  }
  assert.equal(resolveQqEmojiInput(319 as never), undefined, "非字符串直接拒绝（工具层负责先字符串化）");
});

test("formatQqMface：summary 去首尾空白 / 控制字符 / 外围 []，有名字给 [动画表情：xxx]（≤ 40 码点），没给或只剩通用标记给 [动画表情]", () => {
  assert.equal(formatQqMface("[滑稽]"), "[动画表情：滑稽]");
  assert.equal(formatQqMface(" 滑稽 "), "[动画表情：滑稽]");
  assert.equal(formatQqMface("[[滑稽]]"), "[动画表情：滑稽]", "多层括号一并剥掉");
  assert.equal(formatQqMface("滑稽\u0000\u200b"), "[动画表情：滑稽]", "控制字符与零宽字符剔除");
  assert.equal(formatQqMface(""), "[动画表情]");
  assert.equal(formatQqMface("   "), "[动画表情]");
  assert.equal(formatQqMface("[]"), "[动画表情]");
  assert.equal(formatQqMface(undefined), "[动画表情]");
  assert.equal(formatQqMface(null), "[动画表情]");
  assert.equal(formatQqMface("[动画表情]"), "[动画表情]", "NapCat 最常见的通用标记没有信息量，不重复成 [动画表情：动画表情]");
  assert.equal(formatQqMface("[商城表情]"), "[动画表情]");
  assert.equal(formatQqMface("Sticker"), "[动画表情]");
  const long = formatQqMface(`[${"长".repeat(60)}]`);
  assert.equal(Array.from(long).length, "[动画表情：]".length + 40, "名字截 40 码点");
  assert.ok(long.endsWith("]"), "截断后仍闭合");
});

test("group-name：截图顶栏群名缓存按 baseChatKey 归一；`群${groupId}` 兜底假群名与空名不缓存；remember / invalidate 生效", () => {
  assert.equal(isPlaceholderGroupName("", "100"), true);
  assert.equal(isPlaceholderGroupName("群100", "100"), true, "onebot.groupInfo 在 get_group_info 缺 group_name 时给的兜底假群名");
  assert.equal(isPlaceholderGroupName("群100", "200"), false, "另一群真叫「群100」不算假名");
  assert.equal(isPlaceholderGroupName("群100", undefined), false);
  assert.equal(isPlaceholderGroupName("鱼塘", "100"), false);
  const cache = createScreenshotGroupNameCache();
  assert.equal(cache.get("qq:group:100"), undefined);
  assert.equal(cache.get("qq:private:10001"), undefined, "非群聊会话不缓存");
  assert.equal(cache.get("garbage"), undefined, "非法 chatKey fail-closed");
  // remember：清洗（空白收敛 / 零宽剔除）并按码点截断 ≤ 64
  const long = "鱼".repeat(70) + "\u200b";
  assert.equal(cache.remember("qq:group:100", long), "鱼".repeat(64));
  assert.equal(cache.get("qq:group:100#傲娇"), "鱼".repeat(64), "带人格后缀的会话键按 baseChatKey 命中同一缓存");
  assert.equal(cache.remember("qq:group:200", "  鱼   塘  "), "鱼 塘");
  assert.equal(cache.get("qq:group:200#默认"), "鱼 塘");
  // 假群名 / 空名：不缓存且返回 undefined
  assert.equal(cache.remember("qq:group:300", "群300"), undefined);
  assert.equal(cache.get("qq:group:300"), undefined);
  assert.equal(cache.remember("qq:group:300", ""), undefined);
  assert.equal(cache.remember("qq:group:300", "   "), undefined);
  assert.equal(cache.remember("qq:private:10001", "私聊"), undefined, "私聊不缓存");
  // invalidate：群名变更事件带空名时清掉旧缓存，下次重新懒取
  assert.equal(cache.remember("qq:group:100", "新名字"), "新名字");
  assert.equal(cache.get("qq:group:100"), "新名字");
  cache.invalidate("qq:group:100#傲娇");
  assert.equal(cache.get("qq:group:100"), undefined);
});

// ─── avatar-cache ───

test("avatar-cache：合法 userId 经 downloadQqAvatarBytes 拉取 q1.qlogo.cn，按魔数保留真实 MIME 原子写盘，24h 内命中缓存零请求，过期重拉", async () => {
  const avatarRoot = join(tmpDir("avatar"), "avatars");
  const urls: string[] = [];
  let downloads = 0;
  const deps = {
    avatarRoot,
    download: async (url: string) => {
      urls.push(url);
      downloads += 1;
      return new Uint8Array(JPEG_MAGIC);
    },
  };
  const dataUrl = await loadAvatarDataUrl("12345", deps);
  assert.deepEqual(urls, [QQ_AVATAR_URL("12345")]);
  assert.equal(urls[0], "https://q1.qlogo.cn/g?b=qq&nk=12345&s=100");
  assert.ok(dataUrl?.startsWith("data:image/jpeg;base64,"), "MIME 取真实魔数（JPEG）");
  assert.equal(existsSync(join(avatarRoot, "12345.jpg")), true, "扩展名取真实魔数而非 URL");
  assert.deepEqual(readdirSync(avatarRoot).filter((f) => f.includes(".tmp")), [], "原子写盘后无 .tmp 残留");

  // TTL 以文件 mtime 计：刚写入的在 24h 内命中缓存，零下载
  const again = await loadAvatarDataUrl("12345", deps);
  assert.equal(again, dataUrl, "24h 内复用缓存");
  assert.equal(downloads, 1, "命中缓存零下载");

  // 把缓存文件 mtime 拨回 25 小时前 → 过期重新下载
  const cachedFile = join(avatarRoot, "12345.jpg");
  const staleAt = (Date.now() - AVATAR_CACHE_TTL_MS - 60 * 60 * 1000) / 1000;
  utimesSync(cachedFile, staleAt, staleAt);
  const refreshed = await loadAvatarDataUrl("12345", deps);
  assert.ok(refreshed?.startsWith("data:image/jpeg;base64,"));
  assert.equal(downloads, 2, "超过 TTL 重新下载");
});

test("avatar-cache：PNG / WebP 魔数各按真实 MIME 落盘为 .png / .webp", async () => {
  const cases: Array<[Buffer, string, string]> = [
    [PNG_1X1, "png", "image/png"],
    [WEBP_MAGIC, "webp", "image/webp"],
  ];
  for (const [bytes, ext, mime] of cases) {
    const avatarRoot = join(tmpDir("avatar"), "avatars");
    const out = await loadAvatarDataUrl("1", { avatarRoot, download: async () => new Uint8Array(bytes) });
    assert.equal(out?.startsWith(`data:${mime};base64,`), true, ext);
    assert.equal(existsSync(join(avatarRoot, `1.${ext}`)), true, ext);
    assert.equal(AVATAR_MIME_BY_EXT[ext], mime);
  }
});

test("avatar-cache：非法 userId 零请求零写盘；下载失败、空响应、非图片或未支持魔数静默返回 undefined 且无残留", async () => {
  const avatarRoot = join(tmpDir("avatar"), "avatars");
  let requests = 0;
  const download = async () => {
    requests += 1;
    return new Uint8Array(PNG_1X1);
  };
  for (const bad of ["", "abc", "12 34", "../etc", "123&x=1", "１２３", "123?y=2"]) {
    assert.equal(await loadAvatarDataUrl(bad, { avatarRoot, download }), undefined, bad);
  }
  assert.equal(requests, 0, "非法 userId 不得发请求");
  assert.equal(existsSync(avatarRoot), false, "非法 userId 不得创建目录");

  assert.equal(await loadAvatarDataUrl("9", { avatarRoot, download: async () => { throw new Error("video_download_failed"); } }), undefined);
  assert.equal(await loadAvatarDataUrl("9", { avatarRoot, download: async () => new Uint8Array(0) }), undefined, "空响应");
  assert.equal(await loadAvatarDataUrl("9", { avatarRoot, download: async () => new Uint8Array(Buffer.from("<html>not an image</html>")) }), undefined);
  assert.equal(await loadAvatarDataUrl("9", { avatarRoot, download: async () => new Uint8Array(Buffer.from("BM....")) }), undefined, "bmp 不在支持列表（无转码）");
  assert.deepEqual(existsSync(avatarRoot) ? readdirSync(avatarRoot) : [], [], "失败不留任何文件（含 .tmp）");
});

// ─── fetch-messages：跨群 fail-closed + CQ 字符串 ───

test("fetch-messages：锚点属于其它群或缺 group_id 一律拒绝（fail-closed），锚点不存在拒绝；均不拉历史、不拉成员", async () => {
  const req: Omit<ScreenshotRequest, "groupId" | "count"> & { count: number } = { anchorMessageId: "7", count: 1, theme: "light" };
  const other = fakeOneBot({ getMessage: (id) => rawMsg(id, { groupId: "200" }) });
  await assert.rejects(
    buildScreenshotPayload({ ...req, groupId: "100" }, other.deps),
    (err: unknown) => err instanceof ScreenshotFetchError && err.message === "screenshot_anchor_group_mismatch",
  );
  const missing = fakeOneBot({
    getMessage: (id) => {
      const m = rawMsg(id);
      delete m.group_id;
      return m;
    },
  });
  await assert.rejects(
    buildScreenshotPayload({ ...req, groupId: "100" }, missing.deps),
    (err: unknown) => err instanceof ScreenshotFetchError && err.message === "screenshot_anchor_group_mismatch",
  );
  const gone = fakeOneBot({ getMessage: () => null });
  await assert.rejects(
    buildScreenshotPayload({ ...req, groupId: "100" }, gone.deps),
    (err: unknown) => err instanceof ScreenshotFetchError && err.message === "screenshot_anchor_not_found",
  );
  for (const f of [other, missing, gone]) {
    assert.equal(f.historyCalls.length, 0);
    assert.equal(f.memberCalls, 0);
  }

  const invalid = fakeOneBot({});
  await assert.rejects(
    buildScreenshotPayload({ count: 3, theme: "light", groupId: "1;drop" }, invalid.deps),
    (err: unknown) => err instanceof ScreenshotFetchError && err.message === "screenshot_group_invalid",
  );
  assert.deepEqual(invalid.calls, [], "非法 groupId 零 OneBot 调用");
});

test("fetch-messages：message 为 CQ 字符串时经 parseCqSegments 解析出 face / at 与正文，主题原样透传", async () => {
  const f = fakeOneBot({ getMessage: (id) => rawMsg(id, { message: "[CQ:face,id=277] 哈哈[CQ:at,qq=all] " }) });
  const payload = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 1, theme: "dark" }, f.deps);
  assert.equal(payload.theme, "dark");
  assert.equal(payload.messages.length, 1);
  assert.deepEqual(payload.messages[0]!.segments, [
    { type: "face", id: "277", label: "[汪汪]" },
    { type: "text", text: " 哈哈" },
    { type: "at", qq: "all", name: "全体成员" },
    { type: "text", text: " " },
  ], "face 与正文之间的空格、末尾的空格都保留（段内不再无条件 trim）");
});

test("fetch-messages：text 段不再无条件 trim——保留 @ 两侧空格、换行与缩进；只丢弃空串；纯空白文本消息仍判空", async () => {
  const text = (t: string): OneBotSegment => ({ type: "text", data: { text: t } });
  const at = (qq: string, name: string): OneBotSegment => ({ type: "at", data: { qq, name } });
  const face = (id: string): OneBotSegment => ({ type: "face", data: { id } });
  const list = [
    rawMsg("1", { message: [at("2000", "张三"), text(" 看这个 "), at("2001", "李四"), text("\n```py\n    print(1)\n```"), text("")] }),
    rawMsg("2", { message: [text("  \n "), at("all", ""), text("  请注意  "), text("   ")] }),
    rawMsg("3", { message: [text("   \n ")] }),
    rawMsg("4", { message: [face("14"), text(" "), face("277")] }),
    rawMsg("5", { message: [text("   ")] }),
    rawMsg("6", { message: [text("    缩进开头\n结尾    ")] }),
  ];
  const payload = await buildScreenshotPayload({ groupId: "100", count: 6, theme: "light" }, fakeOneBot({ history: () => list }).deps);
  assert.deepEqual(payload.messages[0]!.segments, [
    { type: "at", qq: "2000", name: "张三" },
    { type: "text", text: " 看这个 " },
    { type: "at", qq: "2001", name: "李四" },
    { type: "text", text: "\n```py\n    print(1)\n```" },
  ], "@ 两侧空格、换行与代码块缩进原样保留；空串段直接丢弃");
  assert.deepEqual(payload.messages[1]!.segments, [
    { type: "text", text: "  \n " },
    { type: "at", qq: "all", name: "全体成员" },
    { type: "text", text: "  请注意     " },
  ], "@ 两侧的空白段原样保留；相邻原始文本段合并（尾部两段合成一段）");
  assert.deepEqual(payload.messages[2]!.segments, [{ type: "text", text: "[空消息]" }], "纯空白文本消息整条判空");
  assert.deepEqual(payload.messages[3]!.segments, [
    { type: "face", id: "14", label: "[微笑]" },
    { type: "text", text: " " },
    { type: "face", id: "277", label: "[汪汪]" },
  ], "两个非文本段之间的纯空白段保留");
  assert.deepEqual(payload.messages[4]!.segments, [{ type: "text", text: "[空消息]" }]);
  assert.deepEqual(payload.messages[5]!.segments, [{ type: "text", text: "    缩进开头\n结尾    " }], "开头缩进、段内换行与末尾空白全部保留");
});

test("fetch-messages：clip 按码点安全切分且 UTF-16 长度不超上限（不切断代理对，渲染端 requireString 按 .length 校验）", async () => {
  const f = fakeOneBot({ history: () => [rawMsg("1", { message: [{ type: "text", data: { text: "😀".repeat(5000) } }] })] });
  const payload = await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, f.deps);
  const out = (payload.messages[0]!.segments[0] as { text: string }).text;
  assert.equal(out.length, 4000, "UTF-16 长度恰好到上限，不会因只按码点数放行而超限");
  assert.equal(Array.from(out).length, 2000);
  assert.ok(out.endsWith("😀"), "不得以半个代理对结尾");
  assert.doesNotThrow(() => validateRenderPayload(payload), "渲染端强校验必须通过（超限会 400）");
  // 上限以内（含代理对）原样透传
  const ok = fakeOneBot({ history: () => [rawMsg("2", { message: [{ type: "text", data: { text: "🍅番茄" } }] })] });
  assert.deepEqual((await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, ok.deps)).messages[0]!.segments, [{ type: "text", text: "🍅番茄" }]);
});

test("fetch-messages：多条模式零额外 RPC，从本次消息池本地水合引用预览与 senderName；池外引用仍回占位", async () => {
  const msgs = [
    rawMsg("1", { user_id: "3000", sender: { user_id: "3000", nickname: "老王", card: "王哥" }, message: [{ type: "text", data: { text: "原文内容" } }] }),
    rawMsg("2", { message: [{ type: "reply", data: { id: "1" } }, { type: "text", data: { text: "回复" } }] }),
    rawMsg("3", { message: [{ type: "reply", data: { id: "999" } }, { type: "text", data: { text: "回复池外" } }] }),
    rawMsg("4", { message: [{ type: "reply", data: { id: "1" } }] }),
  ];
  const f = fakeOneBot({ history: () => msgs, members: [member("3000", { card: "王哥" })] });
  const payload = await buildScreenshotPayload({ groupId: "100", count: 4, theme: "light" }, f.deps);
  assert.deepEqual(payload.messages[1]!.segments[0], { type: "reply", text: "原文内容", senderName: "王哥", time: (1_700_000_000 + 1) * 1000 }, "引用预览、被引用者名片与时间由池内消息本地水合");
  assert.deepEqual(payload.messages[2]!.segments[0], { type: "reply", text: "[引用消息]" }, "池外引用保持占位，不额外发 get_msg");
  assert.deepEqual(payload.messages[3]!.segments, [{ type: "reply", text: "原文内容", senderName: "王哥", time: (1_700_000_000 + 1) * 1000 }], "只引用不带正文的消息同样水合");
  assert.deepEqual(f.getMessageCalls, [], "零额外 RPC");
  assert.doesNotThrow(() => validateRenderPayload(payload));
  // 明确属于其它群的池内消息（理论上已被过滤）绝不被当作引用源
  const cross = [
    rawMsg("1", { groupId: "200", message: [{ type: "text", data: { text: "别群的秘密" } }] }),
    rawMsg("2", { message: [{ type: "reply", data: { id: "1" } }, { type: "text", data: { text: "回复" } }] }),
  ];
  const p2 = await buildScreenshotPayload({ groupId: "100", count: 2, theme: "light" }, fakeOneBot({ history: () => cross }).deps);
  assert.deepEqual(p2.messages[0]!.segments[0], { type: "reply", text: "[引用消息]" }, "跨群消息不在池内，引用回占位");
});

test("fetch-messages：emojiLikes 过滤空表情与 count ≤ 0 的条目后再截断（空 emojiId 会让渲染端整包 400）", async () => {
  const likes = [
    { emoji_id: "", count: 3 },
    { emoji_id: "128516", count: 0 },
    { emoji_id: "128077", count: -1 },
    ...Array.from({ length: 15 }, (_, i) => ({ emoji_id: String(0x1f600 + i), count: i + 1 })),
  ];
  const payload = await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, fakeOneBot({ history: () => [rawMsg("1", { emoji_likes_list: likes })] }).deps);
  const likes2 = payload.messages[0]!.emojiLikes!;
  assert.equal(likes2.length, 12, "先过滤再按 EMOJI_LIKES_MAX 截断");
  assert.ok(likes2.every((l) => l.emojiId !== "" && l.count > 0), "无效条目不得混入");
  assert.equal(likes2[0]!.emojiId, "😀");
  assert.equal(likes2[0]!.count, 1);
  assert.doesNotThrow(() => validateRenderPayload(payload), "渲染端强校验必须通过（空 emojiId 会 400）");
  const allBad = await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, fakeOneBot({ history: () => [rawMsg("2", { emoji_likes_list: [{ emoji_id: "", count: 1 }, { emoji_id: "x", count: 0 }] })] }).deps);
  assert.equal(allBad.messages[0]!.emojiLikes, undefined, "全部无效时不带 emojiLikes 字段");
});

test("fetch-messages：req.groupName 为空时回退取 selected 消息自带的非空 group_name（外部文本清洗 ≤ 64 码点）", async () => {
  const list = [
    rawMsg("1", {}),
    rawMsg("2", { group_name: "  鱼塘\u200b\u200b测试群   " }),
    rawMsg("3", { group_name: "   " }),
  ];
  const payload = await buildScreenshotPayload({ groupId: "100", count: 3, theme: "light" }, fakeOneBot({ history: () => list }).deps);
  assert.equal(payload.groupName, "鱼塘测试群", "空白收敛、零宽剔除；全空白的 group_name 跳过");
  assert.equal("groupName" in (await buildScreenshotPayload({ groupId: "100", count: 3, theme: "light" }, fakeOneBot({ history: () => [rawMsg("1"), rawMsg("3", { group_name: "" })] }).deps)), false, "没有任何非空 group_name 时省略字段");
  const long = await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, fakeOneBot({ history: () => [rawMsg("1", { group_name: "群".repeat(80) })] }).deps);
  assert.equal(Array.from(long.groupName!).length, 64);
  // 显式传入的 groupName 优先
  const explicit = await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light", groupName: "顶栏" }, fakeOneBot({ history: () => [rawMsg("1", { group_name: "消息里的" })] }).deps);
  assert.equal(explicit.groupName, "顶栏");
});

// ─── fetch-messages：单条模式 ───

test("fetch-messages：单条模式保留 emoji_likes_list，并最多水合 1 层同群引用预览；跨群 / 缺 group_id 的被引用消息不水合不泄露", async () => {
  const anchor = rawMsg("7", {
    message: [{ type: "reply", data: { id: "3" } }, { type: "text", data: { text: "回复内容" } }],
    emoji_likes_list: [{ emoji_id: "128516", count: 2 }, { emoji_id: "66", count: 5 }],
  });
  const quoted = rawMsg("3", {
    user_id: "3000",
    sender: { user_id: "3000", nickname: "老王" },
    message: [{ type: "text", data: { text: "原文" } }],
  });
  const f = fakeOneBot({ getMessage: (id) => (id === "7" ? anchor : id === "3" ? quoted : null) });
  const payload = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 1, theme: "light" }, f.deps);
  assert.equal(payload.messages.length, 1);
  assert.deepEqual(payload.messages[0]!.segments, [
    { type: "reply", text: "原文", senderName: "老王", time: (1_700_000_000 + 3) * 1000 },
    { type: "text", text: "回复内容" },
  ]);
  assert.deepEqual(payload.messages[0]!.emojiLikes, [{ emojiId: "😄", count: 2 }, { emojiId: "[爱心]", count: 5 }]);
  assert.deepEqual(f.getMessageCalls, ["7", "3"], "只水合 1 层");
  assert.equal(f.historyCalls.length, 0, "单条模式不拉历史");

  const secret = { type: "text", data: { text: "别群的秘密" } } as OneBotSegment;
  const crossGroup = rawMsg("3", { groupId: "200", message: [secret] });
  const noGroup = (() => {
    const m = rawMsg("3", { message: [secret] });
    delete m.group_id;
    return m;
  })();
  for (const bad of [crossGroup, noGroup]) {
    const g = fakeOneBot({ getMessage: (id) => (id === "7" ? anchor : bad) });
    const p = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 1, theme: "light" }, g.deps);
    assert.deepEqual(p.messages[0]!.segments, [{ type: "reply", text: "[引用消息]" }, { type: "text", text: "回复内容" }]);
  }
});

test("fetch-messages：多条模式不水合引用；成员档案补齐名片 / 角色 / 头衔 / 等级，头像经 loadAvatar 注入，时间秒 → 毫秒", async () => {
  const f = fakeOneBot({
    history: (_g, o) => range(1, o.count).map((n) => rawMsg(String(n), {
      message: [{ type: "reply", data: { id: "99" } }, { type: "text", data: { text: "接上文" } }],
      sender: { nickname: "张三" },
    })),
    members: [member("2000", { nickname: "真名", card: "名片甲", role: "admin", title: "管理员", level: "12" })],
  });
  const avatarCalls: string[] = [];
  const payload = await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light", groupName: "鱼塘" }, {
    ...f.deps,
    loadAvatar: async (userId) => { avatarCalls.push(userId); return PNG_DATA_URL; },
  });
  assert.deepEqual(avatarCalls, ["2000"]);
  const m = payload.messages[0]!;
  assert.equal(m.avatarDataUrl, PNG_DATA_URL);
  assert.equal(m.senderName, "张三", "sender 自带昵称优先");
  assert.equal(m.senderCard, "名片甲");
  assert.equal(m.senderRole, "admin");
  assert.equal(m.senderTitle, "管理员");
  assert.equal(m.senderLevel, 12);
  assert.equal(m.time, (1_700_000_000 + 6) * 1000, "秒 → 毫秒（无锚点取末尾 1 条 = id 6）");
  assert.deepEqual(m.segments, [{ type: "reply", text: "[引用消息]" }, { type: "text", text: "接上文" }], "多条模式不水合");
  assert.equal(payload.groupName, "鱼塘");
  assert.match(payload.dateLabel ?? "", /^\d{4}-\d{2}-\d{2}( ~ \d{4}-\d{2}-\d{2})?$/);
  assert.equal(f.getMessageCalls.length, 0);
});

// ─── fetch-messages：切片 ───

test("fetch-messages：无锚点拉 min(50, count+5) 条，剔除命令自身 excludeMessageId 后取末尾 count 条", async () => {
  const f = fakeOneBot();
  const payload = await buildScreenshotPayload({ groupId: "100", excludeMessageId: "8", count: 3, theme: "light" }, f.deps);
  assert.deepEqual(f.historyCalls, [{ groupId: "100", count: 8 }]);
  assert.deepEqual(payload.messages.map((m) => m.messageId), ["5", "6", "7"]);
});

test("fetch-messages：count 夹紧到 1..15 且历史请求不超 50", async () => {
  const f = fakeOneBot();
  const payload = await buildScreenshotPayload({ groupId: "100", count: 99, theme: "light" }, f.deps);
  assert.equal(f.historyCalls[0]!.count, 20, "count 已夹到 15 → min(50, 15+5) = 20");
  assert.equal(payload.messages.length, 15, "渲染端 messages 上限 15");
});

test("fetch-messages：锚点在最近 50 条内时从锚点向后连续取 count 条", async () => {
  const f = fakeOneBot({ getMessage: (id) => rawMsg(id), history: () => range(1, 10).map((n) => rawMsg(String(n))) });
  const payload = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "4", count: 3, theme: "light" }, f.deps);
  assert.deepEqual(f.getMessageCalls, ["4"], "锚点先经 get_msg 校验同群");
  assert.deepEqual(f.historyCalls, [{ groupId: "100", count: 50 }]);
  assert.deepEqual(payload.messages.map((m) => m.messageId), ["4", "5", "6"]);
});

test("fetch-messages：锚点位于最近 50 条末尾时向后不足 count 条则向前补齐（锚点必在内）", async () => {
  const f = fakeOneBot({ getMessage: (id) => rawMsg(id), history: () => range(1, 10).map((n) => rawMsg(String(n))) });
  const payload = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "9", count: 3, theme: "light" }, f.deps);
  assert.deepEqual(payload.messages.map((m) => m.messageId), ["8", "9", "10"]);
  const edge = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "10", count: 3, theme: "light" }, fakeOneBot({ getMessage: (id) => rawMsg(id), history: () => range(1, 10).map((n) => rawMsg(String(n))) }).deps);
  assert.deepEqual(edge.messages.map((m) => m.messageId), ["8", "9", "10"]);
});

test("fetch-messages：锚点早于最近 50 条时回退按 messageSeq + reverseOrder 从锚点起向后拉取 count 条并保留锚点（按 message_id 去重，锚点以已校验的那份为准）", async () => {
  const anchor = rawMsg("7", { message_seq: 707, message: [{ type: "text", data: { text: "锚点原文" } }] });
  const f = fakeOneBot({
    getMessage: () => anchor,
    history: (_g, o) => (o.messageSeq === undefined
      ? range(51, 10).map((n) => rawMsg(String(n)))
      // reverseOrder=true：协议端从锚点起向后（更新方向）返回 count 条
      : [7, 8, 9].map((n) => rawMsg(String(n), { message_seq: 700 + n, message: [{ type: "text", data: { text: `历史${n}` } }] }))),
  });
  const payload = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 3, theme: "light" }, f.deps);
  assert.deepEqual(f.historyCalls, [{ groupId: "100", count: 50 }, { groupId: "100", count: 3, messageSeq: 707, reverseOrder: true }], "回退拉取必须带 reverseOrder: true（默认拉的是锚点之前的消息）");
  assert.deepEqual(payload.messages.map((m) => m.messageId), ["7", "8", "9"], "从锚点起向后连续取 count 条");
  assert.equal(payload.messages[0]!.segments[0]!.type, "text");
  assert.equal((payload.messages[0]!.segments[0] as { text: string }).text, "锚点原文", "去重保留已校验同群的锚点那份");

  // 协议端不认 reverseOrder 仍回了锚点之前的消息：保底包含锚点并安全切片，不抛错不丢锚点
  const legacy = fakeOneBot({
    getMessage: () => anchor,
    history: (_g, o) => (o.messageSeq === undefined
      ? range(51, 10).map((n) => rawMsg(String(n)))
      : [5, 6, 7].map((n) => rawMsg(String(n), { message_seq: 700 + n }))),
  });
  const p1 = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 3, theme: "light" }, legacy.deps);
  assert.deepEqual(p1.messages.map((m) => m.messageId), ["5", "6", "7"], "锚点必在成图内");
  // 返回不足 count 条（锚点已是最后一条）：只有锚点
  const tail = fakeOneBot({
    getMessage: () => anchor,
    history: (_g, o) => (o.messageSeq === undefined ? range(51, 10).map((n) => rawMsg(String(n))) : []),
  });
  assert.deepEqual((await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 3, theme: "light" }, tail.deps)).messages.map((m) => m.messageId), ["7"]);

  // 锚点缺 message_seq：无法按 seq 回退，退化为仅锚点一条
  const noSeqAnchor = rawMsg("7");
  delete noSeqAnchor.message_seq;
  const noSeq = fakeOneBot({ getMessage: () => noSeqAnchor, history: () => range(51, 10).map((n) => rawMsg(String(n))) });
  const p2 = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 3, theme: "light" }, noSeq.deps);
  assert.deepEqual(p2.messages.map((m) => m.messageId), ["7"]);
});

test("fetch-messages：有锚点的 recent / history 分支同样剔除 /截图 命令自身（excludeMessageId），锚点自身豁免", async () => {
  // recent 分支：锚点 4，命令自身 5 夹在窗口里 → 跳过 5 从后面补齐
  const f = fakeOneBot({ getMessage: (id) => rawMsg(id), history: () => range(1, 10).map((n) => rawMsg(String(n))) });
  const payload = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "4", excludeMessageId: "5", count: 3, theme: "light" }, f.deps);
  assert.deepEqual(payload.messages.map((m) => m.messageId), ["4", "6", "7"], "命令自身不得截入成图");
  // history 回退分支：命令自身 8 在按 seq 拉回的窗口里 → 同样剔除
  const anchor = rawMsg("7", { message_seq: 707 });
  const h = fakeOneBot({
    getMessage: () => anchor,
    history: (_g, o) => (o.messageSeq === undefined
      ? range(51, 10).map((n) => rawMsg(String(n)))
      : [7, 8, 9].map((n) => rawMsg(String(n), { message_seq: 700 + n }))),
  });
  const p2 = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", excludeMessageId: "8", count: 3, theme: "light" }, h.deps);
  assert.deepEqual(p2.messages.map((m) => m.messageId), ["7", "9"]);
  // 锚点就是被剔除的那条（引用 /截图 命令本身回复）：锚点豁免，仍以锚点为准
  const self = fakeOneBot({ getMessage: (id) => rawMsg(id), history: () => range(1, 10).map((n) => rawMsg(String(n))) });
  const p3 = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "4", excludeMessageId: "4", count: 2, theme: "light" }, self.deps);
  assert.deepEqual(p3.messages.map((m) => m.messageId), ["4", "5"]);
});

test("fetch-messages：切片为空（剔除后无剩余）拒绝 screenshot_no_messages；历史里明确属于其它群的消息被剔除", async () => {
  const f = fakeOneBot({ history: (g) => [rawMsg("9", { groupId: g })] });
  await assert.rejects(
    buildScreenshotPayload({ groupId: "100", excludeMessageId: "9", count: 3, theme: "light" }, f.deps),
    (err: unknown) => err instanceof ScreenshotFetchError && err.message === "screenshot_no_messages",
  );
  const mixed = fakeOneBot({ history: (g) => [rawMsg("1", { groupId: g }), rawMsg("2", { groupId: "200" }), rawMsg("3", { groupId: g })] });
  const payload = await buildScreenshotPayload({ groupId: "100", count: 5, theme: "light" }, mixed.deps);
  assert.deepEqual(payload.messages.map((m) => m.messageId), ["1", "3"]);
});

// ─── fetch-messages：附图上限与降级 ───

test("fetch-messages：附图单条 ≤2、整图 ≤6，缩图后转 data:image/jpeg；下载并发 ≤3", async () => {
  const msgs = ["1", "2", "3"].map((id) => rawMsg(id, {
    message: [1, 2, 3].map((n) => ({ type: "image", data: { url: `https://gchat.qpic.cn/${id}-${n}` } }) as OneBotSegment),
  }));
  const f = fakeOneBot({ history: () => msgs });
  const downloaded: string[] = [];
  let active = 0;
  let peak = 0;
  const downloadMedia = async (url: string) => {
    active += 1;
    peak = Math.max(peak, active);
    try {
      await sleep(5);
      downloaded.push(url);
      return new Uint8Array(PNG_1X1);
    } finally {
      active -= 1;
    }
  };
  const shrinkCalls: number[] = [];
  const shrinkImage = async (bytes: Uint8Array) => {
    shrinkCalls.push(bytes.byteLength);
    return new Uint8Array(JPEG_MAGIC);
  };
  const payload = await buildScreenshotPayload({ groupId: "100", count: 3, theme: "light" }, { ...f.deps, downloadMedia, shrinkImage });
  assert.equal(downloaded.length, MAX_IMAGES_TOTAL, "整图硬上限 6 张（3 条 × 2）");
  assert.ok(peak <= PREFETCH_CONCURRENCY, `下载并发峰值 ${peak} 应 ≤ ${PREFETCH_CONCURRENCY}`);
  assert.deepEqual(shrinkCalls, Array(MAX_IMAGES_TOTAL).fill(PNG_1X1.length));
  for (const m of payload.messages) {
    const images = m.segments.filter((s) => s.type === "image");
    assert.equal(images.length, MAX_IMAGES_PER_MESSAGE, `消息 ${m.messageId} 仅内嵌 2 张`);
    for (const s of images) assert.match((s as { dataUrl: string }).dataUrl, /^data:image\/jpeg;base64,/);
    assert.ok(m.segments.some((s) => s.type === "text" && (s as { text: string }).text === "[图片]"), "第 3 张降级 [图片]");
  }
  const first = payload.messages[0]!.segments;
  assert.equal(first[0]!.type, "image");
  assert.equal(first[1]!.type, "image");
  assert.deepEqual(first[2], { type: "text", text: "[图片]" }, "超出单条上限的那张就位降级，不占后续消息配额");
});

test("fetch-messages：下载失败 / 缩图失败 / 非 http(s) 或缺 url 的附图优雅降级 [图片]，未占用的配额留给后面的消息", async () => {
  const history = () => [
    rawMsg("1", { message: [{ type: "image", data: { url: "https://gchat.qpic.cn/deny" } }, { type: "image", data: { file: "file:///etc/passwd" } }, { type: "text", data: { text: "第一段" } }] }),
    rawMsg("2", { message: [{ type: "image", data: { url: "http://multimedia.nt.qq.com.cn/broken" } }, { type: "image", data: { url: "https://gchat.qpic.cn/ok" } }] }),
  ];
  const f = fakeOneBot({ history });
  const urls: string[] = [];
  const payload = await buildScreenshotPayload({ groupId: "100", count: 2, theme: "light" }, {
    ...f.deps,
    downloadMedia: async (url) => {
      urls.push(url);
      if (url.endsWith("/deny")) throw new Error("video_source_invalid");
      return new Uint8Array(PNG_1X1);
    },
    shrinkImage: async (bytes) => (bytes.byteLength === PNG_1X1.length && urls.at(-1)?.endsWith("/broken") ? null : new Uint8Array(JPEG_MAGIC)),
  });
  assert.deepEqual(urls, ["https://gchat.qpic.cn/deny", "http://multimedia.nt.qq.com.cn/broken", "https://gchat.qpic.cn/ok"], "file:// 不发请求");
  assert.deepEqual(payload.messages[0]!.segments, [{ type: "text", text: "[图片]" }, { type: "text", text: "[图片]" }, { type: "text", text: "第一段" }]);
  const second = payload.messages[1]!.segments;
  assert.equal(second.length, 2);
  assert.equal(second[0]!.type, "text");
  assert.equal((second[0] as { text: string }).text, "[图片]", "缩图失败降级");
  assert.equal(second[1]!.type, "image");
});

test("fetch-messages：语音 / 视频 / 卡片 / 文件 / 转发 / 商城表情 / 未知段各有精简形态，空消息补占位，超长文本截到 4000 字", async () => {
  const long = "x".repeat(5000);
  const f = fakeOneBot({
    history: () => [
      rawMsg("1", {
        duration: 7,
        message: [
          { type: "record", data: { file: "a.amr", url: "https://multimedia.nt.qq.com.cn/a.amr" } },
          { type: "video", data: { file: "v.mp4", name: "猫猫.mp4" } },
          { type: "json", data: { data: JSON.stringify({ app: "com.tencent.miniapp_01", meta: { detail_1: { news: { jumpUrl: "", text: ["小程序标题"] } } } }) } },
          { type: "file", data: { name: "报表.xlsx", file: "报表.xlsx" } },
          { type: "forward", data: { id: "f1", unescape: true } },
          { type: "mface", data: { summary: "[动画表情]", emoji_id: "a1", url: "https://gxh.vip.qq.com/xyz" } },
          { type: "text", data: { text: long } },
          { type: "mface", data: { emoji_id: "a2" } },
        ],
      }),
      rawMsg("2", { message: [{ type: "location", data: { lat: 1, lng: 2 } }, { type: "whatever-new", data: {} }] }),
    ],
  });
  const payload = await buildScreenshotPayload({ groupId: "100", count: 2, theme: "light" }, f.deps);
  assert.deepEqual(payload.messages[0]!.segments, [
    { type: "record", duration: 7 },
    { type: "video", summary: "猫猫.mp4" },
    { type: "json", summary: "小程序标题" },
    { type: "file", summary: "报表.xlsx" },
    { type: "node" },
    { type: "mface", label: "[动画表情]" },
    { type: "text", text: "x".repeat(4000) },
    { type: "mface", label: "[商城表情]" },
  ]);
  assert.deepEqual(payload.messages[1]!.segments, [{ type: "text", text: "[位置]" }], "未知段忽略");
  const empty = await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, fakeOneBot({ history: () => [rawMsg("3", { message: [] })] }).deps);
  assert.deepEqual(empty.messages[0]!.segments, [{ type: "text", text: "[空消息]" }], "渲染端要求 segments 非空");
});

test("fetch-messages：真实 sharp 缩图内核把宽图缩到 ≤640px 并转 JPEG（本机无 sharp 则跳过）", async (t) => {
  let sharp: typeof import("sharp").default;
  try {
    sharp = (await import("sharp")).default;
  } catch {
    t.skip("本机未安装 sharp");
    return;
  }
  const wide = await sharp({ create: { width: 1600, height: 800, channels: 3, background: "#336699" } }).png().toBuffer();
  const out = await createDefaultShrinkImage()(new Uint8Array(wide));
  assert.ok(out, "缩图成功");
  const meta = await sharp(Buffer.from(out!)).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 320);
  const small = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#fff" } }).png().toBuffer();
  const kept = await createDefaultShrinkImage()(new Uint8Array(small));
  assert.equal((await sharp(Buffer.from(kept!)).metadata()).width, 200, "小图不放大");
  assert.equal(await createDefaultShrinkImage()(new Uint8Array(Buffer.from("junk"))), null, "解码失败返回 null 由调用方降级");
});

// ─── fetch-messages：成员缓存 ───

test("fetch-messages：群成员元数据按群缓存 10 分钟（失败不缓存、不阻断截图），不同群各自缓存", async () => {
  const clock = { t: 1_700_000_000_000 };
  const f = fakeOneBot({ members: [member("2000", { card: "名片甲" })] });
  const source = createMemberMetaCache(f.onebot, MEMBER_META_TTL_MS, () => clock.t);
  const deps = { ...f.deps, members: source };
  assert.equal((await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, deps)).messages[0]!.senderCard, "名片甲");
  await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, deps);
  assert.equal(f.memberCalls, 1, "10 分钟内命中缓存");
  await buildScreenshotPayload({ groupId: "200", count: 1, theme: "light" }, deps);
  assert.equal(f.memberCalls, 2, "不同群各自拉取");
  clock.t += MEMBER_META_TTL_MS;
  await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, deps);
  assert.equal(f.memberCalls, 3, "过期后重拉");

  const broken = fakeOneBot();
  broken.failMembers = true;
  const p = await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, { ...broken.deps, members: createMemberMetaCache(broken.onebot) });
  assert.equal(p.messages[0]!.senderRole, "member", "成员接口失败时按 sender 自带信息降级");
  assert.equal(p.messages[0]!.senderCard, undefined);
  await buildScreenshotPayload({ groupId: "100", count: 1, theme: "light" }, { ...broken.deps, members: createMemberMetaCache(broken.onebot) });
  assert.equal(broken.memberCalls, 2, "失败不缓存，下次重试");
});

test("fetch-messages：历史消息部分缺 message_seq 仅带 10 位 time 时仍严格按时间升序，不被 (message_seq ?? time) 混比甩到末尾", async () => {
  const T = 1_700_000_000;
  const anchor = rawMsg("7", { message_seq: 400_307, time: T + 170 });
  const noSeq = (id: string, time: number): RawOneBotMessage => {
    const m = rawMsg(id, { time });
    delete m.message_seq;
    return m;
  };
  const early = noSeq("5", T + 120);
  const late = rawMsg("8", { message_seq: 400_308, time: T + 180 });
  // 锚点不在最近 50 条内 → 走 messageSeq 回退拉取，mergeDedup 必须自行按时间排好序
  const f = fakeOneBot({ getMessage: () => anchor, history: (_g, o) => (o.messageSeq === undefined ? [] : [late, anchor, early]) });
  const payload = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 3, theme: "light" }, f.deps);
  assert.deepEqual(payload.messages.map((m) => m.messageId), ["5", "7", "8"], "最早发的无 seq 消息不得被甩到末尾");
  assert.deepEqual(payload.messages.map((m) => m.time), [(T + 120) * 1000, (T + 170) * 1000, (T + 180) * 1000], "严格按时间升序");
});

test("fetch-messages：同窗引用自动带 time 与已预取的引用缩略图（零额外 RPC）；单条锚点引用外窗图片只带 time、不额外下载", async () => {
  const img = (n: number) => ({ type: "image", data: { url: `https://gchat.qpic.cn/q${n}` } } as OneBotSegment);
  const msgs = [
    rawMsg("1", { user_id: "3000", sender: { user_id: "3000", nickname: "老王" }, message: [img(1), { type: "text", data: { text: "原图说明" } } as OneBotSegment] }),
    rawMsg("2", { message: [{ type: "reply", data: { id: "1" } } as OneBotSegment, { type: "text", data: { text: "回复" } } as OneBotSegment] }),
  ];
  const f = fakeOneBot({ history: () => msgs });
  const downloaded: string[] = [];
  const payload = await buildScreenshotPayload({ groupId: "100", count: 2, theme: "light" }, {
    ...f.deps,
    downloadMedia: async (url) => {
      downloaded.push(url);
      return new Uint8Array(PNG_1X1);
    },
    shrinkImage: async () => new Uint8Array(JPEG_MAGIC),
  });
  const thumb = `data:image/jpeg;base64,${JPEG_MAGIC.toString("base64")}`;
  assert.deepEqual(payload.messages[0]!.segments, [{ type: "image", dataUrl: thumb }, { type: "text", text: "原图说明" }]);
  assert.deepEqual(
    payload.messages[1]!.segments[0],
    { type: "reply", text: "原图说明", senderName: "老王", time: (1_700_000_000 + 1) * 1000, imageDataUrl: thumb },
    "同窗引用复用已预取的首图作缩略图并带被引用消息时间",
  );
  assert.deepEqual(downloaded, ["https://gchat.qpic.cn/q1"], "只下载同窗附图一次，引用缩略图零额外请求");
  assert.deepEqual(f.getMessageCalls, []);
  assert.doesNotThrow(() => validateRenderPayload(payload), "带 time / imageDataUrl 的 reply 段必须过渲染端强校验");

  // 单条锚点：被引用消息在窗外，其图片未预取 → 只有 time、无 imageDataUrl，且不额外下载
  const anchor = rawMsg("7", { message: [{ type: "reply", data: { id: "3" } } as OneBotSegment, { type: "text", data: { text: "回复内容" } } as OneBotSegment] });
  const quotedImg = rawMsg("3", { user_id: "3000", sender: { user_id: "3000", nickname: "老王" }, message: [img(3)] });
  const single = fakeOneBot({ getMessage: (id) => (id === "7" ? anchor : id === "3" ? quotedImg : null) });
  const dl2: string[] = [];
  const p2 = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 1, theme: "light" }, {
    ...single.deps,
    downloadMedia: async (url) => {
      dl2.push(url);
      return new Uint8Array(PNG_1X1);
    },
  });
  assert.deepEqual(p2.messages[0]!.segments[0], { type: "reply", text: "[图片]", senderName: "老王", time: (1_700_000_000 + 3) * 1000 }, "窗外图片不预取：无 imageDataUrl");
  assert.deepEqual(dl2, [], "不为引用缩略图额外下载");
});

// ─── 与渲染端 Schema 的契约 ───

test("契约：宿主产出的 payload（含头像 / 附图 / 表情 / 引用 / 贴表情 / 卡片）能被 renderer-server/template.mjs 的强 Schema 接受并渲染", async () => {
  const anchor = rawMsg("7", {
    message: [
      { type: "reply", data: { id: "3" } },
      { type: "at", data: { qq: "3000" } },
      { type: "face", data: { id: 179 } },
      { type: "image", data: { url: "https://gchat.qpic.cn/a" } },
      { type: "text", data: { text: "看这个 [狗头]<script>alert(1)</script>" } },
      { type: "record" },
    ],
    emoji_likes_list: [{ emoji_id: "128525", emoji_type: "2", count: 3 }, { emoji_id: "999", count: 1 }],
    duration: 12,
  });
  const f = fakeOneBot({
    getMessage: (id) => (id === "7" ? anchor : rawMsg(id, { user_id: "3000", sender: { user_id: "3000", nickname: "老王" }, message: [{ type: "text", data: { text: "原文" } }] })),
    members: [member("2000", { card: "名片甲", role: "owner", title: "群主大人", level: "102" })],
  });
  const payload = await buildScreenshotPayload({ groupId: "100", anchorMessageId: "7", count: 1, theme: "dark", groupName: "鱼塘" }, {
    ...f.deps,
    loadAvatar: async () => PNG_DATA_URL,
    downloadMedia: async () => new Uint8Array(PNG_1X1),
    shrinkImage: async () => new Uint8Array(JPEG_MAGIC),
  });
  // 纯 JS 渲染端（零 npm 依赖，无 .d.ts）：这里只锁契约，类型由 template.mjs 自身单测覆盖
  // @ts-expect-error 无类型声明的纯 JS 模块
  const template: { validateRenderPayload: (input: unknown) => unknown; renderQqMessagesHtml: (payload: unknown) => string } = await import("../renderer-server/template.mjs");
  const validated = template.validateRenderPayload(JSON.parse(JSON.stringify(payload))) as { theme: string; messages: Array<{ senderLevel?: number }> };
  assert.equal(validated.theme, "dark");
  assert.equal(validated.messages.length, 1);
  assert.equal(validated.messages[0]!.senderLevel, 100, "等级超过 100 被宿主夹到 100（渲染端上限）");
  const html = template.renderQqMessagesHtml(validated);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "群友文本在渲染端被转义");
  assert.equal(html.includes("<script>"), false);
  assert.ok(html.includes("data:image/jpeg;base64,"), "附图 dataURL 进入 HTML");
  assert.ok(html.includes(PNG_DATA_URL), "头像 dataURL 进入 HTML");
  assert.ok(html.includes("[doge]"), "face 179 的表情徽章按 NTQQ face_config.json 渲染为 [doge]");
  assert.ok(html.includes("[狗头]"), "群友正文里的 [狗头] 文本照常保留");
  assert.ok(html.includes("😍"), "Unicode 贴表情进入胶囊");
  assert.ok(html.includes("[表情#999]"), "未知 QQ 小表情回退 [表情#id]");
  assert.ok(html.includes("群主大人"));
  assert.ok(html.includes("语音 12\""), "语音条时长来自消息顶层 duration");
});

// ─── client ───

interface RecordedRequest {
  method: string | undefined;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startServer(handler: (req: RecordedRequest, res: ServerResponse) => void): Promise<{ url: string; requests: RecordedRequest[]; close(): void }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const record: RecordedRequest = { method: req.method, url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      requests.push(record);
      handler(record, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

function basePayload() {
  return {
    theme: "light" as const,
    groupName: "测试群",
    dateLabel: "2026-12-19",
    messages: [{ messageId: "m-1", userId: "10001", senderName: "群友甲", senderRole: "member" as const, time: 1_700_000_000_000, segments: [{ type: "text" as const, text: "你好 世界" }] }],
  };
}

test("client：POST /render/qq-messages 带 Bearer 与 JSON，校验 PNG 魔数后原子落盘 <ts>-<rand>.png，透传截断标记，目录无 .tmp 残留", async () => {
  const root = join(tmpDir("shots"), "screenshots");
  const srv = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "image/png", "x-yugang-truncated": "1" });
    res.end(PNG_1X1);
  });
  try {
    const out = await renderQqMessagesPng(basePayload(), { rendererUrl: srv.url, rendererToken: "secret-token", screenshotsRoot: root, now: () => 1_700_000_000_000 });
    assert.equal(srv.requests.length, 1);
    const r = srv.requests[0]!;
    assert.equal(r.method, "POST");
    assert.equal(r.url, "/render/qq-messages");
    assert.equal(r.headers["authorization"], "Bearer secret-token");
    assert.match(String(r.headers["content-type"]), /^application\/json/);
    assert.deepEqual(JSON.parse(r.body), JSON.parse(JSON.stringify(basePayload())));
    assert.equal(out.fileName, `1700000000000-${out.fileName.split("-")[1]}`);
    assert.match(out.fileName, /^\d{13}-[0-9a-f]{8}\.png$/);
    assert.equal(out.absPath, join(root, out.fileName));
    assert.equal(out.truncated, true);
    assert.deepEqual(readFileSync(out.absPath), PNG_1X1);
    assert.deepEqual(readdirSync(root), [out.fileName], "目录内只有成品，无 .tmp 残留");
  } finally {
    srv.close();
  }
});

test("client：rendererUrl 末尾斜杠归一；无 token 不带 Authorization", async () => {
  const srv = await startServer((_req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(PNG_1X1); });
  try {
    await renderQqMessagesPng(basePayload(), { rendererUrl: `${srv.url}/`, screenshotsRoot: join(tmpDir("shots"), "screenshots") });
    assert.equal(srv.requests[0]!.url, "/render/qq-messages");
    assert.equal(srv.requests[0]!.headers["authorization"], undefined);
  } finally {
    srv.close();
  }
});

test("client：非 PNG 响应 / 错误 Content-Type 拒写盘且无残留；401 / 429 / 504 / 5xx / 超限各有稳定错误码", async () => {
  const root = join(tmpDir("shots"), "screenshots");
  const cases: Array<{ status: number; headers: Record<string, string>; body: Buffer; code: string }> = [
    { status: 200, headers: { "content-type": "image/jpeg" }, body: JPEG_MAGIC, code: "screenshot_renderer_bad_content_type" },
    { status: 200, headers: { "content-type": "image/png" }, body: Buffer.from("<html>oops</html>"), code: "screenshot_renderer_not_png" },
    { status: 200, headers: { "content-type": "application/json" }, body: PNG_1X1, code: "screenshot_renderer_bad_content_type" },
    { status: 401, headers: {}, body: Buffer.from("unauthorized"), code: "screenshot_renderer_unauthorized" },
    { status: 429, headers: {}, body: Buffer.from("busy"), code: "screenshot_renderer_busy" },
    { status: 504, headers: {}, body: Buffer.from("timeout"), code: "screenshot_renderer_timeout" },
    { status: 500, headers: {}, body: Buffer.from("boom"), code: "screenshot_renderer_failed" },
  ];
  for (const c of cases) {
    const srv = await startServer((_req, res) => { res.writeHead(c.status, c.headers); res.end(c.body); });
    try {
      await assert.rejects(
        renderQqMessagesPng(basePayload(), { rendererUrl: srv.url, rendererToken: "t", screenshotsRoot: root }),
        (err: unknown) => err instanceof ScreenshotRenderError && err.code === c.code,
        c.code,
      );
    } finally {
      srv.close();
    }
  }
  const big = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "image/png", "content-length": String(10 * 1024 * 1024 + 1) });
    res.end(PNG_1X1);
  });
  try {
    await assert.rejects(
      renderQqMessagesPng(basePayload(), { rendererUrl: big.url, rendererToken: "t", screenshotsRoot: root }),
      (err: unknown) => err instanceof ScreenshotRenderError && err.code === "screenshot_renderer_too_large",
    );
  } finally {
    big.close();
  }
  assert.deepEqual(existsSync(root) ? readdirSync(root) : [], [], "任何失败都不得落盘或留 .tmp");
});

test("client：超时映射 screenshot_renderer_timeout，外部取消映射 screenshot_renderer_aborted，连接失败映射 screenshot_renderer_unreachable", async () => {
  const root = join(tmpDir("shots"), "screenshots");
  const slow = await startServer(() => undefined);
  try {
    await assert.rejects(
      renderQqMessagesPng(basePayload(), { rendererUrl: slow.url, screenshotsRoot: root, timeoutMs: 30 }),
      (err: unknown) => err instanceof ScreenshotRenderError && err.code === "screenshot_renderer_timeout",
    );
    const ac = new AbortController();
    const pending = renderQqMessagesPng(basePayload(), { rendererUrl: slow.url, screenshotsRoot: root, timeoutMs: 5_000 }, ac.signal);
    ac.abort();
    await assert.rejects(pending, (err: unknown) => err instanceof ScreenshotRenderError && err.code === "screenshot_renderer_aborted");
  } finally {
    slow.close();
  }
  await assert.rejects(
    renderQqMessagesPng(basePayload(), { rendererUrl: "http://127.0.0.1:9", screenshotsRoot: root, timeoutMs: 2_000 }),
    (err: unknown) => err instanceof ScreenshotRenderError && err.code === "screenshot_renderer_unreachable",
  );
  assert.deepEqual(existsSync(root) ? readdirSync(root) : [], []);
});

test("client：落盘后清理超过 7 天或超出最新 200 张的旧截图，不动非截图文件", () => {
  const root = join(tmpDir("shots"), "screenshots");
  mkdirSync(root, { recursive: true });
  const now = 1_700_000_000_000;
  const names: string[] = [];
  range(0, 205).forEach((i) => {
    const stamp = now - (205 - i) * 60_000;
    const name = `${stamp}-${i.toString(16).padStart(8, "0")}.png`;
    writeFileSync(join(root, name), PNG_1X1);
    utimesSync(join(root, name), stamp / 1000, stamp / 1000);
    names.push(name);
  });
  const stale = `${now - SCREENSHOT_RETENTION_MS - 60_000}-ffffffff.png`;
  writeFileSync(join(root, stale), PNG_1X1);
  utimesSync(join(root, stale), (now - SCREENSHOT_RETENTION_MS) / 1000, (now - SCREENSHOT_RETENTION_MS) / 1000);
  writeFileSync(join(root, "notes.txt"), "x");
  writeFileSync(join(root, "not-a-screenshot.png"), "x");
  mkdirSync(join(root, "subdir"));

  const removed = cleanupScreenshots(root, now);
  assert.equal(removed, 6, "1 个过期 + 超出最新 200 张的 5 个");
  const left = readdirSync(root).sort();
  const pngs = left.filter((n) => SCREENSHOT_FILE_RE.test(n));
  assert.equal(pngs.length, SCREENSHOT_MAX_FILES, "只保留最新 200 张截图");
  assert.equal(left.includes(stale), false);
  assert.ok(left.includes("notes.txt") && left.includes("not-a-screenshot.png") && left.includes("subdir"), "非截图文件不动");
  assert.equal(existsSync(join(root, names[4]!)), false, "第 206 旧的被清");
  assert.equal(existsSync(join(root, names[5]!)), true, "第 200 新的保留");
  assert.equal(existsSync(join(root, names[204]!)), true);
  assert.equal(cleanupScreenshots(join(root, "missing"), now), 0, "目录不存在安全返回");
});

// ─── index：群级单飞锁 ───

test("index：同群并发第二次立即抛 ScreenshotInFlightError，不同群互不阻塞；完成后释放", async () => {
  resetScreenshotInFlightForTest();
  const root = join(tmpDir("shots"), "screenshots");
  const f = fakeOneBot();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    calls += 1;
    if (calls === 1) await gate;
    return new Response(PNG_1X1, { status: 200, headers: { "content-type": "image/png" } });
  };
  const deps: QqScreenshotServiceDeps = {
    onebot: f.onebot,
    rendererUrl: "http://renderer:9340",
    rendererToken: "t",
    screenshotsRoot: root,
    avatarsRoot: join(tmpDir("avatar"), "avatars"),
    loadAvatar: async () => undefined,
    fetch: fetchImpl,
    maxMessages: 12,
  };
  const render = createQqScreenshotService(deps);
  const first = render({ groupId: "100", count: 3, theme: "light" });
  await assert.rejects(render({ groupId: "100", count: 3, theme: "light" }), ScreenshotInFlightError);
  const other = await render({ groupId: "200", count: 3, theme: "light" });
  assert.equal(other.messageCount, 3);
  assert.match(other.mediaRef, /^screenshots\/\d{13}-[0-9a-f]{8}\.png$/);
  assert.ok(other.absPath.startsWith(root));
  assert.equal(existsSync(other.absPath), true);
  assert.equal(other.truncated, false);
  release();
  const r = await first;
  assert.equal(r.messageCount, 3);
  assert.ok(r.absPath.startsWith(root));
  const again = await render({ groupId: "100", count: 3, theme: "light" });
  assert.equal(again.messageCount, 3, "完成后同群可再次调用");
  assert.equal(f.historyCalls.filter((h) => h.groupId === "100").length, 2, "被单飞锁拒绝的那次不触发任何取材");
});

test("index：失败（渲染端 500）同样释放单飞锁；count 夹紧到 1..maxMessages；非法 groupId 拒绝；非法 theme 回退 light", async () => {
  resetScreenshotInFlightForTest();
  const f = fakeOneBot();
  let fail = true;
  const bodies: Array<{ theme: string; messages: unknown[] }> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "null")));
    if (fail) return new Response("boom", { status: 500 });
    return new Response(PNG_1X1, { status: 200, headers: { "content-type": "image/png" } });
  };
  const render = createQqScreenshotService({
    onebot: f.onebot,
    rendererUrl: "http://renderer:9340",
    rendererToken: "t",
    screenshotsRoot: join(tmpDir("shots"), "screenshots"),
    loadAvatar: async () => undefined,
    fetch: fetchImpl,
    maxMessages: 12,
  });
  await assert.rejects(render({ groupId: "100", count: 99, theme: "light" }), (err: unknown) => err instanceof ScreenshotRenderError && err.code === "screenshot_renderer_failed");
  fail = false;
  const r = await render({ groupId: "100", count: 99, theme: "light" });
  assert.equal(r.messageCount, 12, "count 夹紧到 maxMessages");
  assert.equal(bodies.at(-1)!.messages.length, 12);
  assert.equal((await render({ groupId: "100", count: 0, theme: "light" })).messageCount, 1);
  assert.equal((await render({ groupId: "100", count: Number.NaN, theme: "blue" as never })).messageCount, 1, "NaN 夹到 1");
  assert.equal(bodies.at(-1)!.theme, "light", "非法 theme 回退 light");
  await assert.rejects(render({ groupId: "abc", count: 1, theme: "light" }), (err: unknown) => err instanceof ScreenshotFetchError && err.message === "screenshot_group_invalid");
});

test("index：默认依赖不触网即可构造（截图根目录回退 paths 常量）；未注入 fetch 时走全局 fetch", async () => {
  resetScreenshotInFlightForTest();
  const root = join(tmpDir("shots"), "screenshots");
  const f = fakeOneBot({ history: () => [rawMsg("1"), rawMsg("2")] });
  const bodies: unknown[] = [];
  // 用真实 http 桩 + 全局 fetch 走一遍生产路径（头像注入桩，保证零外网）
  const srv = await startServer((_req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(PNG_1X1); });
  try {
    const render = createQqScreenshotService({ onebot: f.onebot, rendererUrl: srv.url, screenshotsRoot: root, loadAvatar: async () => undefined, downloadMedia: async () => new Uint8Array(PNG_1X1) });
    const r = await render({ groupId: "100", count: 2, theme: "dark" });
    assert.equal(r.messageCount, 2);
    assert.equal(r.mediaRef.startsWith("screenshots/"), true);
    assert.equal(srv.requests.length, 1, "走全局 fetch 打到本地桩");
    const sent = JSON.parse(srv.requests[0]!.body) as { theme: string };
    assert.equal(sent.theme, "dark");
    assert.equal(existsSync(r.absPath), true);
  } finally {
    srv.close();
  }
  const unused = createQqScreenshotService({ onebot: f.onebot, rendererUrl: "http://renderer:9340" });
  assert.equal(typeof unused, "function");
  rmSync(root, { recursive: true, force: true });
});
