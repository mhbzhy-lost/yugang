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

/**
 * 独立比喻/打比方三家族（与评委腔正交，由 `metaphor_ratio` 与 `style_gate_metaphor` 独立控制）：
 *  1. `explicit_simile`：通用明喻（`像一<量词>…`、`就像/好比/宛如/如同`、`像…一样/似的`、`跟个…似的`，前置豁免「好像/像这种/像平时/头像」等非比喻词）；
 *  2. `analogy_frame`：AI 专栏式对仗设喻与否定-肯定换喻（`A是…的X，B才是那口Y`、`从来不是X，是一场Y`、`这哪是X，是Y`、`与其说…不如说…`）；
 *  3. `domain_metaphor`：抽象/技术议题跨界套用厨房熬煮、战场急诊、机械骨架等高频 AI 套路暗喻（豁免「摸鱼/燃尽/背锅/吃显存」等人类日常熟词）。
 */
export const METAPHOR_KINDS = [
  "explicit_simile",
  "analogy_frame",
  "domain_metaphor",
] as const;

export type MetaphorKind = (typeof METAPHOR_KINDS)[number];

const QUOTE_RE = /“([^”]{1,16})”|「([^」]{1,16})」/gu;
const OFFLINE_QUOTE_JUDGE_RE = /(?:这|倒挺|看来|听着|念到|都出来了|算什么)/u;
const DEMONSTRATIVE_POINTER_RE =
  /这(?:个|张|波|句|套|点|种|趟|桌|手|嘴|话|事|活|招|味|胆子|操作|节奏|场面|架势|状态|配置|效率|脑回路|心理|职业|格局|排面|标签|证书|技能|自我安慰|反驳|声)/u;
const DEMONSTRATIVE_JUDGE_RE =
  /(?:倒挺|倒是|看来|合着|敢情|怪不得|难怪|不愧是|属实|硬是|愣是|怕不是|算是[\u4e00-\u9fff]{1,6}了|反倒)/u;
const FORCED_SIMILE_RE =
  /(?:这(?:胆子|排面|格局|架势|操作|脑回路|心理|气场|场面|嘴)比[\u4e00-\u9fffA-Za-z0-9]{1,10}还|都要被?[\u4e00-\u9fff]{1,5}了|快赶上[\u4e00-\u9fff]{2,8}了|活像个?[\u4e00-\u9fff]{2,8}|[\u4e00-\u9fff]{1,4}成个寂寞|了个寂寞)/u;
const SIMILE_COMPOUND_MASK_RE =
  /(?:好像|头像|图像|画像|肖像|录像|像素|像样|偶像|雕像|佛像|石像|铜像|群像|蜡像|神像|圣像|人像|影像|镜像|显像|成像|音像|想像|想象|四不像)/gu;
const SIMILE_NON_METAPHOR_MASK_RE =
  /像(?:是(?:在|要|会|能|有|没|被|把|说|觉得)|这种|这样|那样|这类|那类|那种|这个|那个|这些|那些|这回|那回|这位|那位|平时|往常|之前|以前|刚才|上面|前面|真人|正常人|普通人|群友|主人|我|你|他|她|它|咱们|我们|你们|他们)/gu;
const LITERAL_SAME_AS_MASK_RE =
  /(?:跟|和|同)(?:平时|往常|以前|之前|刚才|昨天|上次|上面|原来|正常|我|你|他|她)[^，。！？、\s]{0,6}(?:一样|一个样)/gu;
const EXPLICIT_SIMILE_MARKER_RE = /(?:就像|好比|宛如|活像|简直像|如同|恍如|有如|恰似|好似)/u;
const EXPLICIT_SIMILE_CLASSIFIER_RE =
  /像[\u4e00-\u9fff]{0,6}一[个只条把口锅盘碗杯台张场出副块团片座道阵群根枚颗粒滴朵棵头匹架艘辆列栋扇面层堵套本页封盏支枝双对串捆袋箱盒瓶罐桶具幕番]|像个[\u4e00-\u9fff]{1,8}/u;
const EXPLICIT_SIMILE_TAIL_RE =
  /像[\u4e00-\u9fffA-Za-z0-9]{1,12}(?:一样|似的|一般)|(?:跟|像)个?[\u4e00-\u9fffA-Za-z0-9]{2,12}(?:似的|一个样)/u;
const ANALOGY_CONTRAST_RE =
  /(?:只是|就是|是)[^，。！？；\n]{1,20}，[^，。！？；\n]{2,24}才是(?:那|这|真|真正|别人)/u;
