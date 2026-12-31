/**
 * 每个群的出口账本：最近说了什么、最近有哪些「秘密」文本。
 *
 * v0 放在内存里。durable 化的做法是把 recent 存成 conversation doc，
 * secrets 只放内存（它只服务当轮溯源校验，重启后丢一次不致命）。
 * 每轮开口次数的门禁不在账本里（sentThisRun 已删），由 say-shared 的轮闸统一管。
 */

import { isSameImage, type ImageFingerprint } from "../media/image-fingerprint.ts";

export interface LedgerEntry {
  text: string;
  at: number;
  /** 同一次 say_words 同一项 reply 的拆条气泡共享同一分组键，用于区分真 burst 与跨话题各发 1 条。 */
  replyGroup?: string;
  /** 所属轮次/拍标识（优先 round，否则 callId）：相邻两条均有 beatId 时严格按 beatId 切拍，避免短拍间隔<=15s误折叠。 */
  beatId?: string;
  /** 是否属于群聊自由拍（非 @ 必答、非定时无 trigger、非回注）：用于篇幅/结构统计去噪。 */
  casual?: boolean;
}

export interface SentImageRecord {
  file: string;
  caption?: string;
  fingerprint: ImageFingerprint;
  at: number;
  source: "meme" | "media";
}

export interface Ledger {
  recent: LedgerEntry[];
  secrets: string[];
  /** 累计非空出站文本条数（单调递增，不受 recent 200 条截断影响）：干涸游标按它重新起算。 */
  sentCount: number;
  /** 累计群聊自由拍非空文本条数（单调递增，不受 recent 200 条截断影响）。 */
  casualSentCount: number;
  lastReact?: { emoji: string; at: number };
  /** 上一次发表情包的时间：跨轮共用的冷却，防止每句话都配图。 */
  lastMemeAt?: number;
  /** 上一次成功发出语音的时间：供高水位多模态分流判断是否近期已有非文字出口。 */
  lastVoiceAt?: number;
  /** 最近一次普通轮实测输入水位（input + cacheRead），换页成功后清 0。 */
  lastPromptTokens?: number;
  /** 最近发过的表情包文件（按发送时间升序，尾部最新），供选图降权避重。 */
  recentMemes?: { file: string; at: number }[];
  /** 最近发过的出站图片指纹（按发送时间升序，尾部最新），供同图识别比对。 */
  recentSentImages?: SentImageRecord[];
}

const ledgers = new Map<string, Ledger>();

export function ledgerOf(conversationId: string | number): Ledger {
  const key = String(conversationId);
  let l = ledgers.get(key);
  if (!l) {
    l = { recent: [], secrets: [], sentCount: 0, casualSentCount: 0 };
    ledgers.set(key, l);
  }
  return l;
}

/** 账本累计非空出站条数：兼容直接 push recent 的测试（取 sentCount 与 recent 非空条数的较大值）。 */
export function ledgerSentCount(ledger: Ledger): number {
  const nonEmpty = ledger.recent.reduce((n, entry) => (entry.text.trim().length > 0 ? n + 1 : n), 0);
  return Math.max(ledger.sentCount || 0, nonEmpty);
}

/** 账本累计自由拍非空出站条数：与 ledgerSentCount 同构保持严格单调（兼容无 casual 标记的旧条目）。 */
export function ledgerCasualSentCount(ledger: Ledger): number {
  const nonEmptyCasual = ledger.recent.reduce(
    (n, entry) => (entry.casual !== false && entry.text.trim().length > 0 ? n + 1 : n),
    0,
  );
  return Math.max(ledger.casualSentCount || 0, nonEmptyCasual);
}

export function recordSentImage(
  conversationId: string | number,
  record: SentImageRecord,
  keep = 20,
): void {
  if (keep <= 0) return;
  const l = ledgerOf(conversationId);
  const list = l.recentSentImages ?? (l.recentSentImages = []);
  list.push(record);
  if (list.length > keep) list.splice(0, list.length - keep);
}

