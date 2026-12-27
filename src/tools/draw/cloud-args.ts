/**
 * 云端画师（agents/draw）直出 11 键画图参数的确定性校验层（纯函数，零 LLM 调用）。
 *
 * 二级云端规划器拍平后，`draw` 的参数由画师子代理自己写；本模块只做机械校验与绑定：
 *  - 只认 11 个白名单键（双轨 + 可选 description 自然语言区 + ratio / ref / hd / fast + 角色卡 characters + 无卡角色 LoRA 兜底 character / clothes / shoes），
 *    绝不收 `model` / `style`（底模由热配置 drawMainBackend 决定，画师不得覆盖）；
 *  - `ref` 硬绑定白名单 `[...allowedExplicitRefs, ...sessionGenRefs]`（宿主核验过的参考图 + 本会话历史出图），杜绝路径编造；
 *  - 默认双轨底模 anima3.8b-wan 强校验 layout_prompt 必填 ≤2000；其它底模一律剥离 layout_prompt、只走单轨 prompt
 *    （layout_prompt 不过英文 / tag 闸，若保留会被 backends/anima3.8b 的 `layoutPrompt ?? prompt` 回落拿去覆盖画师的英文 prompt）；
 *  - 所有底模 `prompt` / `description` 纯英文硬闸，tag-only 底模再过 Danbooru 纯 tag 闸（description 非空直接拒）；
 *  - 已落盘角色卡的角色传 `character` 时抛 draw_card_prefer_characters（提示改走 characters），由画师自纠。
 *
 * 同文件收拢画师任务帧的两段纯文本附注：无卡角色 LoRA 按需召回块与历史上下文块，只拼入 user 消息、不进 systemPrompt。
 */
import { loadPromptText, renderPromptMessage, renderTemplate } from "../../prompt/index.ts";
import { normalizeKey, recallCharactersForQuery } from "../characters.ts";
import type { LocalDrawSnapshot, LocalDrawTurn } from "./local-llm.ts";
import { assertPureDanbooruTags, assertPureEnglishTags } from "./local-llm.ts";
import { getDrawBackend } from "./backends/registry.ts";
import type { DrawBackend } from "./backends/types.ts";
import { resolveCardBundle, type AvailableCardCatalog, type ResolvedCardBundle } from "./character-cards.ts";
import { DRAW_MODELS, isTagOnlyDrawBackend } from "./models.ts";
import { resolveDrawRequest, roleLoraTargetOf, type DrawArgs, type ResolvedDrawRequest } from "./prepare.ts";

export const MAIN_DRAW_BACKEND_ID = "anima3.8b-wan";
export const MAIN_DRAW_MAX_PROMPT_LENGTH = 2000;

/** 底模 id → 底模目录 key（一模型一独立管线，1:1）；未登记返回 undefined。 */
export function drawModelKeyOfBackend(backendId: string): string | undefined {
  for (const spec of DRAW_MODELS.values()) {
    if (spec.backendId === backendId) return spec.key;
  }
  return undefined;
}

/** 画师 `draw` 允许输出的顶层键（11 键）；`model` / `style` / RS 双人键一律剔除。 */
export const CLOUD_DRAW_ARG_KEYS = ["layout_prompt", "prompt", "description", "ratio", "ref", "hd", "fast", "characters", "character", "clothes", "shoes"] as const;
export type CloudDrawArgKey = (typeof CLOUD_DRAW_ARG_KEYS)[number];

