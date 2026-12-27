/**
 * tags 工具的作画数据表：Anima 双人 / 遮挡构图速查。
 *
 * 主题词表是纯数据；速查手册正文唯一来自 prompt/guides/draw-composition.md：
 * - lookupGuide(keyword, promptRoot?)：命中「双人 / 多人 / 互动 / 遮挡 / 视角 / 构图 / 姿势 / pose / camera」等构图
 *   主题词时返回速查手册。只做精确或归一化匹配（不做子串 / 模糊），主题词表与角色 / 风格词表的
 *   key、match 别名零交集；调用方必须先查角色 / 风格 LoRA 条目（findCharacter）再查这里，绝不误拦。
 *
 * 这里只有主题词数据，不含手册正文、人格与运行时协议。
 */

import { loadPromptText } from "../../prompt/index.ts";

const COMPOSITION_GUIDE_PATH = "guides/draw-composition.md";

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

/** 命中构图主题词（精确 / 归一化）时返回速查手册，否则 null。 */
export function lookupGuide(keyword: string, promptRoot?: string): string | null {
  const key = normalizeKey(keyword);
  return key.length > 0 && GUIDE_TOPIC_SET.has(key) ? loadPromptText(COMPOSITION_GUIDE_PATH, promptRoot) : null;
}