export function hasRecentSentImages(
  conversationId: string | number,
  now = Date.now(),
  windowMs = 60 * 60_000,
): boolean {
  const list = ledgerOf(conversationId).recentSentImages;
  if (!list || list.length === 0) return false;
  for (let i = list.length - 1; i >= 0; i--) {
    if (now - list[i]!.at <= windowMs) return true;
  }
  return false;
}

export function matchRecentSentImage(
  conversationId: string | number,
  fp: ImageFingerprint | undefined,
  now = Date.now(),
  windowMs = 60 * 60_000,
): SentImageRecord | undefined {
  if (!fp) return undefined;
  const list = ledgerOf(conversationId).recentSentImages;
  if (!list || list.length === 0) return undefined;
  for (let i = list.length - 1; i >= 0; i--) {
    const item = list[i]!;
    if (now - item.at > windowMs) continue;
    if (isSameImage(item.fingerprint, fp)) return item;
  }
  return undefined;
}

export function recordSent(
  conversationId: string,
  texts: readonly string[],
  now: number,
  replyGroup?: string,
  beatId?: string,
  casual?: boolean,
): void {
  const l = ledgerOf(conversationId);
  // 写入与 200 条滑窗淘汰前先对齐存量基线（兼容直接 push recent 的旧条目，防淘汰后倒退）
  l.sentCount = ledgerSentCount(l);
  l.casualSentCount = ledgerCasualSentCount(l);
  for (const text of texts) {
    if (text.trim().length > 0) {
      l.sentCount += 1;
      if (casual !== false) l.casualSentCount += 1;
    }
    l.recent.push({
      text,
      at: now,
      ...(replyGroup !== undefined ? { replyGroup } : {}),
      ...(beatId !== undefined ? { beatId } : {}),
      ...(casual !== undefined ? { casual } : {}),
    });
  }
  if (l.recent.length > 200) l.recent.splice(0, l.recent.length - 200);
}

export function recordReact(conversationId: string, emoji: string, now: number): void {
  ledgerOf(conversationId).lastReact = { emoji, at: now };
}

export function recordVoiceSent(conversationId: string | number, now: number): void {
  if (!Number.isFinite(now)) return;
  ledgerOf(conversationId).lastVoiceAt = now;
}

export function recordPromptTokens(conversationId: string | number, tokens: number): void {
  if (!Number.isFinite(tokens) || tokens < 0) return;
  ledgerOf(conversationId).lastPromptTokens = Math.round(tokens);
}

export function resetPromptTokens(conversationId: string | number): void {
  ledgerOf(conversationId).lastPromptTokens = 0;
}

/** 记录本群刚发出的一张表情包文件名：同文件去重并移到尾部，超限时淘汰最旧项。 */
export function recordMemeSent(conversationId: string, file: string, now: number, keep = 12): void {
  const clean = file.trim();
  if (!clean || keep <= 0) return;
  const l = ledgerOf(conversationId);
  const list = l.recentMemes ?? (l.recentMemes = []);
  const idx = list.findIndex((item) => item.file === clean);
  if (idx >= 0) list.splice(idx, 1);
  list.push({ file: clean, at: now });
  if (list.length > keep) list.splice(0, list.length - keep);
}

/** 返回本群近期发过的表情包文件名（最近发出的在前）。 */
export function recentMemeFiles(conversationId: string): readonly string[] {
  const list = ledgerOf(conversationId).recentMemes;
  if (!list || list.length === 0) return [];
  return [...list].reverse().map((item) => item.file);
}

/** 把本轮的思考 / 工具结果记进 secrets。只保留最近若干段，避免无界增长。 */
export function rememberSecrets(conversationId: string, texts: readonly string[], keep = 40): void {
  const l = ledgerOf(conversationId);
  for (const t of texts) {
    if (typeof t === "string" && t.trim().length > 0) l.secrets.push(t);
  }
  if (l.secrets.length > keep) l.secrets.splice(0, l.secrets.length - keep);
}

export function clearSecrets(conversationId: string): void {
  ledgerOf(conversationId).secrets.length = 0;
}
