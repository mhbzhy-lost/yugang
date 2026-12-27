/**
 * 角色卡与风格锚点资产加载、磁盘安全校验及轻 LoRA 去重解析。
 */
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative } from "node:path";
import { DRAW_CARDS_ROOT } from "../../paths.ts";
import { renderPromptMessage, requireMessage } from "../../prompt/index.ts";
import {
  CHARACTERS,
  DEFAULT_CARD_LORA_WEIGHT,
  MAX_CARD_LORA_WEIGHT,
  MIN_CARD_LORA_WEIGHT,
  resolveEntryLora,
  type CharacterEntry,
} from "../characters.ts";
import type { DrawLoraRef } from "./backends/types.ts";

export const MAX_CARD_CHARACTERS = 3;
export const REQUIRED_STYLE_ANCHORS = ["01", "02", "03"] as const;
const MAX_STATIC_CARD_BYTES = 15 * 1024 * 1024;
const SAFE_CARD_FILE_RE = /^[a-z0-9][a-z0-9_-]*\.(?:png|jpg|jpeg)$/;
const IMAGE_CANDIDATE_EXTS = [".jpg", ".jpeg", ".png"] as const;
const ANIMA_WAN_TARGET = { backendId: "anima3.8b-wan", loraFamily: "anima" } as const;

/** 角色卡 / 风格锚点磁盘资产校验或读取失败（宿主资产故障，不得退化为参数自纠）。 */
export class CardAssetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardAssetError";
  }
}

export interface DiskAsset {
  readonly id: string;
  readonly absPath: string;
  readonly ext: "png" | "jpg";
  readonly sha256: string;
  readonly bytes: Buffer;
}

export interface AvailableCardEntry {
  readonly entry: CharacterEntry;
  readonly cardPath: string;
  readonly cardExt: "png" | "jpg";
}

export interface AvailableCardCatalog {
  readonly ready: boolean;
  readonly cards: readonly AvailableCardEntry[];
  readonly byKey: ReadonlyMap<string, AvailableCardEntry>;
  readonly styleAnchors: readonly { readonly id: string; readonly absPath: string; readonly ext: "png" | "jpg" }[];
}

export interface ResolvedCardBundle {
  readonly keys: readonly string[];
  readonly characterAssets: readonly DiskAsset[];
  readonly styleAssets: readonly DiskAsset[];
  readonly cardLoras: readonly DrawLoraRef[];
  readonly cardV8Tags: readonly string[];
}

function normalizeImageExt(filename: string): "png" | "jpg" | undefined {
  const lower = extname(filename).toLowerCase();
  if (lower === ".png") return "png";
  if (lower === ".jpg" || lower === ".jpeg") return "jpg";
  return undefined;
}

function isInsideRealDir(realDir: string, realFile: string): boolean {
  const rel = relative(realDir, realFile);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveRealSubdir(root: string, sub: string): string | undefined {
  const candidate = join(root, sub);
  try {
    const st = lstatSync(candidate);
    if (!st.isDirectory()) return undefined;
    return realpathSync(candidate);
  } catch {
    return undefined;
  }
}

function probeSafeFile(
  realDir: string,
  filename: string,
): { readonly absPath: string; readonly ext: "png" | "jpg" } | undefined {
  const ext = normalizeImageExt(filename);
  if (!ext) return undefined;
  const candidate = join(realDir, filename);
  try {
    const st = lstatSync(candidate);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_STATIC_CARD_BYTES) return undefined;
    const realFile = realpathSync(candidate);
    if (!isInsideRealDir(realDir, realFile)) return undefined;
    const header = Buffer.alloc(8);
    const fd = openSync(realFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, header, 0, 8, 0);
    } finally {
      closeSync(fd);
    }
    if (!hasValidImageMagic(header.subarray(0, bytesRead), ext)) return undefined;
    return { absPath: realFile, ext };
  } catch {
    return undefined;
  }
}