/** `ref` 入参归一化：trim、去首尾方括号；空值归一为 undefined。 */
export function normalizeRefInput(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().replace(/^\[|\]$/g, "") ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 只保留 11 个白名单键；`characters` 仅允许 string[] 并映射到 DrawArgs.cardCharacters（与 RS 双人 `DrawArgs.characters` 严格分开）；
 * `character` 归一为非空字符串；可选字段的 `null` 一律归一为省略（OpenAI 兼容模型常把「没填」吐成 null，不该白耗画师的 argFailures）；
 * `model` / `style` 等一律静默丢弃；非对象一律拒绝。
 */
export function pickCloudDrawArgs(raw: unknown, messages: Record<string, string>): DrawArgs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("tool arguments must be a JSON object");
  const out: Record<string, unknown> = {};
  for (const key of CLOUD_DRAW_ARG_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const val = (raw as Record<string, unknown>)[key];
    if (key === "characters") {
      if (val === undefined || val === null || (Array.isArray(val) && val.length === 0)) continue;
      if (!Array.isArray(val)) throw new Error(messages["draw_card_characters_type"] ?? "draw_card_characters_type");
      const trimmed: string[] = [];
      for (const item of val) {
        if (typeof item !== "string" || !item.trim()) throw new Error(messages["draw_card_characters_type"] ?? "draw_card_characters_type");
        trimmed.push(item.trim());
      }
      out["cardCharacters"] = trimmed;
      continue;
    }
    if (key === "character") {
      if (val === undefined || val === null) continue;
      if (typeof val !== "string") throw new Error(messages["draw_character_type"] ?? "draw_character_type");
      const trimmed = val.trim();
      if (trimmed) out[key] = trimmed;
      continue;
    }
    if (val === null) continue;
    out[key] = val;
  }
  return out as unknown as DrawArgs;
}

export interface PrepareCloudDrawArgsInput {
  /** 画师直出的 11 键参数（`characters` 为 string[]；`model` / `style` 等一律在内部剔除）。 */
  readonly args: Readonly<Record<string, unknown>>;
  readonly messages: Record<string, string>;
  /** 当前底模（热配置 drawMainBackend；缺省 anima3.8b-wan）。 */
  readonly backendId?: string;
  readonly drawBackends?: ReadonlyMap<string, DrawBackend>;
  /** 宿主核验过的参考图白名单（派单 refs）；`ref` 只能落在这或 sessionGenRefs 内。 */
  readonly allowedExplicitRefs?: readonly string[];
  /** 本会话历史出图（drawSessions 各 turn.genRef）。 */
  readonly sessionGenRefs?: readonly string[];
  /** 已加载的角色卡目录（底模支持角色卡且本次非 ref 改图时传入）。 */
  readonly cardCatalog?: AvailableCardCatalog;
}

export interface PreparedCloudDrawArgs {
  readonly args: DrawArgs;
  readonly resolved: ResolvedDrawRequest;
  /** 写入增量历史的参数 JSON：剥掉 ref，cardCharacters 还原为 schema 键名 characters。 */
  readonly argsJson: string;
  readonly cardBundle?: ResolvedCardBundle;
}

/**
 * 确定性校验画师直出的 11 键参数并解析成可执行请求（零 LLM 调用）。任何一步失败都抛带具体原因的 Error，
 * 调用方原样作为工具错误返回给画师自纠。
 */
