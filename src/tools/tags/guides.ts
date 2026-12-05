/**
 * tags 工具的作画数据表：Anima 双人 / 遮挡构图速查 + 中文动作 / 视角词 → 标准 Danbooru tag 映射。
 *
 * 纯数据 + 纯函数，零外部依赖（不读文件、不读 prompts、不做 IO）：
 * - lookupGuide(keyword)：命中「双人 / 多人 / 互动 / 遮挡 / 视角 / 构图 / 姿势 / pose / camera」等构图
 *   主题词时返回速查手册。只做精确或归一化匹配（不做子串 / 模糊），主题词表与角色 / 风格词表的
 *   key、match 别名零交集；调用方必须先查角色 / 风格 LoRA 条目（findCharacter）再查这里，绝不误拦。
 * - expandDanbooruAliases(keyword)：高频中文动作 / 视角 / 遮挡概念与常见英文直译 → 标准 Danbooru tag。
 *   归一化（NFKC + 小写 + 空白 / 下划线 / 连字符统一成单空格）后精确命中；中文键额外做子串命中
 *   （「公主抱她」也命中「公主抱」），英文键不做子串（避免短词误伤）。输出按表内顺序去重，
 *   表内顺序即优先级（主概念在前）。
 *
 * 这里只有 Danbooru 词汇与英文锚定句式（与 characters.ts + tags/*.json 同类的作画数据），
 * 不含人格与运行时协议；回执式的一句 draw 用法提示与 messages.json 既有口径一致。
 */

/** 归一化：NFKC（全角 → 半角）+ 小写 + 穡白 / 下划线 / 连字符统一成单个空格 + 去首尾空白。 */
function normalizeKey(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/[\s_-]+/g, " ").trim();
}

/** 构图速查的主题词（中文概念 + 英文直译）；命中即返回整份手册，精确 / 归一化匹配，不做子串。 */
const GUIDE_TOPICS: readonly string[] = [
  "双人", "多人", "两人", "同框", "互动", "遮挡", "遮挡构图", "视角", "构图", "构图指南",
  "双人构图", "多人构图", "双人互动", "双人构图指南", "姿势", "动作", "站位",
  "dual", "duo", "couple", "occlusion", "overlap", "pose", "camera", "view", "angle",
  "framing", "composition", "interaction", "multi", "multiple",
];

const GUIDE_TOPIC_SET: ReadonlySet<string> = new Set(GUIDE_TOPICS.map(normalizeKey));

