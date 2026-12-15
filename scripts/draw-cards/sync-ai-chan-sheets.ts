/**
 * 从 lmy414/ai-chan-sheets 本地克隆目录自动裁切去框去字三视图，生成纯白 16:9（1600×900）角色卡 JPEG。
 *
 * 用法：
 *   node scripts/draw-cards/sync-ai-chan-sheets.ts --source /path/to/ai-chan-sheets [--only deepseek,claude] [--dry-run]
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { DRAW_CARDS_ROOT } from "../../src/paths.ts";
import { listCharacters } from "../../src/tools/characters.ts";

const CANVAS_WIDTH = 1600;
const CANVAS_HEIGHT = 900;
const JPEG_QUALITY = 92;
const MARGIN_X = 36;
const MARGIN_Y = 30;
const COL_GAP = 24;
const WHITE_THRESHOLD = 244;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface Segment {
  readonly start: number;
  readonly end: number;
}

interface CliOptions {
  readonly sourceDir: string;
  readonly only?: ReadonlySet<string>;
  readonly dryRun: boolean;
  readonly help: boolean;
}

function parseCli(argv: readonly string[]): CliOptions {
  let sourceDir = "";
  let only: Set<string> | undefined;
  let dryRun = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--source" || arg === "-s") {
      sourceDir = argv[++i] ?? "";
      continue;
    }
    if (arg === "--only") {
      const raw = argv[++i] ?? "";
      only = new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return { sourceDir, ...(only ? { only } : {}), dryRun, help };
}

function walkImages(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkImages(full));
    } else if (entry.isFile() && IMAGE_EXTS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out.sort();
}

export function findSourceForKey(
  files: readonly string[],
  sourceRoot: string,
  key: string,
  aliases: readonly string[] = [],
): string | undefined {
  const needles = [key, ...aliases]
    .map((s) => s.toLowerCase().replace(/[\s_-]+/g, ""))
    .filter((s) => s.length >= 2);

  for (const file of files) {
    const stem = basename(file, extname(file)).toLowerCase().replace(/[\s_-]+/g, "");
    if (needles.some((n) => stem === n)) return file;
  }
  for (const file of files) {
    const rel = relative(sourceRoot, file);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    const hay = rel.toLowerCase().replace(/[\s_-]+/g, "");
    if (needles.some((n) => hay.includes(n))) return file;
  }
  return undefined;
}

export function assertJpegCardFilename(card: string): void {
  const ext = extname(card).toLowerCase();
  if (ext !== ".jpg" && ext !== ".jpeg") {
    throw new Error(`角色卡目标文件 ${card} 非 .jpg/.jpeg 后缀，拒绝写入 JPEG 字节`);
  }
}

function findIntervals(flags: readonly boolean[], minGap: number): Segment[] {
  const raw: Segment[] = [];
  let start = -1;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i]) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      raw.push({ start, end: i });
      start = -1;
    }
  }
  if (start >= 0) raw.push({ start, end: flags.length });
  if (raw.length <= 1) return raw;

  const merged: Segment[] = [raw[0]!];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = raw[i]!;
    if (cur.start - prev.end <= minGap) {
      merged[merged.length - 1] = { start: prev.start, end: cur.end };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function isNonWhite(rgb: Buffer, offset: number): boolean {
  return rgb[offset]! < WHITE_THRESHOLD || rgb[offset + 1]! < WHITE_THRESHOLD || rgb[offset + 2]! < WHITE_THRESHOLD;
}

/**
 * 检测三视图中 3 个主人物立绘面板边界：
 *  1) 忽略上下 3% 外框线区域；
 *  2) 按列统计非白像素，合并小间隙后取最宽的 3 个竖条区间（对应正面 / 侧面 / 背面）；
 *  3) 对每个区间内部做行投影，丢弃孤立的文字标签小段（如「正面/左侧/背面/像素」），保留主立绘高度段。
 */
export function detectThreeViewBoxes(rgb: Buffer, width: number, height: number): Box[] {
  const yPad = Math.max(2, Math.floor(height * 0.03));
  const xPad = Math.max(2, Math.floor(width * 0.015));
  const scanH = Math.max(1, height - yPad * 2);

  const colActive = new Array<boolean>(width).fill(false);
  for (let x = xPad; x < width - xPad; x++) {
    let hits = 0;
    for (let y = yPad; y < height - yPad; y++) {
      const idx = (y * width + x) * 3;
      if (isNonWhite(rgb, idx)) hits++;
    }
    if (hits >= Math.max(4, Math.floor(scanH * 0.02))) {
      colActive[x] = true;
    }
  }

  const colSegments = findIntervals(colActive, Math.max(4, Math.floor(width * 0.01)))
    .filter((seg) => seg.end - seg.start >= Math.max(24, Math.floor(width * 0.04)));

  const topThreeCols = [...colSegments]
    .sort((a, b) => (b.end - b.start) - (a.end - a.start))
    .slice(0, 3)
    .sort((a, b) => a.start - b.start);

  const panelCols = topThreeCols.length === 3
    ? topThreeCols
    : [{ start: xPad, end: width - xPad }];

  const boxes: Box[] = [];
  for (const col of panelCols) {
    const colW = col.end - col.start;
    const rowActive = new Array<boolean>(height).fill(false);
    for (let y = yPad; y < height - yPad; y++) {
      let hits = 0;
      for (let x = col.start; x < col.end; x++) {
        const idx = (y * width + x) * 3;
        if (isNonWhite(rgb, idx)) hits++;
      }
      if (hits >= Math.max(2, Math.floor(colW * 0.015))) {
        rowActive[y] = true;
      }
    }
    const rowSegments = findIntervals(rowActive, Math.max(4, Math.floor(height * 0.015)))
      .filter((seg) => seg.end - seg.start >= Math.max(16, Math.floor(height * 0.04)));
    const mainRow = rowSegments.sort((a, b) => (b.end - b.start) - (a.end - a.start))[0]
      ?? { start: yPad, end: height - yPad };
    boxes.push({
      left: col.start,
      top: mainRow.start,
      width: Math.max(1, col.end - col.start),
      height: Math.max(1, mainRow.end - mainRow.start),
    });
  }
  return boxes;
}

