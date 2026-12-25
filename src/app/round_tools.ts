import {
  type ProfileCard,
  parseAndVerifyProfileCard,
  renderCompactedPage,
} from "../domain/compaction_policy.ts";
import type { EgressRequest, PlannedBubble } from "../domain/egress_policy.ts";
import {
  type ModelsConfig,
  validateAuthConfig,
  validateModelsConfig,
} from "../domain/models_config.ts";
import { buildIdempotencyKey } from "../domain/outbox_policy.ts";
import type {
  Clock,
  Logger,
  ModelMessage,
  ModelToolCall,
  ModelToolSpec,
  OutboxRecord,
  SessionEntry,
  SessionStore,
} from "../domain/ports.ts";

export function loadModelsAndAuthFrom(
  readText: (p: string) => string | null,
  modelsPath = "config/models.json",
  authPath = "config/auth.json",
): { modelsConfig: ModelsConfig; apiKeys: Record<string, string> } {
  const rawModels = readText(modelsPath);
  if (rawModels === null) {
    throw new Error(`找不到模型配置：${modelsPath}（先 cp 一份 config/models.example.json）`);
  }
  const modelsConfig = validateModelsConfig(JSON.parse(rawModels));
  const rawAuth = readText(authPath);
  const apiKeys = validateAuthConfig(rawAuth ? JSON.parse(rawAuth) : null, modelsConfig, authPath);
  return { modelsConfig, apiKeys };
}

export function buildHistoryMessages(
  entries: readonly SessionEntry[],
  userText: string,
): ModelMessage[] {
  const msgs: ModelMessage[] = entries.map((e) => ({
    role: e.role === "assistant" ? "assistant" : "user",
    content: e.role === "system" ? `[前情摘要]\n${e.text}` : e.text,
  }));
  msgs.push({ role: "user", content: userText });
  return msgs;
}

export function parseCsvEnv(raw: string | undefined): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function runCompaction(deps: {
  sessionKey: string;
  persona: string;
  sessionStore: SessionStore;
  clock: Clock;
  logger: Logger;
  callSummary: (prompt: string) => Promise<string>;
}) {
  const existing = await deps.sessionStore.load(deps.sessionKey);
  const entries = existing?.entries ?? [];
  if (entries.length === 0)
    return { compacted: false, fallback: false, entries: 0, chars: 0, tokens: 0 };
  const tokens = (existing?.lastUsage?.input ?? 0) + (existing?.lastUsage?.cacheRead ?? 0);
  const chars = entries.reduce((sum, e) => sum + e.text.length, 0);
  const startMs = entries[0]?.timestampMs ?? deps.clock.nowMs();
  const endMs = entries[entries.length - 1]?.timestampMs ?? startMs;
  const members = [...new Set(entries.map((e) => e.sender).filter((s): s is string => Boolean(s)))];
  const meta = {
    count: entries.length,
    start: deps.clock.formatLocal(startMs),
    end: deps.clock.formatLocal(endMs),
    members,
  };
  const pageTexts = entries.map((e) => e.text).filter((t) => t.trim().length > 0);
  let prevCard: ProfileCard | null = null;
  if (existing?.profileCardJson) {
    try {
      prevCard = JSON.parse(existing.profileCardJson) as ProfileCard;
    } catch {
      prevCard = null;
    }
  }
  let card: ProfileCard | null = null;
  let fallback = true;
  if (pageTexts.length > 0) {
    const prompt = `请输出 JSON 剖面卡片：\n${pageTexts.join("\n")}`;
    let lastReason = "invalid_profile_card";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const parsed = parseAndVerifyProfileCard(
          await deps.callSummary(prompt),
          pageTexts,
          prevCard,
        );
        if (parsed) {
          card = parsed;
          fallback = false;
          break;
        }
        lastReason = "invalid_profile_card";
      } catch (err) {
        lastReason = err instanceof Error ? err.message : String(err);
      }
    }
    if (fallback)
      deps.logger.warn(`[鱼缸] 换页摘要失败，降级机械换页 ${deps.sessionKey} ${lastReason}`);
  }
  const rendered = renderCompactedPage(card, meta, entries);
  const resetRec = await deps.sessionStore.reset(deps.sessionKey, deps.persona);
  await deps.sessionStore.save({
    ...resetRec,
    ...(existing?.groupName ? { groupName: existing.groupName } : {}),
    ...(existing?.members ? { members: existing.members } : {}),
    entries: [
      {
        id: `cmp-${deps.clock.nowMs()}`,
        role: "system",
        text: rendered,
        timestampMs: deps.clock.nowMs(),
      },
    ],
    ...(card ? { profileCardJson: JSON.stringify(card) } : {}),
  });
  return { compacted: true, fallback, entries: entries.length, chars, tokens };
}

