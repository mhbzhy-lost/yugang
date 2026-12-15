/**
 * fish.config.json 字段校验的声明式底座（pi-schema）。
 *
 * 分工：这里只有机制——单个值的 schema 校验（checkBySchema）、软校验对象块（checkSoftObjectBlock）
 * 与凭据键扫描（findCredentialKey）；各字段的区间、告警文案与默认合并（finalize）仍写在
 * fish-config.ts 的字段规格里，config 工具与 parseFile 共用那一份。
 *
 * 三条不变量：
 *  - 数字串兼容只认非空数字串（coerceNumericInput）：`"10"` 转数，`""` / `"   "` / 非数字串原样交给
 *    pi-schema 拒绝，绝不能被 `Number("")` 悄悄变成 0；
 *  - 告警字面带完整点路径：config 工具靠「告警包含这次写入的目标路径」判定 set 是否命中非法值
 *    （tool.ts 的 targetProblem 子串匹配），文案里的路径不能省，否则非法值会被静默回默认后照常落盘；
 *  - 凭据红线先于一切形状校验：块内任何一层出现凭据样键名就整块拒绝，不当「未知键」放过。
 */
import { compile, type Schema, type Validator } from "@earendil-works/pi-schema";
import type { FieldCheck } from "./fish-config.ts";

/** 凭据样键名（大小写不敏感的子串）：apiKey / key / token / access / refresh / secret。 */
const CREDENTIAL_KEY_RE = /apikey|key|token|access|refresh|secret/i;

/** 凭据键扫描的深度封顶：只为防环形对象，JSON 来源的数据到不了这么深。 */
const CREDENTIAL_SCAN_MAX_DEPTH = 16;

/** schema → 编译后的 validator：同一份 schema 对象（模块级常量或每次新建的）只编译一次。 */
const validatorCache = new WeakMap<object, Validator<unknown>>();

function validatorFor<T>(schema: Schema<T>): Validator<T> {
  let validator = validatorCache.get(schema);
  if (validator === undefined) {
    validator = compile(schema);
    validatorCache.set(schema, validator);
  }
  return validator as Validator<T>;
}

/** plain object（非 null、非数组的对象）；JSON 来源的配置值只认这一种。 */
export function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === "object" && !Array.isArray(raw);
}

/**
 * 数字串兼容的预处理：非空数字串转成数（`"10"` → 10、`" 12.5 "` → 12.5），其余原样返回。
 * 空串 / 空白串故意不转（`Number("")` 会得到 0），非数字串转成 NaN 后由 pi-schema 的 num()/int() 拒绝。
 */
export function coerceNumericInput(raw: unknown): unknown {
  if (typeof raw === "string" && raw.trim() !== "") return Number(raw);
  return raw;
}

/** 字符串预处理：去掉首尾空白；非字符串原样返回（交给 schema 报类型错）。 */
export function trimStringInput(raw: unknown): unknown {
  return typeof raw === "string" ? raw.trim() : raw;
}

/**
 * 用 pi-schema 校验单个值：失败统一报 `reason`（完整中文告警，不含结尾「，已忽略」）；
 * 成功返回规整后的值（可选 `normalize`，如 `Math.floor`）。validator 只编译一次。
 */
export function checkBySchema<T>(
  schema: Schema<T>,
  reason: string,
  options?: {
    readonly preprocess?: (raw: unknown) => unknown;
    readonly normalize?: (v: T) => T;
  },
): (raw: unknown) => FieldCheck<T> {
  const validator = validatorFor(schema);
  const preprocess = options?.preprocess;
  const normalize = options?.normalize;
  return (raw) => {
    const input = preprocess ? preprocess(raw) : raw;
    if (!validator.check(input)) return { ok: false, reason };
    return { ok: true, value: normalize ? normalize(input) : input };
  };
}

/** 软校验块里单个受控键的规格：schema 声明形状，`reason` 是校验失败时原样追加的完整点路径告警。 */
export interface SoftFieldSpec<T> {
  readonly schema: Schema<T>;
  readonly reason: string;
  readonly preprocess?: (raw: unknown) => unknown;
  readonly normalize?: (v: T) => T;
}

/** 按 SoftFieldSpec 校验单个值（checkSoftObjectBlock 内部同款；自定义钩子复用它处理嵌套的同款字段）。 */
export function checkSoftField<T>(spec: SoftFieldSpec<T>, raw: unknown): FieldCheck<T> {
  return checkBySchema(spec.schema, spec.reason, { preprocess: spec.preprocess, normalize: spec.normalize })(raw);
}

/**
 * 无法用单个 schema 表达的受控键（数组逐项剔除、按群覆盖表……）走自定义钩子：
 * 拿到键的完整点路径前缀（`块名.键名`）自己往 `problems` 里追加精确告警；
 * `valid: false` = 该键不计入有效字段也不写入结果；`value` 省略 = 有效但没有可写入的值（如空表合并后无差异）。
 */
export type SoftCustomField = (raw: unknown, prefix: string, problems: string[]) => { readonly valid: boolean; readonly value?: unknown };