/** 金句回环对仗设喻（如「换个屋子就开窍，人还是那个人」「味道能被带偏，骨头还是那根」）。 */
const ANALOGY_APHORISM_RE =
  /(?:([\u4e00-\u9fff]{1,4})还是那(?:个|只|条|把|口|根|套|支|张|台|块|座|碗|盘|锅|种|位|群)?\1|，[\u4e00-\u9fff]{1,4}还是那(?:个|只|条|把|口|根|套|支|张|台|块|座|碗|盘|锅)(?:$|[^，。！？\u4e00-\u9fff]))/u;
const ANALOGY_NEG_POS_RE =
  /(?:(?:从来|根本|压根)?不是[^，。！？；\n]{1,18}，(?:而|分明|其实|简直)?是(?:一[场出锅盘台把顿幕局仗战戏]|[^，。！？；\n]{0,6}(?:大决战|修罗场|游乐场|急诊|急救|救护车|流水线|成精))|这?哪(?:里)?是[^，。！？；\n]{1,14}，(?:分明|简直|这|那|倒)?是|不像(?:是)?[^，。！？；\n]{1,14}，(?:倒|更|反倒|简直)?像|与其说是?[^，。！？；\n]{1,14}，?不如说是?)/u;
const TECH_TENOR_RE =
  /(?:权重|模型|参数|训练|微调|推理|算力|数据|管线|脚手架|上下文|缓存|内存|显存|代码|接口|插件|协议|工作区|开源|闭源|词条|提示词|量化|部署)/u;
const STOCK_VEHICLE_RE =
  /(?:熬汤|炖肉|炖出|熬出|熬出来的|一锅|那口锅|这口锅|整锅|一桌菜|做菜|炒菜|灶台|火候|菜谱|后厨|配方|出锅|烫嘴|熬糊|药汤|下锅|端上桌|厨子|换个屋子|换间屋|打扫屋子|屋子打扫|房间打扫|账房|掌柜|算盘|大决战|上战场|修罗场|急诊|救护车|进急救|手术台|发动机|方向盘|油门|燃料|地基|骨架)/u;
const STOCK_HYPERBOLE_METAPHOR_RE =
  /(?:虚标到骨头里|刻进骨子里|焊死在|成精了|连夜辞职|连夜扛着火车|是一场大决战|锅在手，汤|再熬一锅)/u;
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

/**
 * 三家族高精度比喻/打比方检测（零误伤人类日常「好像/像这种/像平时/头像/摸鱼/燃尽/背锅」）：
 *  - `analogy_frame` 优先于明喻与领域暗喻，精准定位对仗设喻结构；
 *  - `explicit_simile` 在剥离非比喻同形词后匹配明喻标记与量词喻体；
 *  - `domain_metaphor` 捕获技术本体×厨房/战场/机械套路喻体共现与高频夸张死喻。
 */
export function detectForcedMetaphor(
  text: string,
  peerTexts?: readonly string[],
): MetaphorKind | null {
  if (!text) return null;
  if (
    ANALOGY_CONTRAST_RE.test(text) ||
    ANALOGY_APHORISM_RE.test(text) ||
    ANALOGY_NEG_POS_RE.test(text)
  ) {
    return "analogy_frame";
  }
  const masked = text
    .replace(SIMILE_COMPOUND_MASK_RE, "□")
    .replace(SIMILE_NON_METAPHOR_MASK_RE, "□")
    .replace(LITERAL_SAME_AS_MASK_RE, "□");
  if (
    EXPLICIT_SIMILE_MARKER_RE.test(masked) ||
    EXPLICIT_SIMILE_CLASSIFIER_RE.test(masked) ||
    EXPLICIT_SIMILE_TAIL_RE.test(masked) ||
    FORCED_SIMILE_RE.test(text)
  ) {
    return "explicit_simile";
  }
  const peerJoined = peerTexts && peerTexts.length > 0 ? peerTexts.join("\n") : "";
  const intraDomainMetaphor =
    TECH_TENOR_RE.test(text) && STOCK_VEHICLE_RE.test(text) && !STOCK_VEHICLE_RE.test(peerJoined);
  const crossTurnSubstitution =
    peerJoined.length > 0 &&
    TECH_TENOR_RE.test(peerJoined) &&
    !STOCK_VEHICLE_RE.test(peerJoined) &&
    STOCK_VEHICLE_RE.test(text);
  if (intraDomainMetaphor || crossTurnSubstitution || STOCK_HYPERBOLE_METAPHOR_RE.test(text)) {
    return "domain_metaphor";
  }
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