export const EGRESS_TOOL_NAMES = new Set(["say_words", "say_media", "say_meme", "say_voice"]);

const OBJ = { type: "object" };

export const DEFAULT_EGRESS_TOOLS: readonly ModelToolSpec[] = [
  {
    name: "say_words",
    description: "发送文字消息",
    parameters: {
      type: "object",
      properties: {
        messages: { type: "array", items: { type: "string" } },
        mentions: { type: "array", items: { type: "string" } },
        replyTo: { type: "string" },
      },
      required: ["messages"],
    },
  },
  { name: "say_media", description: "发送图片或文件", parameters: OBJ },
  { name: "say_meme", description: "发送表情包", parameters: OBJ },
  { name: "say_voice", description: "发送语音", parameters: OBJ },
];

export const DEFAULT_MASTER_ONLY_TOOLS: readonly ModelToolSpec[] = [
  { name: "draw_direct", description: "主人直通画图", parameters: OBJ },
  { name: "memory_write", description: "写入长期记忆", parameters: OBJ },
  { name: "compact_session", description: "强制换页压缩", parameters: OBJ },
  { name: "vision_toggle", description: "开关视觉识别", parameters: OBJ },
];

export function buildRegisteredTools(
  isMaster: boolean,
  publicTools?: readonly ModelToolSpec[],
  masterOnlyTools?: readonly ModelToolSpec[],
): ModelToolSpec[] {
  const base = [...DEFAULT_EGRESS_TOOLS, ...(publicTools ?? [])];
  return isMaster ? [...base, ...(masterOnlyTools ?? DEFAULT_MASTER_ONLY_TOOLS)] : base;
}

export function isUrlExemptCall(call: ModelToolCall): boolean {
  if (call.name === "recall_messages" || call.name === "remind") return true;
  if (call.name !== "video") return false;
  return (
    call.args.mode === "card" ||
    (call.args.mode === undefined &&
      (call.args.withComments !== undefined || call.args.withDanmaku !== undefined))
  );
}

export function pushBoundedUnique(list: string[], value: string, maxLen: number): void {
  if (list.includes(value)) return;
  if (list.length >= maxLen) list.shift();
  list.push(value);
}

export function buildEgressOutboxRecords(
  sessionKey: string,
  call: ModelToolCall,
  bubbles: readonly PlannedBubble[],
  nowMs: number,
): OutboxRecord[] {
  return bubbles.map((b, idx) => ({
    id: `${sessionKey}-${call.id}-${idx}-${nowMs}`,
    sessionKey,
    idempotencyKey: buildIdempotencyKey({
      kind: "utterance",
      sessionKey,
      toolCallId: call.id,
      ...(bubbles.length > 1 ? { bubbleIndex: idx } : {}),
    }),
    payload: {
      kind: call.name,
      text: b.text,
      mentions: b.mentions,
      ...(b.replyTo ? { replyTo: b.replyTo } : {}),
    },
    status: "pending",
    attempts: 0,
    createdAtMs: nowMs,
  }));
}

export function toEgressRequest(call: ModelToolCall): EgressRequest {
  const a = call.args;
  const msgs = Array.isArray(a.messages)
    ? a.messages.filter((m): m is string => typeof m === "string")
    : typeof a.text === "string"
      ? [a.text]
      : undefined;
  const mentions = Array.isArray(a.mentions)
    ? a.mentions.filter((m): m is string => typeof m === "string")
    : undefined;
  const kind = call.name as EgressRequest["kind"];
  return {
    kind,
    ...(msgs ? { messages: msgs } : {}),
    ...(mentions ? { mentions } : {}),
    ...(typeof a.replyTo === "string" ? { replyTo: a.replyTo } : {}),
    ...(kind === "say_media" || kind === "say_meme" ? { hasMedia: true } : {}),
    ...(kind === "say_voice" ? { hasVoice: true } : {}),
  };
}