/** Anima 双人 / 遮挡构图速查手册（作画数据：Danbooru 词汇 + 英文锚定句式 + 1-LoRA 用法）。 */
const COMPOSITION_GUIDE: string = [
  "【Anima 双人 / 遮挡构图速查】",
  "公式（4 段式，prompt 全英文）：人数 tag → 场景与视角 → 每人独立英文整句 + 空间锚定 → 互动收尾。",
  "示例：2girls, hug_from_behind, three-quarter view, In a dim bedroom at night. Standing in front, a girl with long silver hair wearing a black dress. Hugging her from behind, partially visible behind her shoulder, a girl with short red hair wearing a white shirt wraps her arms around the waist. They smile softly at each other.",
  "",
  "拓扑与锚定（标准 Danbooru 词 → 每人整句的起手锚定）：",
  "1. 左右并排 / 对坐：2girls, standing_side_by_side, looking_at_another, holding_hands → On the left, ... / On the right, ...",
  "2. 前后背人：piggyback → Carrying her in front, ... / Riding on her back, ...",
  "3. 微侧背后拥抱：hug_from_behind, three-quarter view, from_side → Standing in front, ... / Hugging her from behind, partially visible behind her shoulder, wrapping arms around her waist, ...",
  "4. 床上 / 卧姿侧视：lying, on_side, from_side, cuddling, spooning → In the foreground closer to the viewer, ... / Lying closely behind her, ...",
  "遮挡原则：左右能分开就一律 On the left / On the right；背人、背后抱、床上侧卧这类前后 / 上下大面积遮挡才换成上面的相对锚定（in front / behind her / on her back / closer to the viewer），被遮住的人也要写全主导发色、瞳色与服装，不要省略；动作与视角词紧跟人数 tag，两人的衣饰与动作词不混写在同一句。",
  "",
  "其它常用双人互动词：princess_carry（公主抱）、lap_pillow（膝枕）、arm_hugging（挽手）、forehead-to-forehead（额头相抵）、spooning（贴身相拥卧）、interlocked_fingers（十指相扣）、sitting_on_lap（坐腿上）、headpat（摸头）、kabedon（壁咚）、sharing_umbrella（共伞）、looking_at_another（对视）、looking_back（回头）。",
  "常用视角词：from_above（俯视）、from_below（仰视）、from_behind（背影）、from_side（侧视）、three-quarter view（微侧）、portrait（特写）、full_body（全身）、wide_shot（远景）、pov（第一人称）。",
  "",
  "双人推荐调用：draw 传 characters（2 项，[0]=左/左下前/左前景，[1]=右/右上后/右后景）+ layout（left_right / top_bottom / foreground_background）；全双人统一走 RS 交叠框 + delay6 注意力隔离（同/0-LoRA 共享权重）。",
  "四向构图参数（framing / spacing / placement）：默认 normal + together + center 居中互动；景别 framing 支持 normal / wide / very_wide（初次远景用 wide，用户要求再远一点/人更小/风景更大时切 very_wide）；分列两边中间留景传 spacing=apart（placement 保持 center）；整体偏左/偏右且另一侧大景留白必传 placement=left/right（配 framing=wide 或 very_wide）；placement 共 5 档阶梯 left / center_left / center / center_right / right，用户说再靠左/右一点时沿阶梯移一格。",
  "提示词分工：顶层 prompt 写人数（非 2girls 时写如 1girl, 1boy）+ 公共互动与全局朝向 + 大环境（偏置/远景时写清另一侧空旷留白主体，勿写 crowd/pedestrians/centered/symmetrical；very_wide 易默认出背影，正面露脸须把 looking at viewer, front view 或 three-quarter view 写进顶层 prompt，要背影才写 from behind）；各自 description 只写本人外貌（无 LoRA 时）/服饰/神态/简短姿态，不抄背景也不堆砌长段重复互动。",
  "",
  "1-LoRA 三类用法（及 3+ 人 / 风格双人）：",
  "① 角色 LoRA + 普通人：首选 characters[i].character=<key> + layout；若走单管线可传 character=<key>，另一人写与 LoRA 角色反差明确的发色 / 瞳色 / 服装；",
  "② 单 LoRA 多角色：两人共用同一 .safetensors 时可都填各自 character=<key>（后端自动走共享权重 RS 注意力隔离），或任选一人传 character 并将另一人触发词与外观写进其独立整句；",
  "③ 风格 LoRA + 双人：characters 不支持 style，只传 style=<key> 并在 prompt 用 4 段式各自写全角色名与外貌。",
].join("\n");

/** 命中构图主题词（精确 / 归一化）时返回速查手册，否则 null。 */
export function lookupGuide(keyword: string): string | null {
  const key = normalizeKey(keyword);
  return key.length > 0 && GUIDE_TOPIC_SET.has(key) ? COMPOSITION_GUIDE : null;
}

/**
 * [触发词（中文概念 / 英文直译）, 标准 Danbooru tag（表内顺序即优先级，主概念在前）]。
 * 只收动作 / 视角 / 遮挡 / 站位类高频词；服装、表情等走常规词表召回，不在这里堆。
 */
