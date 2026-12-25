import { parseSessionKey } from "./session_key.ts";

export const DRAW_STATUS_MESSAGES = {
  usage:
    "用法：/draw <自然语言描述>（本地无审查 Anima 直出，支持多轮增量精调）；发 /draw reset（或 /draw 重置 / /draw 新图）可清空本会话上下文。",
  reset: "已清空本会话的 /draw 画图上下文，下一条将从全新画面开始。",
  disabled: "本地画图总开关已关闭，暂不可用。",
  unconfigured:
    "未配置本地画图服务（需在 .env 配置合法的 127.0.0.1 COMFYUI_URL 与 LOCAL_DRAW_LLM_URL）。",
  busy: "当前已有画图任务进行中，请稍后再试。",
  llm_unreachable: "本地画图模型服务不可达，请检查 llama-server 与本机隧道状态。",
  llm_timeout: "本地画图模型响应超时，请稍后重试。",
  invalid_params: "本地画图模型未能生成合法的 Anima 画图参数，请换种描述或 /draw reset 后重试。",
  comfy_failed: "本地 ComfyUI 出图失败，请查看鱼日志排查。",
  direct_usage:
    "用法：/draw-direct [角色/服装/画风/比例/底模/快速/高清 等中文参数，可选] pos: <英文正向提示词> [neg: <英文负向提示词>]；提示词由你直给、本地模型只挑参数，pos: 必填，neg: 可选，支持中英文冒号与多行。",
} as const;

export type DrawStatusCode = keyof typeof DRAW_STATUS_MESSAGES;
export const DRAW_MESSAGES = {
  ...DRAW_STATUS_MESSAGES,
  llmUnreachable: DRAW_STATUS_MESSAGES.llm_unreachable,
  llmTimeout: DRAW_STATUS_MESSAGES.llm_timeout,
  invalidParams: DRAW_STATUS_MESSAGES.invalid_params,
  comfyFailed: DRAW_STATUS_MESSAGES.comfy_failed,
  directUsage: DRAW_STATUS_MESSAGES.direct_usage,
} as const;
export const getDrawStatusMessage = (status: DrawStatusCode): string =>
  DRAW_STATUS_MESSAGES[status];
export const COMFY_SUBMIT_TIMEOUT_MS = 15_000;
export const COMFY_REQUEST_TIMEOUT_MS = 10_000;
export const COMFY_POLL_INTERVAL_MS = 1_500;
export const COMFY_MAX_OUTPUT_BYTES = 25 * 1024 * 1024;
export const MAX_DRAW_INBOUND_IMAGES = 6;
export const MAX_CHARACTER_CARDS = 3;
export const MAX_CHARACTER_CARD_BYTES = 15 * 1024 * 1024;
export const DEFAULT_CHARACTER_LORA_WEIGHT = 0.45;
export const MIN_CHARACTER_LORA_WEIGHT = 0.4;
export const MAX_CHARACTER_LORA_WEIGHT = 0.6;
export const CHARACTER_CARD_FILE_RE = /^[a-z0-9_-]+\.(?:png|jpg|jpeg)$/;

const IMAGE_PLACEHOLDER_RE = /\[图片(?:\s+([^\]]*))?\]/g;
const SAFE_INBOUND_REF_RE = /^inbound\/[A-Za-z0-9._-]+\.(?:png|jpg|jpeg|webp|gif)$/i;
const DRAW_DIRECT_CMD_RE = /^\/draw-direct(?:\s+([\s\S]*))?$/i;
const DRAW_CMD_RE = /^\/draw(?:\s+([\s\S]*))?$/i;
const RESET_BODY_SET = new Set(["reset", "重置", "新图", "清空"]);
const BYPASS_TAG_RE = /(?:^|\s)(pos|neg)\s*[:：]/gi;

export type DrawCommandResult =
  | { kind: "none" }
  | { kind: "ignored"; reason: "not_master" }
  | { kind: "usage" | "direct_usage" | "reset"; message: string }
  | {
      kind: "draw";
      prompt: string;
      images: readonly string[];
      bypassAllowed: boolean;
      pos?: string;
      neg?: string;
      bypassRejected?: boolean;
    }
  | { kind: "draw_direct"; meta: string; pos: string; neg: string; images: readonly string[] };

