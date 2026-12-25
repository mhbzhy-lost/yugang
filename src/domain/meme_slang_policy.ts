import type { MemeRecord } from "./ports_ext.ts";

export const MEME_COOLDOWN_REPLY = "表情包刚用过，隔一会儿再翻柜子，这句先用文字说";
export const MEME_NO_MATCH_REPLY = "库里没有贴这个关键词的，换个词或者直接用文字";
export const MEME_DEFAULT_COOLDOWN_MINUTES = 8;
export const MEME_INGEST_MAX_TASK_CODEPOINTS = 2000;
export const MEME_INGEST_MAX_REFS = 50;

const EMOTIONS = "开心,难过,生气,惊讶,害羞,无语,委屈,笑死,疑惑,赞".split(",");
const TOKEN_RE = /^\[?m([1-9]\d*)\]?$/i;
const IMG_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const REF_RE = /^(inbound|meme-inbox)\/([^/\\]+)$/;
const UNSAFE_PATH_RE = /(^|\/)\.\.(\/|$)|^meme-inbox\//i;

export const formatMemeSentReply = (caption: string): string => `已发到群里（${caption}）`;

export interface MemeCooldownResult {
  allowed: boolean;
  remainingMs: number;
  reply?: string;
}

export function checkMemeCooldown(
  lastSentMs: number | undefined,
  nowMs: number,
  cooldownMinutes = MEME_DEFAULT_COOLDOWN_MINUTES,
): MemeCooldownResult {
  if (!Number.isFinite(cooldownMinutes) || cooldownMinutes <= 0 || lastSentMs === undefined) {
    return { allowed: true, remainingMs: 0 };
  }
  if (!Number.isFinite(lastSentMs)) return { allowed: true, remainingMs: 0 };
  const limitMs = cooldownMinutes * 60_000;
  const elapsedMs = Math.max(0, nowMs - lastSentMs);
  if (elapsedMs < limitMs) {
    return { allowed: false, remainingMs: limitMs - elapsedMs, reply: MEME_COOLDOWN_REPLY };
  }
  return { allowed: true, remainingMs: 0 };
}

export function isSafeMemePath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/")) {
    return false;
  }
  let normalized = rawPath;
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (!normalized || normalized.startsWith("/")) return false;
  return !UNSAFE_PATH_RE.test(normalized);
}

export type MemeSelectionResult =
  | { ok: true; record: MemeRecord; source: "suggestion" | "lexical" | "semantic"; reply: string }
  | { ok: false; reason: "no_match" | "unsafe_path"; reply: string };

function lexicalScore(record: MemeRecord, q: string): number {
  const cap = record.caption.toLowerCase();
  let score = cap === q ? 100 : cap.includes(q) ? 60 : 0;
  for (const tag of record.tags) {
    const t = tag.toLowerCase();
    if (t === q) score += 80;
    else if (t.includes(q) || q.includes(t)) score += 30;
  }
  if (record.emotion) {
    const e = record.emotion.toLowerCase();
    score += e === q ? 70 : q.includes(e) ? 40 : 0;
  }
  return score;
}