const DANBOORU_ALIASES: readonly (readonly [readonly string[], readonly string[]])[] = [
  // —— 背 / 抱 / 肢体接触 ——
  [["背人", "背着", "背着她", "背人姿势", "piggyback ride", "piggy back", "carry on back", "carrying on back"], ["piggyback"]],
  [["背后抱", "从背后抱", "背后环抱", "后抱", "back hug", "hug behind", "hug from behind", "hug from the back", "hugging from behind"], ["hug_from_behind", "arm_hugging"]],
  [["搂着", "搂住", "搂抱", "搂着她", "arm around", "arms around", "arm around waist", "arm around her"], ["hug", "arm_hugging"]],
  [["拥抱", "抱抱", "相互拥抱", "hug", "hugging", "embrace", "embracing"], ["hug"]],
  [["公主抱"], ["princess_carry"]],
  [["膝枕", "枕膝", "枕在腿上", "lap pillow", "head on lap", "lying on lap"], ["lap_pillow"]],
  [["挽手", "挽着手", "挽胳膊", "挎着胳膊", "arm hug", "arm hugging", "linked arms", "arm in arm"], ["arm_hugging"]],
  [["额头相抵", "额头相碰", "贴额头", "顶额头", "forehead to forehead", "forehead touch"], ["forehead-to-forehead"]],
  [["牵手", "拉手", "手牵手", "牵着手", "holding hands", "hold hands", "hand holding", "held hands"], ["holding_hands", "interlocked_fingers"]],
  [["十指相扣"], ["interlocked_fingers"]],
  [["依偎", "贴贴", "躺在一起", "相拥而卧", "cuddle", "cuddling", "snuggle", "snuggling", "cuddling together"], ["cuddling", "spooning", "lying", "on_side"]],
  [["贴身相拥", "勺子式", "勺子睡", "spooning", "spoon"], ["spooning"]],
  [["亲脸颊", "亲脸", "亲吻", "亲嘴", "亲额头", "kiss", "kissing", "kiss on the cheek"], ["kiss"]],
  [["摸头", "拍头", "headpat", "head pat", "pat head", "patting head"], ["headpat"]],
  [["坐在腿上", "坐腿上", "坐在膝上", "坐到腿上", "sitting on lap", "lap sit"], ["sitting_on_lap"]],
  [["壁咚", "kabedon"], ["kabedon"]],
  [["身高差", "最萌身高差", "height difference", "height gap"], ["height_difference"]],
  [["共伞", "共用雨伞", "一起打伞", "共撑一把伞", "sharing umbrella", "sharing an umbrella", "shared umbrella"], ["umbrella", "sharing_umbrella"]],
  // —— 视角 / 镜头 ——
  [["侧视", "侧视图", "侧面", "侧脸", "side view", "from the side", "profile view", "side angle"], ["from_side", "profile", "on_side"]],
  [["微侧", "四分之三", "3/4", "3/4 view", "three quarter view", "three quarter angle"], ["three-quarter_view", "from_side"]],
  [["俯视", "俯瞰", "俯视角", "俯拍", "from above", "high angle", "high-angle view", "bird's eye view", "top-down view"], ["from_above", "high-angle_view"]],
  [["仰视", "仰拍", "仰视角", "from below", "low angle", "low-angle view", "worm's eye view"], ["from_below", "low-angle_view"]],
  [["背影", "背对镜头", "背对观众", "背面", "from behind", "from the back", "back view", "rear view"], ["from_behind", "back"]],
  [["过肩", "过肩镜头", "越肩", "over the shoulder", "shoulder shot"], ["over-the-shoulder_shot"]],
  [["回头", "回眸", "回首", "looking back", "look back", "looking over shoulder", "glancing back"], ["looking_back", "from_behind"]],
  [["特写", "脸部特写", "面部特写", "closeup", "close up", "face close-up"], ["close-up", "portrait"]],
  [["全身", "全身照", "全身图", "full body", "full body shot", "head-to-toe"], ["full_body"]],
  [["远景", "全景", "wide shot", "wide-angle shot", "very wide shot", "full scene", "long shot"], ["wide_shot", "very_wide_shot"]],
  [["上半身", "半身像", "半身照", "upper body", "half body", "bust shot", "cowboy shot"], ["upper_body", "cowboy_shot"]],
  [["正脸", "正面", "正面视角", "facing viewer", "front view", "facing the viewer", "straight-on"], ["facing_viewer", "straight-on"]],
  [["对视", "对望", "looking at each other", "eye contact", "looking at another", "mutual gaze"], ["looking_at_another"]],
  [["第一人称", "主观视角", "第一人称视角", "pov", "point of view"], ["pov"]],
  [["自拍", "selfie", "self shot", "self portrait"], ["selfie"]],
  [["倾斜构图", "斜角", "斜构图", "dutch angle", "dutch tilt", "canted angle", "diagonal angle"], ["dutch_angle"]],
  [["前景遮挡", "前景虚化", "景深", "depth of field", "blurry foreground", "bokeh", "out-of-focus foreground"], ["depth_of_field", "blurry_foreground"]],
  [["逆光", "backlighting", "backlit", "back lighting", "against the light"], ["backlighting"]],
  [["剪影", "silhouette"], ["silhouette"]],
  // —— 姿势 / 站位 ——
  [["并排", "并肩", "站在一起", "并排站", "standing side by side", "side by side", "standing together", "standing next to each other"], ["standing_side_by_side", "looking_at_another"]],
  [["对坐", "面对面坐", "相对而坐", "坐在对面", "sitting across", "sitting opposite", "sitting facing each other", "sitting across from each other"], ["sitting", "looking_at_another"]],
  [["背靠背", "背对背", "back to back"], ["back-to-back"]],
  [["躺着", "躺在床上", "躺在", "lying down", "lying on bed", "lying in bed", "laying down", "in bed"], ["lying", "on_bed"]],
  [["侧躺", "侧卧", "侧身躺", "lying on side", "lying on her side", "lying on his side", "on her side", "on his side"], ["lying", "on_side", "from_side"]],
  [["趴着", "趴在", "趴下", "趴桌上", "lying on stomach", "face down", "on stomach", "prone", "lying face down"], ["on_stomach", "lying"]],
  [["仰面", "仰躺", "仰面躺着", "lying on back", "face up", "on back", "supine", "lying face up"], ["on_back", "lying"]],
  [["坐着", "坐下", "坐姿", "sitting down", "seated", "sitting"], ["sitting"]],
  [["站着", "站立", "站姿", "standing up", "standing"], ["standing"]],
  [["蹲下", "蹲着", "蹲姿", "squatting", "crouching down", "crouched"], ["squatting"]],
];