export function prepareCloudDrawArgs(input: PrepareCloudDrawArgsInput): PreparedCloudDrawArgs {
  const { messages } = input;
  const backendId = input.backendId ?? MAIN_DRAW_BACKEND_ID;
  const backend = getDrawBackend(backendId, input.drawBackends);
  if (!backend) throw new Error(messages["draw_backend_unknown"] ?? "draw_backend_unknown");

  // 0. 11 键白名单挑拣（model / style 等丢弃；characters → cardCharacters）
  // 1. ref 白名单硬绑定：只能引用宿主核验过的参考图或本会话历史出图；编造路径直接拒
  let args = bindRefWhitelist(pickCloudDrawArgs(input.args, messages), input.allowedExplicitRefs ?? [], input.sessionGenRefs ?? [], messages);
  // 2. 双轨：默认底模 layout_prompt 必填 ≤2000；其它底模无条件剥离 layout_prompt（不论是否为空）——它不过英文 / tag 闸，
  //    若保留会被 backends/anima3.8b 的 `layoutPrompt ?? prompt` 回落拿去覆盖画师的英文 prompt；非 Wan 本地管线只认单轨 prompt
  const isWan = backendId === MAIN_DRAW_BACKEND_ID;
  if (isWan) {
    const layoutPrompt = typeof args.layout_prompt === "string" ? args.layout_prompt.trim() : "";
    if (!layoutPrompt || layoutPrompt.length > MAIN_DRAW_MAX_PROMPT_LENGTH) {
      throw new Error(messages["draw_layout_prompt"] ?? "draw_layout_prompt");
    }
  } else {
    const { layout_prompt: _dropped, ...rest } = args;
    args = rest as DrawArgs;
  }
  if (typeof args.prompt !== "string" || !args.prompt.trim()) {
    throw new Error(messages["draw_prompt"] ?? "draw_prompt");
  }
  // 3. prompt / description 纯英文硬闸（所有底模）；tag-only 底模再过 Danbooru 纯 tag 闸（description 非空直接拒）
  assertPureEnglishTags(args, messages);
  if (isTagOnlyDrawBackend(backendId)) assertPureDanbooruTags(args, backendId);
  // 4. 已落盘角色卡的角色不得误降级为无卡 LoRA 兜底（d=0.75）：提示改走 characters（角色卡 d=0.40 更还原）
  const cardCatalog = input.cardCatalog;
  const cardKey = args.character !== undefined ? normalizeKey(args.character).replace(/ /g, "_") : undefined;
  if (args.ref === undefined && cardKey !== undefined && cardCatalog?.ready && cardCatalog.byKey.has(cardKey)) {
    throw new Error(renderTemplate(messages["draw_card_prefer_characters"] ?? "draw_card_prefer_characters", { key: cardKey }));
  }
  // 5. 全量解析（比例 / 能力 / 角色 LoRA / 互斥）
  const resolved = resolveDrawRequest(args, {
    messages,
    drawBackend: () => backendId,
    drawBackends: input.drawBackends,
    animaOnly: false,
    allowRef: true,
    maxPromptLength: MAIN_DRAW_MAX_PROMPT_LENGTH,
  });
  // 6. 角色卡绑定
  let cardBundle: ResolvedCardBundle | undefined;
  if (args.cardCharacters !== undefined) {
    if (!cardCatalog || !cardCatalog.ready || !resolved.backend.capabilities.characterCards) {
      throw new Error(messages["draw_card_unavailable"] ?? "draw_card_unavailable");
    }
    cardBundle = resolveCardBundle(args.cardCharacters, cardCatalog, messages);
  }
  // 写入增量历史的 argsJson 剥掉 ref，将 cardCharacters 还原为 schema 一致的 characters 键名，并保留 character / clothes / shoes
  const { ref: _ref, cardCharacters, ...restArgs } = args;
  const historyArgs = cardCharacters !== undefined ? { ...restArgs, characters: cardCharacters } : restArgs;
  return { args, resolved, argsJson: JSON.stringify(historyArgs), ...(cardBundle ? { cardBundle } : {}) };
}

/** ref 白名单硬绑定：归一化后必须落在 [...allowedExplicitRefs, ...sessionGenRefs] 内，否则拒绝（绝不静默退化成从零画图）。 */
function bindRefWhitelist(args: DrawArgs, allowedExplicitRefs: readonly string[], sessionGenRefs: readonly string[], messages: Record<string, string>): DrawArgs {
  if (args.ref === undefined) return args;
  if (typeof args.ref !== "string") throw new Error(renderTemplate(messages["draw_ref_type"] ?? "{{ref}}", { ref: String(args.ref) }));
  const ref = normalizeRefInput(args.ref);
  if (ref === undefined) {
    const { ref: _dropped, ...rest } = args;
    return rest as DrawArgs;
  }
  const allowed = new Set<string>();
  for (const candidate of [...allowedExplicitRefs, ...sessionGenRefs]) {
    const normalized = normalizeRefInput(candidate);
    if (normalized) allowed.add(normalized);
  }
  if (!allowed.has(ref)) {
    throw new Error(renderTemplate(messages["draw_ref_whitelist"] ?? "draw_ref_whitelist", { ref }));
  }
  return { ...args, ref };
}