export function selectMemeCandidate(
  query: string,
  records: readonly MemeRecord[],
  suggestions: readonly MemeRecord[] = [],
  recentIds: readonly string[] | ReadonlySet<string> = [],
): MemeSelectionResult {
  const trimmed = query.trim();
  if (!trimmed) return { ok: false, reason: "no_match", reply: MEME_NO_MATCH_REPLY };

  const tok = TOKEN_RE.exec(trimmed);
  if (tok?.[1]) {
    const picked = suggestions[Number.parseInt(tok[1], 10) - 1];
    if (!picked) return { ok: false, reason: "no_match", reply: MEME_NO_MATCH_REPLY };
    if (!isSafeMemePath(picked.path)) {
      return { ok: false, reason: "unsafe_path", reply: MEME_NO_MATCH_REPLY };
    }
    return {
      ok: true,
      record: picked,
      source: "suggestion",
      reply: formatMemeSentReply(picked.caption),
    };
  }

  const safe = records.filter((r) => isSafeMemePath(r.path));
  if (safe.length === 0) return { ok: false, reason: "no_match", reply: MEME_NO_MATCH_REPLY };

  const emotion = EMOTIONS.find((e) => trimmed.includes(e));
  const pinned = emotion
    ? safe.filter((r) => r.emotion === emotion || r.tags.includes(emotion))
    : [];
  const pool = pinned.length > 0 ? pinned : safe;
  const recent = recentIds instanceof Set ? recentIds : new Set(recentIds);
  const q = trimmed.toLowerCase();

  let best: { record: MemeRecord; lexical: number; rank: number } | undefined;
  for (const record of pool) {
    const lexical = lexicalScore(record, q);
    const sem =
      typeof record.score === "number" && Number.isFinite(record.score) ? record.score : 0;
    if (lexical <= 0 && sem <= 0) continue;
    const rank =
      (lexical > 0 ? 1000 + lexical : sem * 100) -
      (recent.has(record.id) || recent.has(record.path) ? 500 : 0);
    if (!best || rank > best.rank) best = { record, lexical, rank };
  }
  if (!best) return { ok: false, reason: "no_match", reply: MEME_NO_MATCH_REPLY };
  return {
    ok: true,
    record: best.record,
    source: best.lexical > 0 ? "lexical" : "semantic",
    reply: formatMemeSentReply(best.record.caption),
  };
}

export interface MemeIngestDispatchInput {
  task: string;
  refs?: readonly string[];
  fromInbox?: boolean;
  roundInboundRefs?: readonly string[];
}

export type MemeIngestValidationResult =
  | { ok: true; task: string; refs: string[]; fromInbox: boolean }
  | { ok: false; code: string; error: string };

export function validateMemeIngestDispatch(
  input: MemeIngestDispatchInput,
  isMaster: boolean,
  inFlight: boolean,
): MemeIngestValidationResult {
  if (inFlight) return { ok: false, code: "in_flight", error: "同群表情包入库任务正在进行中" };
  const task = input.task.trim();
  const len = Array.from(task).length;
  if (len === 0 || len > MEME_INGEST_MAX_TASK_CODEPOINTS) {
    return { ok: false, code: "invalid_task", error: "task 不能为空且不能超过 2000 字" };
  }
  const fromInbox = Boolean(input.fromInbox);
  if (fromInbox && !isMaster)
    return { ok: false, code: "forbidden_inbox", error: "fromInbox 仅主人可用" };
  const refs = input.refs ? [...input.refs] : [];
  if (refs.length > MEME_INGEST_MAX_REFS)
    return { ok: false, code: "too_many_refs", error: "refs 最多 50 张" };

  const allowed = new Set(input.roundInboundRefs ?? []);
  for (const ref of refs) {
    if (ref.includes("\0") || ref.includes(".."))
      return { ok: false, code: "invalid_ref", error: `非法路径：${ref}` };
    const m = REF_RE.exec(ref);
    if (!m?.[1] || !m[2] || !IMG_EXT_RE.test(m[2])) {
      return { ok: false, code: "invalid_ref", error: `引用仅支持单层图片/动图：${ref}` };
    }
    if (!isMaster && m[1] !== "inbound") {
      return { ok: false, code: "forbidden_ref", error: "非主人仅允许引用 inbound/<file>" };
    }
    if (!isMaster && !allowed.has(ref)) {
      return { ok: false, code: "ref_not_in_round", error: `非本轮附带图片：${ref}` };
    }
  }
  return { ok: true, task, refs, fromInbox };
}

export type MemesCliArgs =
  | { ok: true; command: "status"; readOnly: true }
  | { ok: true; command: "report"; days: number; json: boolean; readOnly: true }
  | { ok: false; error: string };

const parsePosInt = (raw: string | undefined, label: string): number | string => {
  if (!raw || !/^\d+$/.test(raw)) return `${label} 必须为正整数`;
  const n = Number.parseInt(raw, 10);
  return n > 0 ? n : `${label} 必须为正整数`;
};

