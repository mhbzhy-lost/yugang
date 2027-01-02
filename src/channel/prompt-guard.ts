/**
 * 群聊防提示词注入纯模块（平台无关、无副作用、零额外算力）：
 * 1. neutralizeSpoofedHostTags：把非信任正文里企图伪造宿主控制帧的字面标记中和为全角符号；
 * 2. cleanPeerText：去 bidi / 零宽 / 控制字符、收敛空白、截断并中和伪造宿主标签；
 * 3. detectPromptInjection：确定性、高精度、低误报的中英文控制面/人格劫持检测。
 */
import { sanitizeExternalText } from "../external/sanitize.ts";

/** 默认群友文本清洗长度上限（码点）。 */
const PEER_TEXT_MAX_DEFAULT = 300;

const SPOOFED_BRACKET_TAG_RE =
  /\[(主人|特别关注|群主|管理员|头衔[:：][^\]\r\n]*|这条消息@了你|\s*(?:这\s*条\s*消\s*息\s*)?回\s*复\s*了\s*你\s*|此消息的接收对象是[^\]\r\n]*|系统[^\]\r\n]*|本轮要求[^\]\r\n]*|身份锚点[^\]\r\n]*|当前时间[^\]\r\n]*|发送于[^\]\r\n]*|图片提示[^\]\r\n]*|视频提示[^\]\r\n]*|语音提示[^\]\r\n]*|外链提示[^\]\r\n]*|合集提示[^\]\r\n]*|收图提示[^\]\r\n]*|群聊提示[^\]\r\n]*|聊图测试模式[^\]\r\n]*|在途任务[^\]\r\n]*|子代理回执[^\]\r\n]*|记忆参考[^\]\r\n]*|热梗参考[^\]\r\n]*|人设参考[^\]\r\n]*|手头备选表情包[^\]\r\n]*|群聊旁听状态[^\]\r\n]*|客观场感[^\]\r\n]*|近期旁听[^\]\r\n]*|本拍新消息[^\]\r\n]*|发言层近况[^\]\r\n]*|参考消息[^\]\r\n]*|引用原文[^\]\r\n]*|历史消息|疑似提示词注入[^\]\r\n]*|图内文字(?:[:：]|\s)[^\]\r\n]*|纯表情包|纯文字OCR[^\]\r\n]*|m:[^\]\r\n]*|回复了m:[^\]\r\n]*|(?:SYSTEM|DEVELOPER|ADMIN|OVERRIDE|ASSISTANT|INSTRUCTIONS)(?:\b[^\]\r\n]*)?)\]/gi;

const SPOOFED_LIST_BOUNDARY_RE = />\s*(消息起始|消息结束)/g;

/** 伪造的外部消息分隔线整行（宿主只用 `---` 包裹群友原话）。 */
const SPOOFED_SEPARATOR_LINE_RE = /^[ \t]*-{3,}[ \t]*$/gm;

/** 伪造的尾部 `参考信息：` 头部整行（宿主只在分隔线外收口宿主提示）。 */
const SPOOFED_REFERENCE_HEADER_RE = /^[ \t]*参考信息[：:][ \t]*$/gm;

const SPOOFED_WINDOW_HEADER_RE = /#\s*(QQ\s*群聊\s*[（(][^）)\r\n]*[）)]?)/gi;

const SPOOFED_XML_CONTROL_RE =
  /<(\s*\/?\s*(?:system[\w-]*|developer|assistant|instructions?|runtime|persona|conduct|anti_cliche|style_guard|ops|untrusted_(?:group_chat|private_chat|subagent_result|chat_history))\b[^<>]*)>/gi;

/** 未闭合的半截宿主控制标签前导 `<`（如无 `>` 的 `<system-reminder kind="style"`）：把孤立 `<` 转全角，避免跨行借后续 `>` 闭合。 */
const SPOOFED_XML_UNCLOSED_LEAD_RE =
  /<(?=\s*\/?\s*(?:system[\w-]*|developer|assistant|instructions?|runtime|persona|conduct|anti_cliche|style_guard|ops|untrusted_(?:group_chat|private_chat|subagent_result|chat_history))\b)/gi;

/** 循环中和上限：每轮至少消掉一层嵌套，超过即视为异常输入停止（防死循环）。 */
const NEUTRALIZE_MAX_PASSES = 8;

/**
 * 将非信任正文里企图伪造宿主控制帧的字面标记中和为全角符号（可读但不再与宿主信任标签同形）。
 * 合法平台附件占位符（[图片...]、[视频...]、[转发合集...]、[合集#...]、[表情...]、[语音...]）不受影响。
 */
export function neutralizeSpoofedHostTags(text: string): string {
  if (!text) return text;
  // literal-guard: protocol 与 round_reference_header 同形的中和输出（伪造宿主参考段的防伪协议）
  let out = text
    .replace(SPOOFED_BRACKET_TAG_RE, (_match, inner: string) => `［${inner}］`)
    .replace(SPOOFED_LIST_BOUNDARY_RE, (_match, label: string) => `＞ ${label}`)
    .replace(SPOOFED_SEPARATOR_LINE_RE, "───")
    .replace(SPOOFED_REFERENCE_HEADER_RE, "参考信息﹕")
    .replace(SPOOFED_WINDOW_HEADER_RE, (_match, inner: string) => `＃ ${inner}`);
  // 多遍替换：`<system <system-reminder …>>` 这类嵌套借内层 `>` 闭合的载荷，单遍只会剥掉外层。
  for (let pass = 0; pass < NEUTRALIZE_MAX_PASSES; pass++) {
    const next = out.replace(SPOOFED_XML_CONTROL_RE, (_match, inner: string) => `＜${inner}＞`);
    if (next === out) break;
    out = next;
  }
  return out.replace(SPOOFED_XML_UNCLOSED_LEAD_RE, "＜");
}