function extractSafeInboundImages(rawText: string): { cleaned: string; images: string[] } {
  const images: string[] = [];
  const seen = new Set<string>();
  const cleaned = rawText.replace(IMAGE_PLACEHOLDER_RE, (_m, inside: string | undefined) => {
    const ref = (inside ?? "").trim();
    const ok = ref && !ref.includes("..") && SAFE_INBOUND_REF_RE.test(ref);
    if (ok && !seen.has(ref) && images.length < MAX_DRAW_INBOUND_IMAGES) {
      seen.add(ref);
      images.push(ref);
    }
    return " ";
  });
  return { cleaned: cleaned.trim(), images };
}

function parseTaggedSegments(body: string) {
  const matches: { key: "pos" | "neg"; start: number; valueStart: number }[] = [];
  const re = new RegExp(BYPASS_TAG_RE.source, "gi");
  for (let m = re.exec(body); m !== null; m = re.exec(body)) {
    const key = (m[1] ?? "").toLowerCase() as "pos" | "neg";
    matches.push({
      key,
      start: m.index + m[0].toLowerCase().indexOf(key),
      valueStart: m.index + m[0].length,
    });
  }
  const first = matches[0];
  if (!first) return { meta: body.trim(), pos: "", neg: "", hasTag: false };
  const posParts: string[] = [];
  const negParts: string[] = [];
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    if (!cur) continue;
    const val = body.slice(cur.valueStart, matches[i + 1]?.start ?? body.length).trim();
    if (val) (cur.key === "pos" ? posParts : negParts).push(val);
  }
  return {
    meta: body.slice(0, first.start).trim(),
    pos: posParts.join(", "),
    neg: negParts.join(", "),
    hasTag: true,
  };
}

export function parseDrawCommand(
  rawText: string,
  isMaster: boolean,
  bypassAllowed: boolean,
): DrawCommandResult {
  const { cleaned, images } = extractSafeInboundImages(rawText);
  if (!cleaned) return { kind: "none" };
  const directMatch = DRAW_DIRECT_CMD_RE.exec(cleaned);
  if (directMatch) {
    if (!isMaster) return { kind: "ignored", reason: "not_master" };
    const { meta, pos, neg } = parseTaggedSegments((directMatch[1] ?? "").trim());
    return pos
      ? { kind: "draw_direct", meta, pos, neg, images }
      : { kind: "direct_usage", message: DRAW_MESSAGES.directUsage };
  }
  const drawMatch = DRAW_CMD_RE.exec(cleaned);
  if (!drawMatch) return { kind: "none" };
  const body = (drawMatch[1] ?? "").trim();
  if (!body) return { kind: "usage", message: DRAW_MESSAGES.usage };
  if (RESET_BODY_SET.has(body.toLowerCase()))
    return { kind: "reset", message: DRAW_MESSAGES.reset };
  const parsed = parseTaggedSegments(body);
  const canBypass = isMaster || bypassAllowed;
  if (parsed.hasTag && !canBypass) {
    return { kind: "draw", prompt: body, images, bypassAllowed: false, bypassRejected: true };
  }
  if (parsed.hasTag) {
    return {
      kind: "draw",
      prompt: parsed.meta,
      images,
      bypassAllowed: true,
      ...(parsed.pos ? { pos: parsed.pos } : {}),
      ...(parsed.neg ? { neg: parsed.neg } : {}),
    };
  }
  return { kind: "draw", prompt: body, images, bypassAllowed: canBypass };
}

function isGroupInList(chatKey: string, isMaster: boolean, groups: readonly string[]): boolean {
  if (isMaster) return true;
  const parsed = parseSessionKey(chatKey.trim());
  const gid = parsed?.kind === "group" ? parsed.id : undefined;
  return Boolean(gid && groups.length > 0 && groups.includes(gid));
}

export const isDrawGroupAllowed = isGroupInList;
export const isBypassGroupAllowed = isGroupInList;

export function isValidComfyUiUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl?.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    const rootPath = u.pathname === "/" || u.pathname === "";
    return (
      u.protocol === "http:" &&
      u.hostname === "127.0.0.1" &&
      !u.username &&
      !u.password &&
      rootPath &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
}

export interface CharacterCardInput {
  fileName: string;
  sizeBytes: number;
  isSymlink?: boolean;
  loraName?: string;
  loraWeight?: number;
  visualTags?: readonly string[];
}

export interface CharacterCardValidationResult {
  ok: boolean;
  error?: string;
  normalizedWeight: number;
}