/**
 * 无卡角色 LoRA 按需召回：以 queryText（任务要求 + 历史 user / argsJson）做查询，仅当命中 ≥1 个「无角色卡且在后端 LoRA 目标下可解析」的
 * 角色时返回紧凑段落。纯文本拼入当轮 user 消息，绝不进入 systemPrompt（保护前缀缓存）。
 */
export function buildRoleRecallBlock(
  queryText: string,
  turns: readonly LocalDrawTurn[],
  activeBackend: DrawBackend | undefined,
  cardCatalog: AvailableCardCatalog | undefined,
  hasExplicitRef: boolean,
  options: { readonly messages?: Readonly<Record<string, string>>; readonly promptRoot?: string } = {},
): string | undefined {
  const { messages, promptRoot } = options;
  if (!activeBackend) return undefined;
  const loraTarget = roleLoraTargetOf(activeBackend);
  if (loraTarget.loraFamily !== "anima") return undefined;
  const excludeKeys = !hasExplicitRef && cardCatalog?.ready ? new Set(cardCatalog.byKey.keys()) : undefined;
  const text = [queryText, ...turns.flatMap((turn) => [turn.user, turn.argsJson])].join("\n");
  const recalled = recallCharactersForQuery(text, { excludeKeys, loraTarget });
  if (recalled.length === 0) return undefined;
  // 多行壳读 frames/draw-role-recall.md（{{items}}），单行条目读文案表 draw_role_recall_item
  const items = recalled
    .map((entry) => renderPromptMessage(messages, "draw_role_recall_item", { key: entry.key, name: entry.name, aliases: entry.match.slice(0, 4).join("/") }, promptRoot))
    .join("\n");
  return renderTemplate(loadPromptText("frames/draw-role-recall.md", promptRoot), { items });
}

/** 历史上下文以纯文本结构化块拼入当轮 user 消息（不伪造 AssistantMessage，保护前缀缓存）；没有历史时返回 undefined。 */
export function buildDrawHistoryBlock(
  turns: readonly LocalDrawTurn[],
  options: { readonly messages?: Readonly<Record<string, string>>; readonly promptRoot?: string } = {},
): string | undefined {
  const { messages, promptRoot } = options;
  if (turns.length === 0) return undefined;
  const lines = turns.map((turn, index) => {
    const ref = turn.genRef ? renderPromptMessage(messages, "draw_history_gen_ref", { ref: turn.genRef }, promptRoot) : "";
    return [
      renderPromptMessage(messages, "draw_history_turn", { index: String(index + 1) }, promptRoot),
      renderPromptMessage(messages, "draw_history_user", { user: turn.user }, promptRoot),
      `${renderPromptMessage(messages, "draw_history_args", { args: turn.argsJson }, promptRoot)}${ref}`,
    ].join("\n");
  });
  // 多行壳读 frames/draw-history.md（{{turns}}），逐轮单行标签读文案表 draw_history_*
  return renderTemplate(loadPromptText("frames/draw-history.md", promptRoot), { turns: lines.join("\n\n") });
}

/** 历史快照里的全部出图路径（归一化后），作为 `ref` 白名单的 sessionGenRefs 来源。 */
export function sessionGenRefsOf(snapshot: LocalDrawSnapshot): string[] {
  const refs: string[] = [];
  for (const turn of snapshot.turns) {
    const ref = normalizeRefInput(turn.genRef);
    if (ref && !refs.includes(ref)) refs.push(ref);
  }
  return refs;
}