/** 中文键（含 CJK 统一表意文字）才允许子串命中。 */
const CJK_RE = /[\u3400-\u9fff]/;

const ALIASES_BY_KEY = new Map<string, readonly string[]>();
const ALIASES_CJK: { key: string; tags: readonly string[] }[] = [];
for (const [keys, tags] of DANBOORU_ALIASES) {
  for (const raw of keys) {
    const key = normalizeKey(raw);
    if (ALIASES_BY_KEY.has(key)) throw new Error(`danbooru 别名表触发词重复：${raw}`);
    ALIASES_BY_KEY.set(key, tags);
    if (CJK_RE.test(key)) ALIASES_CJK.push({ key, tags });
  }
}

/**
 * 关键词 → 标准 Danbooru tag 候选（可能不在 CSV 里，由调用方精确比对）。
 * 精确命中的排最前，中文子串命中按表内顺序追加，去重；无命中返回空数组。
 */
export function expandDanbooruAliases(keyword: string): readonly string[] {
  const key = normalizeKey(keyword);
  if (key.length === 0) return [];
  const out: string[] = [];
  const add = (tags: readonly string[]): void => {
    for (const tag of tags) if (!out.includes(tag)) out.push(tag);
  };
  const exact = ALIASES_BY_KEY.get(key);
  if (exact !== undefined) add(exact);
  if (CJK_RE.test(key)) {
    for (const item of ALIASES_CJK) {
      if (item.key !== key && key.includes(item.key)) add(item.tags);
    }
  }
  return out;
}
