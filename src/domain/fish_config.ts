import {
  DEFAULT_DRAW_REMOTE_CONFIG,
  DEFAULT_NEWS_CONFIG,
  DEFAULT_SLANG_CONFIG,
  DEFAULT_VIDEO_CONFIG,
  type DrawMainBackend,
  type DrawRemoteConfig,
  type NewsConfig,
  type SlangConfig,
  type VideoConfig,
  type VoicePersonaConfig,
  parseDrawMainBackend,
  parseDrawRemoteBlock,
  parseNewsBlock,
  parseSlangBlock,
  parseVideoBlock,
  parseVoicesBlock,
} from "./fish_config_ext.ts";
import { isValidQqId } from "./session_key.ts";

export type { DrawRemoteProvider } from "./fish_config_ext.ts";
export type ThemeMode = "light" | "dark";
export interface EngageOverrides {
  freeSeconds?: number;
  freeBrowsePerHour?: number;
  freeBatchMax?: number;
  answerContextSize?: number;
  answerSenderHistorySize?: number;
}
export interface FishConfig {
  engage: EngageOverrides & {
    freeSeconds: number;
    freeBrowsePerHour: number;
    freeBatchMax: number;
    byGroup: Record<string, EngageOverrides>;
  };
  sendPacingSeconds: number;
  thinking: boolean;
  compact: { maxTokens: number; byModel: Record<string, number> };
  toolTimeoutSeconds: number;
  memeCooldownMinutes: number;
  uncensoredModels: string[];
  drawRemote: DrawRemoteConfig;
  slang: SlangConfig;
  news: NewsConfig;
  video: VideoConfig;
  asr: { enabled: boolean; maxSeconds: number };
  screenshot: {
    enabled: boolean;
    maxMessages: number;
    cooldownSeconds: number;
    defaultTheme: ThemeMode;
  };
  coding: {
    enabled: boolean;
    cooldownSeconds: number;
    idleResetMinutes: number;
    defaultTheme: ThemeMode;
  };
  privateWhitelist: string[];
  voices: Record<string, VoicePersonaConfig>;
  browserEnabled: boolean;
  browserMaxSteps: number;
  browserMaxPerRound: number;
  drawEnabled: boolean;
  drawMainBackend: DrawMainBackend;
  gifAutoCollect: boolean;
}
export interface FishConfigResult {
  config: FishConfig;
  warnings: string[];
}

