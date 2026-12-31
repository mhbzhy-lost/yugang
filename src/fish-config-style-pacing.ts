/**
 * fish.config.json 的 `stylePacing` 软纠偏热配置校验、点路径归一与「模型 × 人格」正交合成。
 *
 * - 布尔开关（enabled / opportunistic / ngramDedup / watermarkTighten）仅归模型层（byModel > stylePacing 全局）；
 * - 目标数值先分别求模型侧有效值 M（byModel > stylePacing > 旧顶层字段）与人格侧有效值 P（frontmatter），
 *   任意一侧显式写 0 即一票否决关闭该维度，否则取 P ?? M 再叠加模型 damping 阻尼倍率。
 */
import type { PersonaPacingOverrides } from "./prompt/index.ts";
import type { FieldCheck } from "./fish-config.ts";
import { coerceNumericInput, isPlainObject } from "./fish-config-schema.ts";

export interface StylePacingModelOverride {
  enabled?: boolean;
  opportunistic?: boolean;
  ngramDedup?: boolean;
  watermarkTighten?: boolean;
  damping?: number;
  shortOpener?: number;
  shortClauseTarget?: number;
  catchphraseMaxRate?: number;
  catchphraseMaxStreak?: number;
  cooldown?: number;
}

export interface StylePacingConfig {
  enabled: boolean;
  opportunistic: boolean;
  ngramDedup: boolean;
  watermarkTighten: boolean;
  damping: number;
  shortOpener?: number;
  shortClauseTarget?: number;
  catchphraseMaxRate: number;
  catchphraseMaxStreak?: number;
  cooldown: number;
  byModel: Record<string, StylePacingModelOverride>;
}

export interface ResolvedStylePacing {
  readonly enabled: boolean;
  readonly opportunistic: boolean;
  readonly ngramDedup: boolean;
  readonly watermarkTighten: boolean;
  readonly damping: number;
  readonly shortOpener: number;
  readonly shortClauseTarget: number;
  readonly catchphraseMaxRate: number;
  readonly catchphraseMaxStreak: number;
  readonly cooldown: number;
}

export const DEFAULT_STYLE_PACING: StylePacingConfig = {
  enabled: true,
  opportunistic: true,
  ngramDedup: true,
  watermarkTighten: true,
  damping: 1,
  catchphraseMaxRate: 0.55,
  cooldown: 2,
  byModel: {},
};

export const STYLE_PACING_MODEL_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "opportunistic",
  "ngramDedup",
  "watermarkTighten",
  "damping",
  "shortOpener",
  "shortClauseTarget",
  "catchphraseMaxRate",
  "catchphraseMaxStreak",
  "cooldown",
]);

const STYLE_PACING_TOP_KEYS: ReadonlySet<string> = new Set([...STYLE_PACING_MODEL_KEYS, "byModel"]);
const MODEL_PATTERN_RE = /^[A-Za-z0-9._-]+(?:\/(?:\*|[A-Za-z0-9._:@-]+))?$/;
const SECRET_KEY_RE = /^(?:api[_-]?key|key|secret|token|password|passwd|credential|access|refresh|access[_-]?token|refresh[_-]?token|access[_-]?key)$/i;

function hasSecretKeyInBlock(raw: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(raw)) {
    if (SECRET_KEY_RE.test(k)) return true;
    if (k === "byModel" && isPlainObject(v)) {
      for (const sub of Object.values(v)) {
        if (isPlainObject(sub) && hasSecretKeyInBlock(sub)) return true;
      }
    } else if (isPlainObject(v) && hasSecretKeyInBlock(v)) {
      return true;
    }
  }
  return false;
}

function checkNumberRange(
  raw: unknown,
  min: number,
  max: number,
  integer: boolean,
): number | undefined {
  const num = coerceNumericInput(raw);
  if (typeof num !== "number" || !Number.isFinite(num)) return undefined;
  if (integer && !Number.isInteger(num)) return undefined;
  if (num < min || num > max) return undefined;
  return num;
}

