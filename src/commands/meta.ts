/**
 * /meta 机械命令（仅主人，闸前纯本地提取 PNG 正向 prompt，不进云端主模型、零 base64 注入）。
 *
 * 从 src/app/runtime.ts 原样迁出：识别与提取都在这里，runtime.ts 只负责权限闸与经 outbox 发回执。
 * IMAGE_REF_PATTERN 自带独立常量，不从 runtime.ts 导入（runtime.ts 依赖本模块，反向引用会成环）。
 */
import { resolve } from "node:path";
import { formatPngMetadata, readLookImage, splitOutboundText } from "../tools/look/tool.ts";

/** 入站文本里 inline 图引用的机械模式（与 round-images.ts / runtime.ts 的同名常量同式）。 */
export const IMAGE_REF_PATTERN = /\[图片 (inbound\/[^\]\s]+)\]/g;

/** 单张图读取上限（/meta 只读 tEXt 元数据，与 look 工具的 pngOnly 读取同一上限）。 */
const META_MAX_BYTES = 25 * 1024 * 1024;

/**
 * 是否为 /meta 命令：先剥掉 `[图片 xxx]` 占位符（发 PNG 图时附带 /meta 的形态），剩余正文恰为 /meta 才算。
 * 大小写不敏感；`/meta foo` 这类带额外正文的不算。
 */
export function isMetaCommand(rawText: string): boolean {
  return /^\/meta$/i.test(rawText.replace(/\[图片\s+[^\]]+\]/g, "").trim());
}

/**
 * 装配 /meta 的回执条目：引用图优先，其次正文里的 `[图片 inbound/...]` 占位符；都没有 → 用法文案。
 * 读图 / 解析失败不抛出，错误文案原样作为回执（fence 错误已含 ref）。
 */
export function extractMetaReplyItems(input: {
  text: string;
  quotedImages?: readonly string[];
  mediaRoot: string;
  messages: Record<string, string>;
}): string[] {
  const { text, quotedImages, mediaRoot, messages } = input;
  const refs: string[] = [];
  for (const ref of quotedImages ?? []) {
    if (ref && !refs.includes(ref)) refs.push(ref);
  }
  if (refs.length === 0) {
    for (const match of text.matchAll(IMAGE_REF_PATTERN)) {
      const ref = match[1] ?? "";
      if (ref && !refs.includes(ref)) refs.push(ref);
    }
  }
  if (refs.length === 0) {
    return [messages["cmd_meta_usage"] ?? "请引用一张 PNG 图片发 /meta"];
  }
  const targetRef = refs[0]!;
  const root = resolve(mediaRoot);
  const full = resolve(root, targetRef);
  try {
    const { bytes } = readLookImage(root, full, targetRef, META_MAX_BYTES, messages, true);
    const extracted = formatPngMetadata(
      bytes,
      targetRef,
      messages["look_metadata_empty"] ?? "这张 PNG 没有可读的正向 prompt",
      messages["look_metadata_invalid"] ?? "这不是可解析的 PNG 文件",
    );
    return splitOutboundText(extracted);
  } catch (err) {
    return [err instanceof Error ? err.message : (messages["look_metadata_invalid"] ?? "无法解析 PNG")];
  }
}