export function validateCharacterCard(card: CharacterCardInput): CharacterCardValidationResult {
  const err = (error: string): CharacterCardValidationResult => ({
    ok: false,
    error,
    normalizedWeight: 0,
  });
  if (!CHARACTER_CARD_FILE_RE.test(card.fileName)) return err(`非法角色卡文件名：${card.fileName}`);
  if (card.isSymlink) return err(`角色卡不能是符号链接：${card.fileName}`);
  const sizeOk =
    Number.isFinite(card.sizeBytes) &&
    card.sizeBytes > 0 &&
    card.sizeBytes <= MAX_CHARACTER_CARD_BYTES;
  if (!sizeOk) return err(`角色卡体积超限（≤15MiB）：${card.fileName}`);
  const w = card.loraWeight ?? DEFAULT_CHARACTER_LORA_WEIGHT;
  const wOk =
    Number.isFinite(w) &&
    (w === 0 || (w >= MIN_CHARACTER_LORA_WEIGHT && w <= MAX_CHARACTER_LORA_WEIGHT));
  return wOk
    ? { ok: true, normalizedWeight: w }
    : err(`角色卡 LoRA 权重仅允许 0 或 [0.4, 0.6]：${String(w)}`);
}

export interface MergedCharacterLoras {
  ok: boolean;
  error?: string;
  loras: readonly { name: string; weight: number }[];
  visualTags: readonly string[];
}

export function mergeCharacterLoras(cards: readonly CharacterCardInput[]): MergedCharacterLoras {
  const failMerge = (error: string): MergedCharacterLoras => ({
    ok: false,
    error,
    loras: [],
    visualTags: [],
  });
  if (cards.length > MAX_CHARACTER_CARDS)
    return failMerge(`单次最多加载 ${MAX_CHARACTER_CARDS} 张角色卡`);
  const loras: { name: string; weight: number }[] = [];
  const seenLora = new Set<string>();
  const visualTags: string[] = [];
  const seenTag = new Set<string>();
  for (const card of cards) {
    const res = validateCharacterCard(card);
    if (!res.ok) return failMerge(res.error ?? "角色卡校验失败");
    const name = card.loraName?.trim();
    if (name && res.normalizedWeight > 0 && !seenLora.has(name)) {
      seenLora.add(name);
      loras.push({ name, weight: res.normalizedWeight });
    }
    for (const raw of card.visualTags ?? []) {
      const tag = raw.trim();
      if (tag && !seenTag.has(tag)) {
        seenTag.add(tag);
        visualTags.push(tag);
      }
    }
  }
  return { ok: true, loras, visualTags };
}

export type ComfyStage = "sketch" | "refine" | "detail";
export type ComfyTerminalReason =
  | "execution_success"
  | "execution_error"
  | "execution_interrupted"
  | "executed"
  | "executing_null";
export type ComfyWsClassification =
  | { kind: "stage"; stage: ComfyStage }
  | { kind: "terminal"; reason: ComfyTerminalReason; ok: boolean; error?: string }
  | { kind: "ignore" };

export function classifyComfyWsMessage(msg: unknown): ComfyWsClassification {
  if (typeof msg !== "object" || msg === null) return { kind: "ignore" };
  const rec = msg as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type : "";
  const data =
    typeof rec.data === "object" && rec.data !== null ? (rec.data as Record<string, unknown>) : {};
  const term = (
    reason: ComfyTerminalReason,
    ok: boolean,
    error?: string,
  ): ComfyWsClassification => ({
    kind: "terminal",
    reason,
    ok,
    ...(error ? { error } : {}),
  });
  if (type === "execution_success") return term("execution_success", true);
  if (type === "execution_error") {
    return term(
      "execution_error",
      false,
      typeof data.exception_message === "string" ? data.exception_message : undefined,
    );
  }
  if (type === "execution_interrupted") return term("execution_interrupted", false);
  if (type === "executed") return term("executed", true);
  if (type === "executing" && data.node === null) return term("executing_null", true);
  for (const field of [rec.stage, data.stage, data.node, data.title, data.class_type]) {
    if (typeof field !== "string") continue;
    const lower = field.toLowerCase();
    for (const s of ["sketch", "refine", "detail"] as const) {
      if (lower.includes(s)) return { kind: "stage", stage: s };
    }
  }
  return { kind: "ignore" };
}
