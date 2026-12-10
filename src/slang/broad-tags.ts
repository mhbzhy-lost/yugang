/**
 * 受控泛化 tag 黑名单（热梗百科专用）：三类过宽泛词面不得作为预匹配直出词或线索，
 * 也不得在新入库词条的 aliases / entities / associations 里滥竽充数。
 *
 *   1. 平台/社区词：泛传播渠道名（B站/贴吧/微博/抖音……），几乎任何梗的出处都会提到，
 *      区分度为零；但作品/IP 实体（英雄联盟/东方Project/原神/JOJO……）不在此列，不误伤。
 *   2. 元描述泛词：描述「梗的形态」而非「梗的意象」的词（表情包/弹幕/吐槽……）。
 *   3. 日常高频通用词与常见称呼：如「不知道」「大小姐」「一口气」「自我介绍」「马赛克」等，
 *      作为梗别名极易在日常群聊中大量误触发（仍可经主动 slang_lookup 查到对应词条）。
 *
 * 判定一律走 normalizeTerm 归一化口径（NFKC + trim + 压空白 + 小写），精确匹配、
 * 不做子串包含，避免误伤「哔哩哔哩干杯」「贴吧老哥」「家人们谁懂啊」等具体梗词面。
 */
import { normalizeTerm } from "./store.ts";

/** 泛传播平台/社区词（精确匹配归一化词面）。 */
const PLATFORM_TAGS: readonly string[] = [
  "b站",
  "bilibili",
  "哔哩哔哩",
  "a站",
  "acfun",
  "c站",
  "p站",
  "n站",
  "百度贴吧",
  "贴吧",
  "微博",
  "抖音",
  "快手",
  "小红书",
  "知乎",
  "nga",
  "萌娘百科",
  "niconico",
  "youtube",
  "twitter",
  "facebook",
  "2ch",
  "qq",
  "微信",
  "steam",
  "豆瓣",
  "虎扑",
  "pixiv",
  "推特",
  "油管",
];

/** 元描述泛词：非具体意象的「梗形态」描述词。 */
const META_TAGS: readonly string[] = [
  "表情包",
  "弹幕",
  "弹幕刷屏",
  "评论区",
  "吐槽",
  "吐槽役",
  "自嘲",
  "反讽",
  "调侃",
  "阴阳怪气",
  "鬼畜",
  "二次元",
  "谐音梗",
  "空耳",
  "标题党",
];

/** 日常高频通用语与常见称呼词：区分度极低，作预匹配直出词或线索会造成大量日常误报。 */
const COMMON_WORD_TAGS: readonly string[] = [
  // 日常口头语 / 通用词
  "不知道",
  "一辈子",
  "一口气",
  "一鼓作气",
  "自我介绍",
  "复读",
  "马赛克",
  "打马赛克",
  "讲道理",
  "想多了",
  "好好说话",
  "打电话",
  "不平衡",
  "存在感",
  "行吧",
  "安排",
  "安排上了",
  "没毛病",
  "有点东西",
  "是个",
  "孩子们",
  "家人们",
  "我同学",
  "我同事",
  "我一个朋友",
  "我的一个朋友",
  "我哥们儿",
  "我认识的一个人",
  // 常见称呼 / 身份词
  "大小姐",
  "姐姐",
  "妹妹",
  "哥哥",
  "弟弟",
  "叔叔",
  "阿姨",
  "爷爷",
  "奶奶",
  "兄弟",
  "大哥哥",
  "小哥哥",
  "小姐姐",
  "老板娘",
  "女朋友",
  "男朋友",
  "医生",
  "老师",
  "同学",
  "同事",
  "老板",
  "朋友",
];

const BROAD_TAG_SET: ReadonlySet<string> = new Set(
  [...PLATFORM_TAGS, ...META_TAGS, ...COMMON_WORD_TAGS].map((tag) => normalizeTerm(tag)),
);

/** 归一化后是否命中受控泛化 tag（平台/社区词或元描述泛词）。 */
export function isBroadSlangTag(raw: string): boolean {
  return BROAD_TAG_SET.has(normalizeTerm(raw));
}

/** 归一化后是否是裸文件扩展名（如 `.jpg` / `.gif` / `.png` / `.avi` / `.moe`）。 */
export function isBareFileExtension(raw: string): boolean {
  return /^\.[a-z0-9]{2,6}$/.test(normalizeTerm(raw));
}

/**
 * 过滤泛化 tag（保留原始词面与顺序，不做归一化改写）：
 *   - excludeCanonical：等于该主词归一化值的项不误删（词条自身主词豁免）；
 *   - dropBareExtensions：为 true 时同时剔除裸文件扩展名（默认 false）。
 */
export function filterBroadSlangTags(
  values: readonly string[],
  options?: { excludeCanonical?: string; dropBareExtensions?: boolean },
): string[] {
  const canonicalNorm =
    options?.excludeCanonical !== undefined ? normalizeTerm(options.excludeCanonical) : undefined;
  const dropExtensions = options?.dropBareExtensions ?? false;
  return values.filter((value) => {
    const norm = normalizeTerm(value);
    if (canonicalNorm !== undefined && norm === canonicalNorm) return true;
    if (isBroadSlangTag(norm)) return false;
    if (dropExtensions && isBareFileExtension(norm)) return false;
    return true;
  });
}