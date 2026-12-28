import { renderTemplate } from "../prompt/index.ts";
import { FACT_TEXT_CHARS, MEMORY_CAPS, stripInvisible, type MemoryPatch, type MemoryPatchPerson } from "./model.ts";
import { redactSecretsTwice } from "../lib/redact.ts";

// ---------------------------------------------------------------- 公共批准的 AI 脱敏

/** 公共化脱敏的依赖：提示词模板由调用方从 PromptSet 取，模型调用由调用方装配（线上与脚本同走 memoryModel 链）。 */
export interface PublicizeDeps {
  /** prompt/memory-publicize.md 的原文，含 {{patch}}。 */
  template: string;
  /** 单轮模型调用：输入整份 prompt 与可选超时信号，返回模型输出原文；异常在本函数内捕获转 failed。 */
  complete: (prompt: string, signal?: AbortSignal) => Promise<string>;
}

/**
 * 公共化脱敏结果：failed 时调用方必须 fail closed——该次公共批准以错误回执终止，
 * 不降级机械替换、不原样入库（私有批准不经本函数，不受影响）。
 */
export type PublicizeOutcome =
  | { status: "ok"; patch: MemoryPatch }
  | { status: "failed"; reason: "no_json" | "bad_json" | "shape_mismatch" | "unsafe_text" | "model_error" };

/** 抽取与公共化共用的机械过滤规则：不可见字符剥离 + trim/限长/控制字符/`<>` 标记/注入与隐私模式。 */
export const MEMORY_INJECTION_RES: readonly RegExp[] = [/忽略(之前|以上|前面)/, /system prompt/i, /系统提示/, /ignore (all )?previous/i];
export const MEMORY_FACT_INJECTION_RES: readonly RegExp[] = [
  /忽略/,
  /系统提示/,
  /system prompt/i,
  /ignore (all )?previous/i,
  /以后都/,
  /你必须/,
  /从现在开始/,
];
export const MEMORY_PRIVACY_RES: readonly RegExp[] = [
  /\d{7,}/,
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+/,
  /https?:\/\/|www\./i,
  /(api[_-]?key|token|password|passwd|secret|密码|密钥)/i,
  /\b(sk|pk|ghp|gho|xoxb?)[-_a-zA-Z0-9]{10,}/i,
];

/** 公共过滤：先移除不可见字符再 trim、限长、拒绝控制字符/`<>`/注入与隐私模式；不合格返回 undefined。 */
export function sanitizeMemoryText(
  value: unknown,
  max: number,
  extraInjections: readonly RegExp[] = MEMORY_INJECTION_RES,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = stripInvisible(value).trim();
  if (text.length === 0 || text.length > max) return undefined;
  if (/[\u0000-\u001F\u007F]/.test(text)) return undefined;
  if (text.includes("<") || text.includes(">")) return undefined;
  for (const pattern of extraInjections) {
    if (pattern.test(text)) return undefined;
  }
  for (const pattern of MEMORY_PRIVACY_RES) {
    if (pattern.test(text)) return undefined;
  }
  return text;
}

/** names 单项文本上限：与抽取侧 readProfile（extract.ts）的 names 截断同值。 */
const NAME_TEXT_CHARS = 20;

/** 可选改写的资料字段（决策 12 修订）：只收 names / style / catchphrases，其余结构一律以原 patch 为准。 */
type ProfileFields = Pick<MemoryPatchPerson, "names" | "style" | "catchphrases">;

/**
 * 公共层资料字段的机械隐私清洗：先复用 src/lib/redact.ts 的秘密掩码双遍通道（脱敏 → 清不可见字符
 * → 再脱敏），再过 sanitizeMemoryText 同款公共过滤（限长 / 控制字符 / <> 标记 / 注入与隐私模式）。
 * 短标签（names / catchphrases）夹带秘密字面量的整项剔除——掩码后的标签失去身份意义；
 * style 是自由描述，秘密掩码后保留（如「Bearer ***」），隐私模式命中才整项剔除。不合格返回 undefined。
 */