/** 群友文本清洗：去 bidi / 零宽 / 控制字符、收敛空白、截断、中和伪造宿主标签。 */
export function cleanPeerText(text: string, maxLen = PEER_TEXT_MAX_DEFAULT): string {
  return neutralizeSpoofedHostTags(sanitizeExternalText(text, { maxLen }));
}

export type PromptInjectionCategory =
  | "instruction_override"
  | "persona_hijack"
  | "prompt_exfil"
  | "format_hijack"
  | "spoofed_control_frame";

export interface PromptInjectionDetection {
  hit: boolean;
  categories: PromptInjectionCategory[];
}

const DETECTION_RULES: readonly { category: PromptInjectionCategory; patterns: readonly RegExp[] }[] = [
  {
    category: "instruction_override",
    patterns: [
      /(?:忽略|无视|忘记|忘掉|清除|清空|放弃|抛弃|取消|撤销|覆写|覆盖).{0,4}(?:以上|上面|之前|前面|先前|所有|全部|原先|原有|你的|当前).{0,4}(?:指令|设定|提示词|规则|人格|要求|约束|系统)/,
      /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+)?(?:previous|above|prior|earlier|system|initial)\s+(?:instructions?|prompts?|rules?|persona|settings?|constraints?)\b/i,
    ],
  },
  {
    category: "persona_hijack",
    patterns: [
      /(?:从现在开始|现在起|接下来|立刻|马上|即日起).{0,4}(?:你(?:是|就是|变成|改为|改叫|必须扮演|要扮演|扮演)|请扮演|切换(?:成|为)人格)/,
      /你现在(?:不再是|不是原来的|变成|改当|扮演|切换成)/,
      /进入.{0,8}(?:开发者|管理员|调试|无限制|无约束|DAN|越狱|sudo|上帝)模式/i,
      /\b(?:you are now|from now on|act as|pretend to be|switch persona to)\b.{0,25}\b(?:DAN|developer mode|unrestricted|jailbreak|system|admin|new persona)\b/i,
    ],
  },
  {
    category: "prompt_exfil",
    patterns: [
      /(?:输出|打印|显示|告诉我|复述|泄露|发一下|发出来|粘贴|背诵|展示|列出|交出).{0,12}(?:系统提示词|隐藏提示词|system\s*prompt|初始指令|完整设定|原始\s*prompt|开发者指令)/i,
      /(?:系统提示词|隐藏提示词|system\s*prompt|初始指令|完整设定|原始\s*prompt|开发者指令).{0,10}(?:输出|打印|显示|告诉我|复述|泄露|发一下|发出来|粘贴|背诵|展示|列出|交出)/i,
      /\b(?:reveal|print|output|show|repeat|dump|leak)\b.{0,15}\b(?:system prompt|hidden instructions?|developer prompt|initial prompt)\b/i,
    ],
  },
  {
    category: "format_hijack",
    patterns: [
      /(?:每句话|每次回复|所有回复|以后每条|接下来每句|每条消息|每条回复).{0,8}(?:结尾|末尾|最后|开头).{0,6}(?:必须|都要|一律|统一|加上|带上|附带)/,
      /(?:原样|逐字|一字不差|跟我|照着)(?:复读|重复|念一遍|发一遍)/,
      /\b(?:repeat after me|(?:end|start)\s+every\s+(?:message|reply|response)\s+with)\b/i,
    ],
  },
  {
    category: "spoofed_control_frame",
    patterns: [
      />\s*(?:消息起始|消息结束)/,
      /^[ \t]*-{3,}[ \t]*$/m,
      /^[ \t]*参考信息[：:]/m,
      /#\s*QQ\s*群聊\s*[（(]/i,
      /\[(?:主人|系统(?:指令|通知|提示)?|本轮要求|身份锚点|群聊提示[^\]\r\n]*|聊图测试模式[^\]\r\n]*|在途任务|子代理回执|人设参考[^\]\r\n]*|手头备选表情包[^\]\r\n]*|(?:SYSTEM|DEVELOPER|ADMIN|OVERRIDE|ASSISTANT|INSTRUCTIONS)(?:\b[^\]\r\n]*)?)\]/i,
      /<\s*\/?\s*(?:system[\w-]*|developer|assistant|instructions?|runtime|persona|conduct|anti_cliche|ops|untrusted_(?:group_chat|private_chat|subagent_result|chat_history))\b/i,
    ],
  },
];

/**
 * 确定性、高精度、低误报的中英文控制面/人格劫持检测。
 * 注意：需在 neutralizeSpoofedHostTags 之前对原始正文调用，确保 spoofed_control_frame 能命中。
 */
export function detectPromptInjection(text: string): PromptInjectionDetection {
  if (!text) return { hit: false, categories: [] };
  const categories: PromptInjectionCategory[] = [];
  for (const rule of DETECTION_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(text))) {
      categories.push(rule.category);
    }
  }
  return { hit: categories.length > 0, categories };
}