function hasValidImageMagic(buf: Buffer, ext: "png" | "jpg"): boolean {
  if (ext === "png") {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function readVerifiedAsset(id: string, absPath: string, ext: "png" | "jpg"): DiskAsset {
  const expectedDir = dirname(absPath);
  let realFile: string;
  try {
    const st = lstatSync(absPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_STATIC_CARD_BYTES) {
      throw new CardAssetError(renderPromptMessage(undefined, "card_asset_unavailable", { id }));
    }
    realFile = realpathSync(absPath);
  } catch (err) {
    if (err instanceof CardAssetError) throw err;
    throw new CardAssetError(renderPromptMessage(undefined, "card_asset_read_failed", { id }));
  }
  if (!isInsideRealDir(expectedDir, realFile) || realFile !== absPath) {
    throw new CardAssetError(renderPromptMessage(undefined, "card_asset_path_invalid", { id }));
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(realFile);
  } catch {
    throw new CardAssetError(renderPromptMessage(undefined, "card_asset_read_failed2", { id }));
  }
  if (bytes.length === 0 || bytes.length > MAX_STATIC_CARD_BYTES) {
    throw new CardAssetError(renderPromptMessage(undefined, "card_asset_size_invalid", { id }));
  }
  if (!hasValidImageMagic(bytes, ext)) {
    throw new CardAssetError(renderPromptMessage(undefined, "card_asset_format_invalid", { ext: ext.toUpperCase(), id }));
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { id, absPath: realFile, ext, sha256, bytes };
}

/** 扫描磁盘真实落盘的角色卡与 3 张风格锚点；任意缺失时优雅降级返回 ready=false。 */
export function loadAvailableCharacterCards(
  cardsRoot: string = DRAW_CARDS_ROOT,
  entries: readonly CharacterEntry[] = CHARACTERS,
): AvailableCardCatalog {
  const charsDir = resolveRealSubdir(cardsRoot, "characters");
  const stylesDir = resolveRealSubdir(cardsRoot, "style-anchors");

  const styleAnchors: { readonly id: string; readonly absPath: string; readonly ext: "png" | "jpg" }[] = [];
  if (stylesDir) {
    for (const id of REQUIRED_STYLE_ANCHORS) {
      for (const extSuffix of IMAGE_CANDIDATE_EXTS) {
        const found = probeSafeFile(stylesDir, `${id}${extSuffix}`);
        if (found) {
          styleAnchors.push({ id, absPath: found.absPath, ext: found.ext });
          break;
        }
      }
    }
  }

  const cards: AvailableCardEntry[] = [];
  const byKey = new Map<string, AvailableCardEntry>();
  if (charsDir) {
    for (const entry of entries) {
      if (entry.group === "style") continue;
      if (byKey.has(entry.key)) continue;
      let found: { readonly absPath: string; readonly ext: "png" | "jpg" } | undefined;
      if (entry.card) {
        if (!SAFE_CARD_FILE_RE.test(entry.card)) continue;
        found = probeSafeFile(charsDir, entry.card);
      } else {
        for (const extSuffix of IMAGE_CANDIDATE_EXTS) {
          const candidate = `${entry.key}${extSuffix}`;
          if (!SAFE_CARD_FILE_RE.test(candidate)) continue;
          found = probeSafeFile(charsDir, candidate);
          if (found) break;
        }
      }
      if (!found) continue;
      const item: AvailableCardEntry = { entry, cardPath: found.absPath, cardExt: found.ext };
      cards.push(item);
      byKey.set(entry.key, item);
    }
  }

  const ready = styleAnchors.length === REQUIRED_STYLE_ANCHORS.length && cards.length > 0;
  return { ready, cards, byKey, styleAnchors };
}

/** 渲染给云端画师（agents/draw）的静态角色卡目录文本；未就绪时明确提示未配置。 */
export function formatCardCatalogForDrawer(
  catalog: AvailableCardCatalog,
  options: { readonly messages?: Readonly<Record<string, string>>; readonly promptRoot?: string } = {},
): string {
  const { messages, promptRoot } = options;
  if (!catalog.ready || catalog.cards.length === 0) {
    return requireMessage(messages, "draw_card_catalog_empty", promptRoot);
  }
  const lines = [requireMessage(messages, "draw_card_catalog_intro", promptRoot)];
  for (const { entry } of catalog.cards) {
    const summary = entry.cardSummary?.trim() || entry.inject;
    lines.push(renderPromptMessage(messages, "draw_card_catalog_entry", { key: entry.key, name: entry.name, summary }, promptRoot));
  }
  return lines.join("\n");
}

/** 校验并读取指定角色卡与全部风格锚点字节，同时合并去重轻抛光 LoRA 与精选 V8 tag。 */
export function resolveCardBundle(
  keys: readonly string[],
  catalog: AvailableCardCatalog,
  messages?: Readonly<Record<string, string>>,
): ResolvedCardBundle {
  if (!catalog.ready || catalog.styleAnchors.length !== REQUIRED_STYLE_ANCHORS.length) {
    throw new Error(requireMessage(messages, "draw_card_bundle_unready"));
  }
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error(requireMessage(messages, "draw_card_bundle_min"));
  }
  if (keys.length > MAX_CARD_CHARACTERS) {
    throw new Error(renderPromptMessage(messages, "draw_card_bundle_max", { count: String(keys.length) }));
  }

  const seen = new Set<string>();
  const resolvedEntries: AvailableCardEntry[] = [];
  for (const rawKey of keys) {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key) throw new Error(requireMessage(messages, "draw_card_bundle_empty_key"));
    if (seen.has(key)) throw new Error(renderPromptMessage(messages, "draw_card_bundle_duplicate_key", { key }));
    seen.add(key);
    const hit = catalog.byKey.get(key);
    if (!hit) throw new Error(renderPromptMessage(messages, "draw_card_bundle_unknown_key", { key }));
    resolvedEntries.push(hit);
  }

  const characterAssets = resolvedEntries.map(({ entry, cardPath, cardExt }) =>
    readVerifiedAsset(entry.key, cardPath, cardExt),
  );
  const styleAssets = catalog.styleAnchors.map(({ id, absPath, ext }) =>
    readVerifiedAsset(id, absPath, ext),
  );

  const loraWeights = new Map<string, number>();
  const cardV8Tags: string[] = [];
  for (const { entry } of resolvedEntries) {
    const tags = entry.cardV8Tags?.trim() || entry.inject.trim();
    if (tags) cardV8Tags.push(tags);

    const effectiveWeight = entry.cardLoraWeight ?? DEFAULT_CARD_LORA_WEIGHT;
    if (effectiveWeight === 0) continue;
    if (
      !Number.isFinite(effectiveWeight) ||
      effectiveWeight < MIN_CARD_LORA_WEIGHT ||
      effectiveWeight > MAX_CARD_LORA_WEIGHT
    ) {
      throw new Error(renderPromptMessage(undefined, "card_lora_weight_invalid", { key: entry.key, weight: String(effectiveWeight) }));
    }

    const lora = resolveEntryLora(entry, ANIMA_WAN_TARGET);
    if (!lora) continue;
    const prev = loraWeights.get(lora.file);
    if (prev === undefined || effectiveWeight > prev) {
      loraWeights.set(lora.file, effectiveWeight);
    }
  }

  const cardLoras: DrawLoraRef[] = Array.from(loraWeights.entries(), ([file, weight]) => ({ file, weight }));
  return {
    keys: resolvedEntries.map(({ entry }) => entry.key),
    characterAssets,
    styleAssets,
    cardLoras,
    cardV8Tags,
  };
}