function parseOverrideFields(
  src: Record<string, unknown>,
  prefix: string,
  allowedKeys: ReadonlySet<string>,
  problems: string[],
): { parsed: StylePacingModelOverride; validCount: number; inputCount: number } {
  const parsed: StylePacingModelOverride = {};
  let validCount = 0;
  let inputCount = 0;

  for (const [key, val] of Object.entries(src)) {
    if (key === "byModel" && allowedKeys.has("byModel")) continue;
    inputCount += 1;
    if (!allowedKeys.has(key)) {
      problems.push(`${prefix}.${key} 不是受控字段，已忽略`);
      continue;
    }
    if (key === "enabled" || key === "opportunistic" || key === "ngramDedup" || key === "watermarkTighten") {
      if (typeof val === "boolean") {
        parsed[key] = val;
        validCount += 1;
      } else {
        problems.push(`${prefix}.${key} 必须是 true/false，已忽略`);
      }
      continue;
    }
    if (key === "damping") {
      const n = checkNumberRange(val, 0.2, 3, false);
      if (n !== undefined) {
        parsed.damping = n;
        validCount += 1;
      } else {
        problems.push(`${prefix}.damping 必须是 0.2–3 的数字，已忽略`);
      }
      continue;
    }
    if (key === "shortOpener" || key === "shortClauseTarget" || key === "catchphraseMaxRate") {
      const n = checkNumberRange(val, 0, 1, false);
      if (n !== undefined) {
        parsed[key] = n;
        validCount += 1;
      } else {
        problems.push(`${prefix}.${key} 必须是 0–1 的数字，已忽略`);
      }
      continue;
    }
    if (key === "catchphraseMaxStreak" || key === "cooldown") {
      const n = checkNumberRange(val, 0, 10, true);
      if (n !== undefined) {
        parsed[key] = n;
        validCount += 1;
      } else {
        problems.push(`${prefix}.${key} 必须是 0–10 的整数，已忽略`);
      }
    }
  }
  return { parsed, validCount, inputCount };
}

/** 校验 fish.config.json 的 `stylePacing` 热配置块。 */
export function checkStylePacing(raw: unknown): FieldCheck<StylePacingConfig> {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "stylePacing 必须是对象" };
  }
  if (hasSecretKeyInBlock(raw)) {
    return { ok: false, reason: "stylePacing 禁止写入凭据键（apiKey / token / secret 等）" };
  }
  const problems: string[] = [];
  const { parsed, validCount, inputCount } = parseOverrideFields(raw, "stylePacing", STYLE_PACING_TOP_KEYS, problems);
  let totalValid = validCount;
  let totalInput = inputCount;

  const byModel: Record<string, StylePacingModelOverride> = {};
  if (raw["byModel"] !== undefined) {
    totalInput += 1;
    if (!isPlainObject(raw["byModel"])) {
      problems.push("stylePacing.byModel 必须是对象，已忽略");
    } else {
      const entries = Object.entries(raw["byModel"]);
      if (entries.length === 0) {
        totalValid += 1;
      } else {
        let validModelCount = 0;
        for (const [pattern, rawOv] of entries) {
          const trimmed = pattern.trim();
          if (!MODEL_PATTERN_RE.test(trimmed)) {
            problems.push(`stylePacing.byModel 含非法模型键「${pattern}」（仅支持 provider / provider/* / provider/modelId），已忽略`);
            continue;
          }
          if (!isPlainObject(rawOv)) {
            problems.push(`stylePacing.byModel.${trimmed} 必须是对象，已忽略`);
            continue;
          }
          const sub = parseOverrideFields(rawOv, `stylePacing.byModel.${trimmed}`, STYLE_PACING_MODEL_KEYS, problems);
          if (sub.inputCount === 0 || sub.validCount > 0) {
            byModel[trimmed] = sub.parsed;
            validModelCount += 1;
          }
        }
        if (validModelCount > 0) totalValid += 1;
      }
    }
  }

  if (totalInput > 0 && totalValid === 0) {
    return { ok: false, reason: problems.join("；") || "stylePacing 全部字段非法" };
  }

  const value: StylePacingConfig = {
    enabled: parsed.enabled ?? DEFAULT_STYLE_PACING.enabled,
    opportunistic: parsed.opportunistic ?? DEFAULT_STYLE_PACING.opportunistic,
    ngramDedup: parsed.ngramDedup ?? DEFAULT_STYLE_PACING.ngramDedup,
    watermarkTighten: parsed.watermarkTighten ?? DEFAULT_STYLE_PACING.watermarkTighten,
    damping: parsed.damping ?? DEFAULT_STYLE_PACING.damping,
    ...(parsed.shortOpener !== undefined ? { shortOpener: parsed.shortOpener } : {}),
    ...(parsed.shortClauseTarget !== undefined ? { shortClauseTarget: parsed.shortClauseTarget } : {}),
    catchphraseMaxRate: parsed.catchphraseMaxRate ?? DEFAULT_STYLE_PACING.catchphraseMaxRate,
    ...(parsed.catchphraseMaxStreak !== undefined ? { catchphraseMaxStreak: parsed.catchphraseMaxStreak } : {}),
    cooldown: parsed.cooldown ?? DEFAULT_STYLE_PACING.cooldown,
    byModel,
  };
  return { ok: true, value, ...(problems.length > 0 ? { problems } : {}) };
}