export const DEFAULT_COMPACT_BY_MODEL: Readonly<Record<string, number>> = {
  "cliproxyapi-claude": 90000,
};
export const DEFAULT_FISH_CONFIG: FishConfig = {
  engage: { freeSeconds: 60, freeBrowsePerHour: 1, freeBatchMax: 50, byGroup: {} },
  sendPacingSeconds: 6,
  thinking: false,
  compact: { maxTokens: 100000, byModel: { ...DEFAULT_COMPACT_BY_MODEL } },
  toolTimeoutSeconds: 30,
  memeCooldownMinutes: 8,
  uncensoredModels: [],
  drawRemote: { ...DEFAULT_DRAW_REMOTE_CONFIG, models: { ...DEFAULT_DRAW_REMOTE_CONFIG.models } },
  slang: {
    ...DEFAULT_SLANG_CONFIG,
    syncSlots: [...DEFAULT_SLANG_CONFIG.syncSlots],
    hotlistSources: [...DEFAULT_SLANG_CONFIG.hotlistSources],
  },
  news: DEFAULT_NEWS_CONFIG,
  video: { ...DEFAULT_VIDEO_CONFIG },
  asr: { enabled: true, maxSeconds: 60 },
  screenshot: { enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" },
  coding: { enabled: true, cooldownSeconds: 30, idleResetMinutes: 30, defaultTheme: "dark" },
  privateWhitelist: [],
  voices: {},
  browserEnabled: false,
  browserMaxSteps: 12,
  browserMaxPerRound: 2,
  drawEnabled: true,
  drawMainBackend: "anima3.8b-wan",
  gifAutoCollect: false,
};

const KNOWN_TOP = new Set(Object.keys(DEFAULT_FISH_CONFIG));
const RETIRED = new Set(["salvagePlainReply", "ambientChance", "engagement", "thinkingLevel"]);
const NON_GOALS = new Set(["weeklyGroupId", "planner", "drawBackend", "voiceHotFix"]);
const CRED_RE =
  /^(api[-_]?key|key|token|access([-_]?token)?|refresh([-_]?token)?|secret([-_]?key)?|api[-_]?secret)$/i;
const UNCENSORED_RE = /^[^/\s]+(\/(\*|[^/\s]+))?$/;
const MODEL_KEY_RE = /^[^/\s]+(\/[^/\s]+)?$/;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isIntIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

function findCred(val: unknown, skipKey?: string): string | null {
  if (Array.isArray(val))
    return val.map((x) => findCred(x, skipKey)).find((x) => x !== null) ?? null;
  if (!isObj(val)) return null;
  for (const [k, v] of Object.entries(val)) {
    if (skipKey && k === skipKey) continue;
    if (CRED_RE.test(k)) return k;
    const hit = findCred(v, skipKey);
    if (hit !== null) return hit;
  }
  return null;
}

function takeBlock(raw: Record<string, unknown>, name: string, w: string[], skipKey?: string) {
  const val = raw[name];
  if (val === undefined) return null;
  if (!isObj(val)) {
    w.push(`${name} 不是对象，保留缺省`);
    return null;
  }
  const cred = findCred(val, skipKey);
  if (cred !== null) {
    w.push(`${name} 包含凭据样键名 ${cred}，整块拒绝`);
    return null;
  }
  return val;
}

const cloneDefault = (): FishConfig =>
  JSON.parse(JSON.stringify(DEFAULT_FISH_CONFIG)) as FishConfig;

type FieldRule = [string, "bool"] | [string, "theme"] | [string, "num", number, number, boolean];
const ENGAGE_RULES: FieldRule[] = [
  ["freeSeconds", "num", 15, 3600, false],
  ["freeBrowsePerHour", "num", 0, 12, false],
  ["freeBatchMax", "num", 1, 200, true],
  ["answerContextSize", "num", 1, 100, true],
  ["answerSenderHistorySize", "num", 0, 20, true],
];
const BLOCK_RULES: Record<string, FieldRule[]> = {
  asr: [
    ["enabled", "bool"],
    ["maxSeconds", "num", 5, 300, true],
  ],
  screenshot: [
    ["enabled", "bool"],
    ["maxMessages", "num", 1, 15, true],
    ["cooldownSeconds", "num", 0, 600, false],
    ["defaultTheme", "theme"],
  ],
  coding: [
    ["enabled", "bool"],
    ["cooldownSeconds", "num", 0, 600, true],
    ["idleResetMinutes", "num", 5, 240, true],
    ["defaultTheme", "theme"],
  ],
};
const TOP_RULES: FieldRule[] = [
  ["sendPacingSeconds", "num", 0, 60, false],
  ["toolTimeoutSeconds", "num", 5, 600, false],
  ["memeCooldownMinutes", "num", 0, 240, false],
  ["browserMaxSteps", "num", 1, 30, true],
  ["browserMaxPerRound", "num", 1, 5, true],
  ["thinking", "bool"],
  ["browserEnabled", "bool"],
  ["drawEnabled", "bool"],
  ["gifAutoCollect", "bool"],
];

function applyRules(
  src: Record<string, unknown>,
  dst: Record<string, unknown>,
  rules: FieldRule[],
  prefix: string,
  w: string[],
) {
  for (const r of rules) {
    const k = r[0];
    const v = src[k];
    if (v === undefined) continue;
    const p = prefix ? `${prefix}.${k}` : k;
    if (r[1] === "bool") {
      if (typeof v === "boolean") dst[k] = v;
      else w.push(`${p} 非布尔值，保留缺省`);
    } else if (r[1] === "theme") {
      if (v === "light" || v === "dark") dst[k] = v;
      else w.push(`${p} 仅支持 light/dark，保留缺省`);
    } else {
      const ok = typeof v === "number" && Number.isFinite(v) && (!r[4] || Number.isInteger(v));
      if (ok && v >= r[2] && v <= r[3]) dst[k] = v;
      else w.push(`${p} 非法，保留缺省`);
    }
  }
}

export function validateFishConfig(raw: unknown): FishConfigResult {
  const c = cloneDefault();
  const w: string[] = [];
  if (!isObj(raw)) return { config: c, warnings: ["fish.config.json 不是对象，整份忽略"] };
  for (const k of Object.keys(raw)) {
    if (CRED_RE.test(k)) w.push(`顶层包含凭据样键名 ${k}，已忽略`);
    else if (RETIRED.has(k)) w.push(`退役键 ${k} 已不再支持，仅告警忽略`);
    else if (NON_GOALS.has(k) || k.startsWith("_")) w.push(`已废弃/非目标键 ${k} 已忽略`);
    else if (!KNOWN_TOP.has(k)) w.push(`未知配置键 ${k}，已忽略`);
  }
  const top = c as unknown as Record<string, unknown>;
  applyRules(raw, top, TOP_RULES, "", w);
  const eng = takeBlock(raw, "engage", w);
  if (eng) {
    applyRules(eng, c.engage as unknown as Record<string, unknown>, ENGAGE_RULES, "engage", w);
    if (isObj(eng.byGroup)) {
      for (const [gid, gv] of Object.entries(eng.byGroup)) {
        if (!isObj(gv)) continue;
        const ov: EngageOverrides = {};
        applyRules(gv, ov as Record<string, unknown>, ENGAGE_RULES, `engage.byGroup.${gid}`, w);
        c.engage.byGroup[gid] = ov;
      }
    }
  }
  const cmp = takeBlock(raw, "compact", w);
  if (cmp) {
    const cd = c.compact as Record<string, unknown>;
    applyRules(cmp, cd, [["maxTokens", "num", 1000, 1e6, true]], "compact", w);
    if (isObj(cmp.byModel)) {
      const next: Record<string, number> = {};
      for (const [k, v] of Object.entries(cmp.byModel)) {
        if (MODEL_KEY_RE.test(k) && isIntIn(v, 1000, 1e6)) next[k] = v;
        else w.push(`compact.byModel.${k} 非法，已忽略`);
      }
      c.compact.byModel = next;
    } else if (cmp.byModel !== undefined) w.push("compact.byModel 不是对象，保留缺省");
  }
  for (const [name, rules] of Object.entries(BLOCK_RULES)) {
    const blk = takeBlock(raw, name, w);
    if (blk) applyRules(blk, top[name] as Record<string, unknown>, rules, name, w);
  }
  const dr = takeBlock(raw, "drawRemote", w);
  if (dr) parseDrawRemoteBlock(dr, c.drawRemote, w);
  const sl = takeBlock(raw, "slang", w);
  if (sl) parseSlangBlock(sl, c.slang, w);
  const nw = takeBlock(raw, "news", w);
  if (nw) parseNewsBlock(nw, c.news, w);
  const vd = takeBlock(raw, "video", w);
  if (vd) parseVideoBlock(vd, c.video, w);
  if (Array.isArray(raw.uncensoredModels)) {
    c.uncensoredModels = raw.uncensoredModels.filter(
      (s): s is string => typeof s === "string" && UNCENSORED_RE.test(s),
    );
  }
  if (Array.isArray(raw.privateWhitelist)) {
    const valid = new Set<string>();
    for (const item of raw.privateWhitelist) {
      const s =
        typeof item === "number" && Number.isInteger(item)
          ? String(item)
          : typeof item === "string"
            ? item.trim()
            : "";
      if (isValidQqId(s)) valid.add(s);
      else w.push(`privateWhitelist 非法项已忽略：${String(item)}`);
    }
    c.privateWhitelist = [...valid];
  } else if (raw.privateWhitelist !== undefined) w.push("privateWhitelist 不是数组，保留缺省");
  const vs = takeBlock(raw, "voices", w, "hotFix");
  if (vs) c.voices = parseVoicesBlock(vs, w);
  c.drawMainBackend = parseDrawMainBackend(raw.drawMainBackend, w);
  return { config: c, warnings: w };
}