async function buildCardJpeg(sourcePath: string): Promise<{ buffer: Buffer; panels: number }> {
  const { data, info } = await sharp(sourcePath)
    .rotate()
    .flatten({ background: "#ffffff" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const boxes = detectThreeViewBoxes(data, info.width, info.height);
  const count = boxes.length;
  const usableW = CANVAS_WIDTH - MARGIN_X * 2 - COL_GAP * (count - 1);
  const slotW = Math.floor(usableW / count);
  const slotH = CANVAS_HEIGHT - MARGIN_Y * 2;

  const composites: sharp.OverlayOptions[] = [];
  for (let i = 0; i < count; i++) {
    const rawBox = boxes[i]!;
    const leftBound = Math.max(0, Math.min(info.width - 1, rawBox.left));
    const topBound = Math.max(0, Math.min(info.height - 1, rawBox.top));
    const box: Box = {
      left: leftBound,
      top: topBound,
      width: Math.max(1, Math.min(info.width - leftBound, rawBox.width)),
      height: Math.max(1, Math.min(info.height - topBound, rawBox.height)),
    };

    const panelPng = await sharp(data, {
      raw: { width: info.width, height: info.height, channels: info.channels },
    })
      .extract(box)
      .png()
      .toBuffer();

    let trimmedBuf = panelPng;
    try {
      const candidate = await sharp(panelPng)
        .trim({ background: "#ffffff", threshold: 12 })
        .png()
        .toBuffer();
      if (candidate.length > 0) trimmedBuf = candidate;
    } catch {
      // 单色块或无需裁边时直接沿用原面板
    }

    const resized = await sharp(trimmedBuf)
      .resize({
        width: slotW,
        height: slotH,
        fit: "inside",
        background: "#ffffff",
      })
      .toBuffer({ resolveWithObject: true });

    const left = MARGIN_X + i * (slotW + COL_GAP) + Math.floor((slotW - resized.info.width) / 2);
    const top = MARGIN_Y + Math.floor((slotH - resized.info.height) / 2);
    composites.push({ input: resized.data, left, top });
  }

  const buffer = await sharp({
    create: {
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      channels: 3,
      background: "#ffffff",
    },
  })
    .composite(composites)
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();

  return { buffer, panels: count };
}

function writeAtomic(targetPath: string, data: Buffer): void {
  const dir = resolve(targetPath, "..");
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${basename(targetPath)}.${process.pid}.${Date.now()}`);
  writeFileSync(tmpPath, data);
  renameSync(tmpPath, targetPath);
}

async function main(): Promise<void> {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "用法: node scripts/draw-cards/sync-ai-chan-sheets.ts --source <ai-chan-sheets-dir> [--only deepseek,claude] [--dry-run]",
    );
    return;
  }
  if (!opts.sourceDir) {
    throw new Error("缺少必填参数 --source <ai-chan-sheets 本地目录>");
  }
  const sourceRoot = resolve(opts.sourceDir);
  if (!existsSync(sourceRoot) || !statSync(sourceRoot).isDirectory()) {
    throw new Error(`源目录不存在或不是目录：${sourceRoot}`);
  }

  const allFiles = walkImages(sourceRoot);
  if (allFiles.length === 0) {
    throw new Error(`源目录下未找到任何图片文件：${sourceRoot}`);
  }

  const outDir = join(DRAW_CARDS_ROOT, "characters");
  const targets = listCharacters("aigirls").filter(
    (entry) => entry.card && (!opts.only || opts.only.has(entry.key)),
  );
  if (targets.length === 0) {
    throw new Error("没有匹配到可同步的 AI 娘角色卡条目");
  }

  let synced = 0;
  for (const entry of targets) {
    assertJpegCardFilename(entry.card!);
    const src = findSourceForKey(allFiles, sourceRoot, entry.key, entry.match);
    if (!src) {
      console.warn(`[sync-ai-chan-sheets] 未找到 ${entry.key}（${entry.name}）的原图，跳过`);
      continue;
    }
    const dest = join(outDir, entry.card!);
    const { buffer, panels } = await buildCardJpeg(src);
    if (opts.dryRun) {
      console.log(`[dry-run] ${entry.key}: ${src} -> ${dest} (${panels} panels, ${buffer.length} bytes)`);
    } else {
      writeAtomic(dest, buffer);
      console.log(`[synced] ${entry.key}: ${dest} (${panels} panels, ${buffer.length} bytes)`);
    }
    synced += 1;
  }
  console.log(`完成：处理 ${synced}/${targets.length} 张角色卡，目标目录 ${outDir}`);
}

const isCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isCliEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