/** 折叠 config set 点路径中含 `.` 的模型 ID（如 `byModel.zai-coding-cn/glm-5.3-flash.damping`）。 */
export function normalizeStylePacingSetPath(segments: readonly string[]): string[] {
  if (segments[0] !== "byModel" || segments.length <= 2) return [...segments];
  const last = segments[segments.length - 1]!;
  if (segments.length >= 3 && STYLE_PACING_MODEL_KEYS.has(last)) {
    return ["byModel", segments.slice(1, -1).join("."), last];
  }
  return ["byModel", segments.slice(1).join(".")];
}

const clamp01 = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;

function mergeModelOverride(
  byModel: Record<string, StylePacingModelOverride> | undefined,
  activeModel: { readonly providerId: string; readonly modelId: string } | undefined,
): StylePacingModelOverride {
  if (!byModel || !activeModel?.providerId) return {};
  const p = activeModel.providerId;
  const exact = activeModel.modelId ? `${p}/${activeModel.modelId}` : undefined;
  return {
    ...(byModel[p] ?? {}),
    ...(byModel[`${p}/*`] ?? {}),
    ...(exact ? (byModel[exact] ?? {}) : {}),
  };
}

/** 正交合成 `(模型配置, 人格 frontmatter)`：布尔归模型，数值任一侧写 0 一票否决，非零叠加模型 damping。 */
export function resolveStylePacing(
  config: {
    readonly stylePacing?: StylePacingConfig;
    readonly shortOpenerProbability: number;
    readonly conciseReplyProbability: number;
    readonly catchphraseMaxStreak: number;
  },
  activeModel: { readonly providerId: string; readonly modelId: string } | undefined,
  persona?: PersonaPacingOverrides,
): ResolvedStylePacing {
  const sp = config.stylePacing ?? DEFAULT_STYLE_PACING;
  const ov = mergeModelOverride(sp.byModel, activeModel);
  const damping = ov.damping ?? sp.damping;

  const mShortOpener = ov.shortOpener ?? sp.shortOpener ?? config.shortOpenerProbability;
  const pShortOpener = persona?.shortOpener;
  const shortOpener =
    mShortOpener === 0 || pShortOpener === 0 ? 0 : clamp01((pShortOpener ?? mShortOpener) * damping);

  const mShortClause = ov.shortClauseTarget ?? sp.shortClauseTarget ?? config.conciseReplyProbability;
  const pShortClause = persona?.shortClauseTarget ?? persona?.conciseReply;
  const shortClauseTarget =
    mShortClause === 0 || pShortClause === 0 ? 0 : clamp01((pShortClause ?? mShortClause) * damping);

  const mCpRate = ov.catchphraseMaxRate ?? sp.catchphraseMaxRate;
  const pCpRate = persona?.catchphraseMaxRate;
  const catchphraseMaxRate =
    mCpRate === 0 || pCpRate === 0 ? 0 : clamp01((pCpRate ?? mCpRate) / damping);

  const mCpStreak = ov.catchphraseMaxStreak ?? sp.catchphraseMaxStreak ?? config.catchphraseMaxStreak;
  const pCpStreak = persona?.catchphraseMaxStreak;
  const catchphraseMaxStreak =
    mCpStreak === 0 || pCpStreak === 0 ? 0 : Math.max(1, Math.round((pCpStreak ?? mCpStreak) / damping));

  return {
    enabled: ov.enabled ?? sp.enabled,
    opportunistic: ov.opportunistic ?? sp.opportunistic,
    ngramDedup: ov.ngramDedup ?? sp.ngramDedup,
    watermarkTighten: ov.watermarkTighten ?? sp.watermarkTighten,
    damping,
    shortOpener,
    shortClauseTarget,
    catchphraseMaxRate,
    catchphraseMaxStreak,
    cooldown: ov.cooldown ?? sp.cooldown,
  };
}
