/**
 * tags 工具的作画数据表：Anima 双人 / 遮挡构图速查。
 *
 * 纯数据 + 纯函数，零外部依赖（不读文件、不读 prompts、不做 IO）：
 * - lookupGuide(keyword)：命中「双人 / 多人 / 互动 / 遮挡 / 视角 / 构图 / 姿势 / pose / camera」等构图
 *   主题词时返回速查手册。只做精确或归一化匹配（不做子串 / 模糊），主题词表与角色 / 风格词表的
 *   key、match 别名零交集；调用方必须先查角色 / 风格 LoRA 条目（findCharacter）再查这里，绝不误拦。
 *
 * 这里只有作画数据与英文锚定句式（与 characters.ts + tags/*.json 同类），不含人格与运行时协议。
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
  "双人用法：画师 draw 的 layout_prompt 与 prompt 里用上面的英文锚定句式给每人落位，写清两人各自是谁（角色 key 经 character / characters 传入，发色瞳色 / 服装照常写）、相对位置（左右并排、上下、前后景）、整体靠左靠右留大景、远景还是近景、两人是否分列两边中间留景；本地 /draw 双人模式把这些落成 layout（left_right / top_bottom / foreground_background）、framing（wide / very_wide）、spacing（apart）、placement（left / center / right 五档落位）。",
  "构图怎么说：默认居中近景互动；群友说「远景 / 大景」→ wide shot，「超远景 / 人更小风景更大」→ 更大的大景（very_wide 级）；「两人分列两边，中间留景」→ 两人分立左右两侧、中间留景（apart）；整体偏左 / 偏右且另一侧大景留白 → 画面整体靠左（或靠右），另一侧空旷留白必须明写；群友说再靠左 / 右一点就照做。",
  "提示词分工：公共的互动动作、朝向和大环境属于整体画面（偏置 / 远景时要说明另一侧空旷留白的是什么，不要人群 / 行人 / 居中对称；超远景易默认出背影，要正面露脸得写 looking at viewer / facing viewer，要背影才写 from behind）；各自的外貌 / 服饰 / 神态 / 简短姿态只属于各自那个人，layout_prompt 与 prompt 双轨保持一致，不抄背景也不堆砌长段重复互动。",
  "",
  "1-LoRA 三类用法（及 3+ 人 / 风格双人）：",
  "① 角色 LoRA + 普通人：有 LoRA 的那位经 character / characters 传入 key，另一人在 layout_prompt / prompt 里写与 LoRA 角色反差明确的发色 / 瞳色 / 服装；",
  "② 单 LoRA 多角色：两人共用同一 .safetensors 时，本地 /draw 双人模式把两人写进同一 characters（后端自动走共享权重 RS 注意力隔离）；画师 draw 没有双人 RS 管线，改用英文外貌 tag 把两人分别写清；",
  "③ 风格 LoRA + 双人：本地 /draw 双人模式不传 style（双人管线不吃风格）；画师 draw 没有 style 参数，把风格特征写进画面描述。",
].join("\n");

/** 命中构图主题词（精确 / 归一化）时返回速查手册，否则 null。 */
export function lookupGuide(keyword: string): string | null {
  const key = normalizeKey(keyword);
  return key.length > 0 && GUIDE_TOPIC_SET.has(key) ? COMPOSITION_GUIDE : null;
}