export interface SoftBlockOptions<T, R> {
  /** 把合法字段的局部对象合并成最终值（通常是把默认表铺底）。 */
  readonly finalize: (partial: Partial<T>) => R;
  /** 设了就要求至少一个有效字段：零有效时整块拒绝，有告警则把明细用「；」拼进括号。 */
  readonly requireAtLeastOne?: { readonly emptyReason: string; readonly withProblemsPrefix: string };
  /** 先扫凭据样键名（见 findCredentialKey），命中整块拒绝。 */
  readonly scanCredentials?: boolean;
  /** 非对象时的拒绝文案，缺省 `${blockName} 必须是对象`。 */
  readonly notObjectReason?: string;
  /** 自定义键钩子，按键名命中；命中的键跳过 schema 校验。 */
  readonly customFields?: Readonly<Record<string, SoftCustomField>>;
}

/**
 * 软校验对象块（engage / ammo / video / news / drawRemote / slang 同款语义）：
 *  ① 非 plain object → 整块拒绝；
 *  ② `scanCredentials` 时先扫凭据样键名，命中整块拒绝并报 `${leak} 不得写入 fish.config.json，凭据放 config/auth.json`；
 *  ③ 按 `fields` 声明顺序逐键校验（值缺席的键跳过）：`customFields` 命中走钩子，否则 `preprocess` → `Validator.check`
 *     → 可选 `normalize`；失败按 `reason` 原样追加告警且不写入结果，成功才算一个有效字段；
 *  ④ 未声明的键追加 `${blockName}.${k} 不是受控字段，已忽略`；
 *  ⑤ 设了 `requireAtLeastOne` 且零有效字段：有告警报 `${withProblemsPrefix}（${problems.join("；")}）`，否则报 `emptyReason`；
 *  ⑥ 否则 `{ ok: true, value: finalize(partial) }`，告警非空时附带 `problems`。
 */
export function checkSoftObjectBlock<T extends object, R = Partial<T>>(
  blockName: string,
  fields: { [K in keyof T]: SoftFieldSpec<Exclude<T[K], undefined>> },
  options: SoftBlockOptions<T, R>,
): (raw: unknown) => FieldCheck<R> {
  const specs: ReadonlyArray<readonly [string, SoftFieldSpec<unknown>]> = Object.entries(fields);
  const validators = new Map<string, Validator<unknown>>();
  for (const [key, spec] of specs) validators.set(key, validatorFor(spec.schema));
  const known = new Set<string>(validators.keys());
  const notObjectReason = options.notObjectReason ?? `${blockName} 必须是对象`;

  return (raw) => {
    if (!isPlainObject(raw)) return { ok: false, reason: notObjectReason };
    if (options.scanCredentials) {
      const leak = findCredentialKey(raw, blockName);
      if (leak !== undefined) return { ok: false, reason: `${leak} 不得写入 fish.config.json，凭据放 config/auth.json` };
    }

    const partial: Record<string, unknown> = {};
    const problems: string[] = [];
    let any = false;
    for (const [key, spec] of specs) {
      const value = raw[key];
      if (value === undefined) continue;
      const custom = options.customFields?.[key];
      if (custom) {
        const result = custom(value, `${blockName}.${key}`, problems);
        if (!result.valid) continue;
        any = true;
        if (result.value !== undefined) partial[key] = result.value;
        continue;
      }
      const input = spec.preprocess ? spec.preprocess(value) : value;
      if (!validators.get(key)!.check(input)) {
        problems.push(spec.reason);
        continue;
      }
      any = true;
      partial[key] = spec.normalize ? spec.normalize(input) : input;
    }
    for (const key of Object.keys(raw)) {
      if (!known.has(key)) problems.push(`${blockName}.${key} 不是受控字段，已忽略`);
    }
    if (options.requireAtLeastOne && !any) {
      const { emptyReason, withProblemsPrefix } = options.requireAtLeastOne;
      return { ok: false, reason: problems.length > 0 ? `${withProblemsPrefix}（${problems.join("；")}）` : emptyReason };
    }
    return { ok: true, value: options.finalize(partial as Partial<T>), ...(problems.length > 0 ? { problems } : {}) };
  };
}

/**
 * 在块里递归找第一个像凭据的键，返回它相对块根的点路径（如 drawRemote.models.apiKey）；没有返回 undefined。
 * 顶层与嵌套层都要扫，所以不写死层数；深度封顶（CREDENTIAL_SCAN_MAX_DEPTH）只为防环形对象。
 * 数组也要下探（Object.entries 对数组给出索引键，路径形如 `demo.models.0.apiKey`）：凭据键嵌在数组元素里同样命中。
 */
export function findCredentialKey(raw: unknown, prefix: string, depth = 0): string | undefined {
  if (!raw || typeof raw !== "object" || depth > CREDENTIAL_SCAN_MAX_DEPTH) return undefined;
  for (const [key, child] of Object.entries(raw)) {
    const at = `${prefix}.${key}`;
    if (CREDENTIAL_KEY_RE.test(key)) return at;
    const nested = findCredentialKey(child, at, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}