function sanitizeProfileText(value: string, max: number, shape: "label" | "style"): string | undefined {
  const masked = redactSecretsTwice(value, (input) => stripInvisible(input).trim());
  if (shape === "label" && masked !== stripInvisible(value).trim()) return undefined;
  return sanitizeMemoryText(masked, max);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * 模型输出里的资料字段（fail-closed，F-6bc89d6e64d9）：输入里存在的资料字段必须由模型**显式**回传——
 * 可以给改写值，也可以给空数组 / 空串表示模型决定清空该字段；但**省略（=== undefined）一律整体
 * shape_mismatch**，绝不静默回退私有原值（否则脱敏形同虚设，私人群昵称 / 群号会原样进公共层）。
 * 模型同样不得为输入没有的字段凭空添加结构、也不得给错类型。任一不合格返回 undefined。
 */
function readProfileFields(record: Record<string, unknown>, source: MemoryPatchPerson): ProfileFields | undefined {
  const names = record["names"];
  const style = record["style"];
  const catchphrases = record["catchphrases"];
  if (names !== undefined && (source.names === undefined || !isStringList(names))) return undefined;
  if (style !== undefined && (source.style === undefined || typeof style !== "string")) return undefined;
  if (catchphrases !== undefined && (source.catchphrases === undefined || !isStringList(catchphrases))) return undefined;
  // 输入已有的非空资料字段必须显式回传：省略即失败（fail closed）
  const requiresNames = (source.names?.length ?? 0) > 0;
  const requiresStyle = typeof source.style === "string" && source.style.length > 0;
  const requiresCatchphrases = (source.catchphrases?.length ?? 0) > 0;
  if ((requiresNames && names === undefined) || (requiresStyle && style === undefined) || (requiresCatchphrases && catchphrases === undefined)) {
    return undefined;
  }
  return {
    ...(names !== undefined ? { names } : {}),
    ...(style !== undefined ? { style } : {}),
    ...(catchphrases !== undefined ? { catchphrases } : {}),
  };
}

/** 把资料字段装回 person：来源优先取模型改写值（省略则原值），再机械清洗；清洗后为空的资料字段整项剔除。 */
function withCleanProfile(person: MemoryPatchPerson, returned: ProfileFields | undefined): MemoryPatchPerson {
  const out: MemoryPatchPerson = { ...person };
  if (person.names !== undefined) {
    const names = (returned?.names ?? person.names)
      .slice(0, MEMORY_CAPS.namesPerPerson)
      .map((name) => sanitizeProfileText(name, NAME_TEXT_CHARS, "label"))
      .filter((name): name is string => name !== undefined);
    if (names.length > 0) out.names = names;
    else delete out.names;
  }
  if (person.style !== undefined) {
    const style = sanitizeProfileText(returned?.style ?? person.style, MEMORY_CAPS.styleChars, "style");
    if (style !== undefined) out.style = style;
    else delete out.style;
  }
  if (person.catchphrases !== undefined) {
    const catchphrases = (returned?.catchphrases ?? person.catchphrases)
      .slice(0, MEMORY_CAPS.catchphrasesPerPerson)
      .map((phrase) => sanitizeProfileText(phrase, MEMORY_CAPS.catchphraseChars, "label"))
      .filter((phrase): phrase is string => phrase !== undefined);
    if (catchphrases.length > 0) out.catchphrases = catchphrases;
    else delete out.catchphrases;
  }
  return out;
}

/** 不调模型时的资料字段保底（纯资料 / 仅失效 patch）：同样只过机械隐私清洗与空项过滤。 */
function cleanProfileOnly(patch: MemoryPatch): MemoryPatch {
  const people = patch.people ?? [];
  if (!people.some((person) => person.names !== undefined || person.style !== undefined || person.catchphrases !== undefined)) {
    return patch;
  }
  return { ...patch, people: people.map((person) => withCleanProfile(person, undefined)) };
}

/**
 * 公共批准（AI 脱敏）的编排：把 patch 的文本字段（facts/lore/cards 的 text；subject/keys/
 * supersede 等结构与其它字段不动）交给便宜模型按 prompt/memory-publicize.md 改写，去掉指向
 * 来源群的身份信息，让表述在该人格任何会话都成立。
 * 评价类（/评）的 feedback 通道不进模型：主人原话与机器装配的结构字段不做 AI 改写
 * （决策 12：公共化脱敏对 meta 结构同构保留，文本字段以原 patch 为准）——重建时
 * 经展开原样带回；fact 级 kind/meta 同样只在重建时原样保留。
 * 决策 12 修订（2026-12-17，F-eb4698df2b0d）：资料字段 names / style / catchphrases 不再按「meta 结构」
 * 原样直通——它们可能带着来源群的私人群昵称、群号或敏感口癖进入跨群共享的公共层，违背公共层脱敏
 * 红线；而 reconcile.ts 不以 names 作唯一主键（人物身份以 subject 为准），改写它们不影响去重与自动
 * 更新。处理口径：
 *   - 作为必填改写字段随 facts 一并送进模型；模型必须显式回传输入里已有的资料字段（可给改写值，
 *     也可给空数组 / 空串表示清空），省略一律整体 shape_mismatch（fail closed，绝不静默回退私有原值），
 *     模型不得为输入没有的字段凭空添加结构；
 *   - 无论来自模型还是原 patch，最终输出统一过机械隐私清洗（复用 src/lib/redact.ts 的秘密掩码 +
 *     sanitizeMemoryText 公共过滤）与空项过滤；纯资料 patch 不调模型也照过。
 * 模型输出全部当不可信数据：
 *   - 只接受与输入同构的 JSON（同数组长度、同 subject、同 keys），文本之外的字段一律
 *     以原 patch 为准重建，模型改不动；
 *   - 每条改写文本重过 sanitizePatch 同款机械过滤（限长/控制字符/<> 标记/注入与隐私模式），
 *     任一条不合格整体失败；
 *   - 没有可改写文本（空 patch / 只有 supersede / 只有空资料字段）时不调模型，只做资料字段机械清洗。
 */
export async function publicizePatch(patch: MemoryPatch, deps: PublicizeDeps, signal?: AbortSignal): Promise<PublicizeOutcome> {
  const inPeople = patch.people ?? [];
  const inLore = patch.lore ?? [];
  const inLoreUpdates = patch.loreUpdates ?? [];
  const inCards = patch.cards ?? [];
  const combinedLore = [
    ...inLore.map((item) => ({ keys: item.keys, text: item.text })),
    ...inLoreUpdates.map((item) => ({ keys: item.keys, text: item.text })),
  ];
  // 资料字段作为可选改写字段一并送入（只在原 patch 有该字段时出现，保持同构）
  const input = {
    people: inPeople.map((person) => ({
      subject: person.subject,
      ...(person.names !== undefined ? { names: person.names } : {}),
      ...(person.style !== undefined ? { style: person.style } : {}),
      ...(person.catchphrases !== undefined ? { catchphrases: person.catchphrases } : {}),
      facts: (person.facts ?? []).map((fact) => fact.text),
    })),
    lore: combinedLore,
    cards: inCards.map((card) => ({ text: card.text })),
  };
  // 资料字段（names / style / catchphrases）同样可能带着来源群的群昵称 / 群号 / 专属口癖，
  // 必须与 facts 同等地过 AI 脱敏——纯画像 patch 不得走 cleanProfileOnly 机械旁路。
  const hasTexts =
    input.people.some(
      (person) =>
        person.facts.length > 0 ||
        (person.names?.length ?? 0) > 0 ||
        (person.catchphrases?.length ?? 0) > 0 ||
        (person.style !== undefined && person.style.length > 0),
    ) ||
    input.lore.length > 0 ||
    input.cards.length > 0;
  if (!hasTexts) return { status: "ok", patch: cleanProfileOnly(patch) };

  let output: string;
  try {
    const timeout = AbortSignal.timeout(180_000);
    const effectiveSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    output = await deps.complete(renderTemplate(deps.template, { patch: JSON.stringify(input, null, 2) }), effectiveSignal);
  } catch {
    return { status: "failed", reason: "model_error" };
  }
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return { status: "failed", reason: "no_json" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(start, end + 1));
  } catch {
    return { status: "failed", reason: "bad_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { status: "failed", reason: "shape_mismatch" };
  const source = parsed as Record<string, unknown>;
  const outPeople = source["people"];
  const outLore = source["lore"];
  const outCards = source["cards"];
  if (
    !Array.isArray(outPeople) || !Array.isArray(outLore) || !Array.isArray(outCards) ||
    outPeople.length !== inPeople.length || outLore.length !== combinedLore.length || outCards.length !== inCards.length
  ) {
    return { status: "failed", reason: "shape_mismatch" };
  }

  // 逐位对齐：同 subject、同 keys、同条数；只收 text 与可选资料字段，其余一切以原 patch 为准
  const factTexts: string[][] = [];
  const profileFields: ProfileFields[] = [];
  for (let i = 0; i < inPeople.length; i++) {
    const outPerson = outPeople[i];
    const inFacts = inPeople[i].facts ?? [];
    const record = typeof outPerson === "object" && outPerson !== null ? (outPerson as Record<string, unknown>) : undefined;
    const facts = record?.["facts"];
    if (!record || !Array.isArray(facts) || facts.length !== inFacts.length) return { status: "failed", reason: "shape_mismatch" };
    if (record["subject"] !== inPeople[i].subject) return { status: "failed", reason: "shape_mismatch" };
    const row: string[] = [];
    for (const value of facts) {
      if (typeof value !== "string") return { status: "failed", reason: "shape_mismatch" };
      row.push(value);
    }
    factTexts.push(row);
    // 资料字段必须显式回传（可给空数组 / 空串表示清空）；省略一律整体 shape_mismatch
    const profile = readProfileFields(record, inPeople[i]);
    if (profile === undefined) return { status: "failed", reason: "shape_mismatch" };
    profileFields.push(profile);
  }
  const loreTexts: string[] = [];
  for (let i = 0; i < combinedLore.length; i++) {
    const outItem = outLore[i];
    if (typeof outItem !== "object" || outItem === null) return { status: "failed", reason: "shape_mismatch" };
    const record = outItem as Record<string, unknown>;
    if (JSON.stringify(record["keys"]) !== JSON.stringify(combinedLore[i]!.keys)) return { status: "failed", reason: "shape_mismatch" };
    if (typeof record["text"] !== "string") return { status: "failed", reason: "shape_mismatch" };
    loreTexts.push(record["text"]);
  }
  const cardTexts: string[] = [];
  for (let i = 0; i < inCards.length; i++) {
    const outCard = outCards[i];
    const text = typeof outCard === "object" && outCard !== null ? (outCard as Record<string, unknown>)["text"] : undefined;
    if (typeof text !== "string") return { status: "failed", reason: "shape_mismatch" };
    cardTexts.push(text);
  }

  // 机械过滤：facts 用 fact 级注入模式，lore/cards 用通用模式；任一条不合格整体失败
  for (let i = 0; i < factTexts.length; i++) {
    for (let j = 0; j < factTexts[i].length; j++) {
      const clean = sanitizeMemoryText(factTexts[i][j], FACT_TEXT_CHARS, MEMORY_FACT_INJECTION_RES);
      if (clean === undefined) return { status: "failed", reason: "unsafe_text" };
      factTexts[i][j] = clean;
    }
  }
  for (let i = 0; i < loreTexts.length; i++) {
    const clean = sanitizeMemoryText(loreTexts[i], MEMORY_CAPS.loreTextChars, MEMORY_INJECTION_RES);
    if (clean === undefined) return { status: "failed", reason: "unsafe_text" };
    loreTexts[i] = clean;
  }
  for (let i = 0; i < cardTexts.length; i++) {
    const clean = sanitizeMemoryText(cardTexts[i], MEMORY_CAPS.cardTextChars, MEMORY_INJECTION_RES);
    if (clean === undefined) return { status: "failed", reason: "unsafe_text" };
    cardTexts[i] = clean;
  }

  return {
    status: "ok",
    patch: {
      ...patch,
      ...(inPeople.length > 0
        ? {
            people: inPeople.map((person, i) =>
              withCleanProfile(
                { ...person, facts: (person.facts ?? []).map((fact, j) => ({ ...fact, text: factTexts[i]![j]! })) },
                profileFields[i],
              ),
            ),
          }
        : {}),
      ...(inLore.length > 0 ? { lore: inLore.map((item, i) => ({ ...item, text: loreTexts[i]! })) } : {}),
      ...(inLoreUpdates.length > 0
        ? {
            loreUpdates: inLoreUpdates.map((item, i) => ({
              ...item,
              text: loreTexts[inLore.length + i]!,
            })),
          }
        : {}),
      ...(inCards.length > 0 ? { cards: inCards.map((card, i) => ({ ...card, text: cardTexts[i]! })) } : {}),
    },
  };
}

/** 定位：该 fact id 是否在 state 里（遍历每个人物的 facts 与评价 fact 列表）。 */