export function parseMemesCliArgs(argv: readonly string[]): MemesCliArgs {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "status")) {
    return { ok: true, command: "status", readOnly: true };
  }
  let report = false;
  let days = 7;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--report" || (i === 0 && arg === "report")) report = true;
    else if (arg === "--days") {
      const p = parsePosInt(argv[++i], "--days");
      if (typeof p === "string") return { ok: false, error: p };
      days = p;
    } else if (arg === "--json") json = true;
    else return { ok: false, error: `memes CLI 严格只读，不支持参数：${String(arg)}` };
  }
  return report
    ? { ok: true, command: "report", days, json, readOnly: true }
    : { ok: false, error: "用法：memes status | memes --report [--days N] [--json]" };
}

const SLANG_COMMANDS = [
  "probe",
  "seed",
  "search",
  "sync",
  "import-chime",
  "import-moegirl",
  "stats",
  "report",
  "clean-broad-tags",
  "re-enrich-broken",
  "rebuild-edges",
  "rollback",
] as const;
export type SlangCliCommand = (typeof SLANG_COMMANDS)[number];
export type SlangCliArgs =
  | ({ ok: true; command: SlangCliCommand; target?: string; api?: string } & Partial<
      Record<"entities" | "clues" | "categories", string[]>
    > &
      Partial<Record<"limit" | "batchSize" | "concurrency" | "days", number>> &
      Partial<Record<"json" | "noEmbed" | "force" | "skipLlm" | "dryRun", boolean>>)
  | { ok: false; error: string };

const SLANG_CMD_SET = new Set<string>(SLANG_COMMANDS);
const csv = (s: string): string[] =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

export function parseSlangCliArgs(argv: readonly string[]): SlangCliArgs {
  const first = argv[0];
  const command =
    first?.startsWith("--") && SLANG_CMD_SET.has(first.slice(2))
      ? (first.slice(2) as SlangCliCommand)
      : undefined;
  if (!command) return { ok: false, error: `未知 slang 子命令：${String(first ?? "")}` };

  const out: Extract<SlangCliArgs, { ok: true }> = { ok: true, command };
  let i = 1;
  const posOk = ["search", "rollback", "seed", "import-chime"].includes(command);
  const next = argv[i];
  if (posOk && next !== undefined && !next.startsWith("--")) {
    out.target = next;
    i++;
  }
  if ((command === "search" || command === "rollback") && !out.target) {
    return { ok: false, error: `${first} 缺少必填参数` };
  }
  const boolMap: Readonly<Record<string, "json" | "noEmbed" | "force" | "skipLlm" | "dryRun">> = {
    "--json": "json",
    "--no-embed": "noEmbed",
    "--force": "force",
    "--skip-llm": "skipLlm",
    "--dry-run": "dryRun",
  };
  const csvMap: Readonly<Record<string, "entities" | "clues" | "categories">> = {
    "--entities": "entities",
    "--clues": "clues",
    "--categories": "categories",
  };
  const intMap: Readonly<Record<string, "limit" | "batchSize" | "concurrency" | "days">> = {
    "--limit": "limit",
    "--batch-size": "batchSize",
    "--concurrency": "concurrency",
    "--days": "days",
  };
  for (; i < argv.length; i++) {
    const arg = argv[i];
    const val = argv[i + 1];
    const bk = arg ? boolMap[arg] : undefined;
    const ck = arg ? csvMap[arg] : undefined;
    const ik = arg ? intMap[arg] : undefined;
    if (bk) out[bk] = true;
    else if (ck && val) {
      out[ck] = csv(val);
      i++;
    } else if (arg === "--api" && val) {
      out.api = val;
      i++;
    } else if (ik && arg) {
      const p = parsePosInt(val, arg);
      i++;
      if (typeof p === "string") return { ok: false, error: p };
      out[ik] = p;
    } else return { ok: false, error: `未知或缺少值的参数：${String(arg)}` };
  }
  return out;
}
