/**
 * 静态图规格常量与等比缩放规划（零 I/O 纯函数）。
 *
 * 从 image-ops.ts 抽出：规格常量与缩放规划是 macOS sips、Linux sharp worker 与单测的
 * 唯一事实源，两个后端不许各写一份；单独成模块后 image-ops.ts 只保留 I/O 门面。
 */

/** 与 shrink-image.ts、image-worker.ts 共用同一套规格常量，两个后端不许各写一份。 */
export const IMAGE_SPEC = {
  /** 是否触发缩放的长边边界（px）：≤1280 不缩放（且严禁放大）。 */
  triggerLongSide: 1280,
  /** 长宽比阈值：L/S > 2.5 判为长图/宽图。 */
  longAspectThreshold: 2.5,
  /** 常规图（L/S ≤ 2.5）像素预算（~1.64MP）。 */
  normalPixelBudget: 1280 * 1280,
  /** 常规图短边上限（px）。 */
  normalShortSideCap: 1280,
  /** 常规图长边上限（px）。 */
  normalLongSideCap: 2048,
  /** 长图/宽图（L/S > 2.5）像素预算（~2.6MP）。 */
  longPixelBudget: 2_600_000,
  /** 长图/宽图短边上限（px）。 */
  longShortSideCap: 960,
  /** 长图/宽图单边硬上限（px），防恶意超大图爆破。 */
  longSideHardCap: 4096,
  /** 统一高质量 JPEG 编码画质。 */
  quality: 88,
  /** 输入防炸弹：总像素上限（100MP）。 */
  maxInputPixels: 100_000_000,
  /** 输入防炸弹：单边像素上限（32768px）。 */
  maxInputSide: 32768,
  /** draw ref 初图归一化常量（保持不变）。 */
  initMaxSide: 1216,
  initPixelBudget: 832 * 1216,
  /** `/avscan` 截图搜番上传图：最长边上限（px，fit inside、严禁放大），与 avscan.cc 前端同款。 */
  avscanMaxSide: 1024,
  /** `/avscan` 上传图 JPEG 画质（avscan.cc 前端同款 85）。 */
  avscanQuality: 85,
  /** inline 预览档：触发缩放的长边边界（px，≤768 不缩放、严禁放大）。 */
  inlineTriggerLongSide: 768,
  /** inline 常规图（L/S ≤ 2.5）像素预算（768×768）。 */
  inlineNormalPixelBudget: 768 * 768,
  /** inline 常规图短边上限（px）。 */
  inlineNormalShortSideCap: 768,
  /** inline 常规图长边上限（px）。 */
  inlineNormalLongSideCap: 768,
  /** inline 长图/宽图（L/S > 2.5）像素预算（768×1536）。 */
  inlineLongPixelBudget: 768 * 1536,
  /** inline 长图/宽图短边上限（px）。 */
  inlineLongShortSideCap: 512,
  /** inline 长图/宽图单边硬上限（px）。 */
  inlineLongSideHardCap: 2048,
} as const;

export interface StaticImageScalePlan {
  resize: boolean;
  width: number;
  height: number;
  scale: number;
}

/** 静态图缩放档位：`detail` = look / meme_import 等高清档（缺省，向后兼容）；`inline` = 主鱼内联预览 768 档。 */
export type StaticImageTier = "detail" | "inline";

/**
 * 静态图等比缩放规划（macOS sips、Linux sharp worker 与单测唯一事实源）。
 * `tier` 缺省为 `"detail"`，look / meme_import / worker 既有行为 100% 兼容；
 * `"inline"` 走 768 预览档（主鱼内联压缩图，控制视觉 token）。
 * - 长边 ≤ 触发边界：不缩放（resize: false，严禁放大）；
 * - 长边 > 触发边界：按常规图 / 长图两档像素预算与短长边上限取 min(1, sArea, sShort, sLong) 等比缩小。
 */
export function planStaticImageScale(
  width: number,
  height: number,
  tier: StaticImageTier = "detail",
): StaticImageScalePlan {
  const inline = tier === "inline";
  const triggerLongSide = inline ? IMAGE_SPEC.inlineTriggerLongSide : IMAGE_SPEC.triggerLongSide;
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  if (long <= triggerLongSide) {
    return { resize: false, width, height, scale: 1 };
  }
  const isLong = short > 0 && long / short > IMAGE_SPEC.longAspectThreshold;
  const pixelBudget = isLong
    ? (inline ? IMAGE_SPEC.inlineLongPixelBudget : IMAGE_SPEC.longPixelBudget)
    : (inline ? IMAGE_SPEC.inlineNormalPixelBudget : IMAGE_SPEC.normalPixelBudget);
  const shortCap = isLong
    ? (inline ? IMAGE_SPEC.inlineLongShortSideCap : IMAGE_SPEC.longShortSideCap)
    : (inline ? IMAGE_SPEC.inlineNormalShortSideCap : IMAGE_SPEC.normalShortSideCap);
  const longCap = isLong
    ? (inline ? IMAGE_SPEC.inlineLongSideHardCap : IMAGE_SPEC.longSideHardCap)
    : (inline ? IMAGE_SPEC.inlineNormalLongSideCap : IMAGE_SPEC.normalLongSideCap);

  const sArea = Math.sqrt(pixelBudget / (width * height));
  const sShort = short > 0 ? shortCap / short : 1;
  const sLong = longCap / long;
  const scale = Math.min(1, sArea, sShort, sLong);
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  if (targetWidth >= width && targetHeight >= height) {
    return { resize: false, width, height, scale: 1 };
  }
  return { resize: true, width: targetWidth, height: targetHeight, scale };
}
