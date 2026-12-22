/**
 * 「鱼八股」四特征纯检测器与例句照抄检测器（运行时软门禁与离线评测共用唯一事实源）。
 *
 * 四类病灶（检测优先级固定）：
 *  1. `quoted_echo`：双引号/直角引号拎出对方原词点评；
 *  2. `demonstrative_judge`：「这 + 名词」接评委/场外定性词；
 *  3. `forced_simile`：强行造比喻/夸张收尾（收窄为明确喻体结构，绝不误杀日常比较）；
 *  4. `prefix_parrot`：分段（≥2 段）且首段连续复读本拍群友原话 ≥4 汉字（单段 `+1` 复读队形绝不误杀）。
 */
import { countSpeakSegments, splitSpeakSegments } from "./policy.ts";

export const FISH_RHETORIC_KINDS = [
  "quoted_echo",
  "demonstrative_judge",
  "forced_simile",
  "prefix_parrot",
] as const;

export type FishRhetoricKind = (typeof FISH_RHETORIC_KINDS)[number];

const QUOTE_RE = /“([^”]{1,16})”|「([^」]{1,16})」/gu;
const OFFLINE_QUOTE_JUDGE_RE = /(?:这|倒挺|看来|听着|念到|都出来了|算什么)/u;
const DEMONSTRATIVE_POINTER_RE =
  /这(?:个|张|波|句|套|点|种|趟|桌|手|嘴|话|事|活|招|味|胆子|操作|节奏|场面|架势|状态|配置|效率|脑回路|心理|职业|格局|排面|标签|证书|技能|自我安慰|反驳|声)/u;
const DEMONSTRATIVE_JUDGE_RE =
  /(?:倒挺|倒是|看来|合着|敢情|怪不得|难怪|不愧是|属实|硬是|愣是|怕不是|算是[\u4e00-\u9fff]{1,6}了|反倒)/u;
const FORCED_SIMILE_RE =
  /(?:这(?:胆子|排面|格局|架势|操作|脑回路|心理|气场|场面|嘴)比[\u4e00-\u9fffA-Za-z0-9]{1,10}还|都要被?[\u4e00-\u9fff]{1,5}了|快赶上[\u4e00-\u9fff]{2,8}了|活像个?[\u4e00-\u9fff]{2,8}|[\u4e00-\u9fff]{1,4}成个寂寞|了个寂寞)/u;
const NORM_STRIP_RE = /[\s\p{P}~～]+/gu;

function cjkOf(text: string): string {
  return text.match(/[\u4e00-\u9fff]+/g)?.join("") ?? "";
}

function normForParrot(text: string): string {
  return text.replace(NORM_STRIP_RE, "").toLowerCase();
}

function hasCommonSubstring(a: string, b: string, minLen: number): boolean {
  if (a.length < minLen || b.length < minLen) return false;
  const seen = new Set<string>();
  for (let i = 0; i <= b.length - minLen; i++) {
    seen.add(b.slice(i, i + minLen));
  }
  for (let i = 0; i <= a.length - minLen; i++) {
    if (seen.has(a.slice(i, i + minLen))) return true;
  }
  return false;
}

function isQuotedEcho(text: string, peerTexts: readonly string[] | undefined): boolean {
  QUOTE_RE.lastIndex = 0;
  const hasPeers = peerTexts !== undefined && peerTexts.length > 0;
  const peerCjks = hasPeers ? peerTexts.map(cjkOf).filter((s) => s.length >= 2) : [];
  let match: RegExpExecArray | null;
  while ((match = QUOTE_RE.exec(text)) !== null) {
    const inner = match[1] ?? match[2] ?? "";
    if (hasPeers) {
      const innerCjk = cjkOf(inner);
      if (innerCjk.length >= 2 && peerCjks.some((peer) => peer.includes(innerCjk))) {
        return true;
      }
    } else {
      const len = [...inner].length;
      if (len >= 1 && len <= 10 && OFFLINE_QUOTE_JUDGE_RE.test(text)) {
        return true;
      }
    }
  }
  return false;
}

function isPrefixParrot(text: string, peerTexts: readonly string[] | undefined): boolean {
  if (!peerTexts || peerTexts.length === 0) return false;
  if (countSpeakSegments(text) < 2) return false;
  const seg0 = splitSpeakSegments(text)[0] ?? "";
  const cjk0 = cjkOf(seg0);
  if (cjk0.length < 4) return false;
  for (const peer of peerTexts) {
    const cjkPeer = cjkOf(peer);
    if (cjkPeer.length >= 4 && hasCommonSubstring(cjk0, cjkPeer, 4)) {
      return true;
    }
  }
  return false;
}

export function detectFishEightLegged(
  text: string,
  peerTexts?: readonly string[],
): FishRhetoricKind | null {
  if (isQuotedEcho(text, peerTexts)) return "quoted_echo";
  if (splitSpeakSegments(text).some((seg) => DEMONSTRATIVE_POINTER_RE.test(seg) && DEMONSTRATIVE_JUDGE_RE.test(seg))) {
    return "demonstrative_judge";
  }
  if (FORCED_SIMILE_RE.test(text)) return "forced_simile";
  if (isPrefixParrot(text, peerTexts)) return "prefix_parrot";
  return null;
}

export function isParrotingExample(
  text: string,
  forbidBubbles: readonly string[],
): boolean {
  if (forbidBubbles.length === 0) return false;
  const normText = normForParrot(text);
  const cjkText = cjkOf(text);
  for (const bubble of forbidBubbles) {
    const normBubble = normForParrot(bubble);
    if (normBubble.length > 0 && normText === normBubble) return true;
    const cjkBubble = cjkOf(bubble);
    if (cjkBubble.length >= 6 && hasCommonSubstring(cjkText, cjkBubble, 6)) return true;
  }
  return false;
}
