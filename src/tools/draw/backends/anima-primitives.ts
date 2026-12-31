/**
 * Anima 族无状态纯原语：只放纯函数与静态数据节点构造器，供 8 个独立后端各自 import。
 *
 * 红线：本文件严禁出现 workflow 模板、采样器与任何采样/构图参数、默认正负向词或构图管线工厂
 * （旧的 Anima 家族工厂已彻底删除）。所有管线参数必须内聚在 `src/tools/draw/backends/<id>/` 各自目录内。
 */
import type { Graph, Link, Node } from "../engine.ts";

/** 角色/风格 LoRA 加载方式：remap 走 AnimaLoRARemapTagLoader（28→52 层），native 走原生 LoraLoader（2B 原生 28 层）。 */
export type AnimaLoraMode = "remap" | "native";

/** CLIPTextEncode 把半角括号当权重语法；注入的 danbooru tag 括号必须转义，用户 prompt 不动。幂等。 */
export function escapeInjected(text: string): string {
  return text.replace(/(?<!\\)([()])/g, "\\$1");
}

/** 剥离角色 LoRA inject 中的人数限制词（如 1girl/1boy/solo/2girls），避免覆盖用户多角色或非单人构图。 */
export function stripRoleSubjectTags(text: string): string {
  return text
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t && !/^(?:\d+(?:girl|boy)s?|solo|multiple\s+(?:girls|boys))$/i.test(t))
    .join(", ");
}

/** 只把 danbooru 形状 `xxx_(yyy_zzz)` 改成 `xxx \(yyy zzz\)`；用于 role.inject，保留触发词下划线。 */
export function normalizeTagForm(text: string): string {
  return text.replace(/([A-Za-z0-9]+)_\(([^()]*)\)/g, (_m, head: string, inner: string) => `${head} \\(${inner.replace(/_/g, " ")}\\)`);
}

/** Anima 用户 Prompt 规范化：普通 tag 下划线转空格，严格保护 score_*、@artist、danbooru 括号；可选剥离 score_*。 */
export function normalizeAnimaPrompt(text: string, opts?: { stripScoreTags?: boolean }): string {
  const withParens = normalizeTagForm(text);
  const parts = withParens.split(",").map((raw) => raw.trim()).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    if (/^score_\d+$/i.test(part)) {
      if (opts?.stripScoreTags === true) continue;
      out.push(part);
      continue;
    }
    if (part.startsWith("@")) {
      out.push(part);
      continue;
    }
    out.push(part.replace(/_/g, " "));
  }
  return out.join(", ");
}

/** 检测 prompt 是否显式描述双人/多人主体（2girls/3girls/2boys/multiple girls/同时含 1girl 与 1boy 等）。 */
export function isMultiSubjectPrompt(text: string): boolean {
  if (/\b(?:[2-9]\d*(?:girl|boy)s?|multiple\s+(?:girls|boys))\b/i.test(text)) return true;
  return /\b1girl\b/i.test(text) && /\b1boy\b/i.test(text);
}

/** 拼接正向 prompt 段落：上一段以英文句末标点（.!?）结尾时用单空格衔接，避免产生 `., ` 双标点。 */
export function joinPromptSegments(segments: ReadonlyArray<string | undefined>): string {
  let out = "";
  for (const raw of segments) {
    const seg = raw?.trim();
    if (!seg) continue;
    if (!out) {
      out = seg;
      continue;
    }
    const cleanPrev = out.replace(/,\s*$/, "");
    out = /[.!?]$/.test(cleanPrev) ? `${cleanPrev} ${seg}` : `${cleanPrev}, ${seg}`;
  }
  return out;
}

const SUBJECT_COUNT_TOKEN = /^(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys))$/i;

/**
 * 多主体 + 单角色 LoRA 场景按 Anima 官方顺序 [quality][人数][character][场景与左右分句] 拼装，
 * 避免把单一角色的 roleInject 堆在另一名非 LoRA 角色外貌句之后导致跨体串色。
 */
export function insertRoleAfterSubjectCount(common: string, roleInject: string): string {
  if (!roleInject) return common;
  const parts = common.split(",").map((p) => p.trim()).filter(Boolean);
  let cut = 0;
  while (cut < parts.length && SUBJECT_COUNT_TOKEN.test(parts[cut]!)) cut++;
  if (cut === 0) return joinPromptSegments([roleInject, common]);
  const counts = parts.slice(0, cut).join(", ");
  const rest = parts.slice(cut).join(", ");
  return joinPromptSegments([counts, roleInject, rest]);
}

export function stripTrailingComma(text: string): string {
  return text.trim().replace(/,\s*$/, "");
}

/** 双槽正向词的自然语言画面描述区字面标记（AnimaQ35V3Prompt 等编码节点按它从 tag 语义切到自然语言语义）。 */
export const DESCRIPTION_LABEL = "Description:";

/** 去掉模型可能手多写的 `Description:` / `description :` 前缀（大小写不敏感，重复前缀一并剥光）并 trim；幂等。 */
export function stripDescriptionPrefix(text: string): string {
  return text.trim().replace(/^(?:description\s*:\s*)+/i, "").trim();
}

/** 去掉 tag 区末尾多余的 `,` / `;` / `.` / `...`（不碰内部的小数、权重与括号）。 */
export function stripTrailingTagPunct(text: string): string {
  return text.trim().replace(/[\s,;]+$/, "").replace(/\.+[\s,;]*$/, "").trim();
}

/**
 * 双槽机械拼接：`description` 非空（去掉误写的 `Description:` 前缀后仍有内容）时，tag 区各段末尾标点清干净后，
 * 把 `Description: <description>` 作为正文最后一段追加（由 joinPromptSegments 以 `, ` 衔接）；为空时原样返回。
 * 角色注入词必须在传入的 tag 区段内，因而永远落在 `Description:` 之前。
 */
export function appendDescriptionSegment(
  body: ReadonlyArray<string | undefined>,
  description: string | undefined,
): (string | undefined)[] {
  const desc = typeof description === "string" ? stripDescriptionPrefix(description) : "";
  if (!desc) return [...body];
  return [...body.map((seg) => (seg === undefined ? undefined : stripTrailingTagPunct(seg))), `${DESCRIPTION_LABEL} ${desc}`];
}

/** 显式工作流 JSON 中正文槽位占位符。 */
export const PROMPT_SLOT = "{{PROMPT}}";

/** 显式工作流 JSON 中构图打底正文槽位占位符（不含管线参数或默认词）。 */
export const LAYOUT_PROMPT_SLOT = "{{LAYOUT_PROMPT}}";

/** 渲染构图模板：严格替换 {{LAYOUT_PROMPT}} 槽位，不引入任何管线参数或默认词。 */
export function renderLayoutPromptTemplate(templateText: string, layoutPrompt: string): string {
  const clean = layoutPrompt.trim();
  if (!templateText.includes(LAYOUT_PROMPT_SLOT)) {
    return clean || templateText.trim();
  }
  if (!clean) {
    return stripLeadingAndTrailingComma(templateText.split(LAYOUT_PROMPT_SLOT).join(""));
  }
  return templateText.split(LAYOUT_PROMPT_SLOT).join(clean);
}

function stripLeadingAndTrailingComma(text: string): string {
  return text.trim().replace(/^,\s*/, "").replace(/,\s*$/, "").trim();
}

function stripScoreTokens(text: string): string {
  return text
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !/^score_\d+$/i.test(p))
    .join(", ");
}

/** 按 `{{PROMPT}}` 拆出模板静态前缀与后缀；无占位符时整段视为前缀。 */
export function extractPromptSlotParts(templateText: string): { readonly prefix: string; readonly suffix: string } {
  const idx = templateText.indexOf(PROMPT_SLOT);
  if (idx < 0) {
    return { prefix: stripLeadingAndTrailingComma(templateText), suffix: "" };
  }
  return {
    prefix: stripLeadingAndTrailingComma(templateText.slice(0, idx)),
    suffix: stripLeadingAndTrailingComma(templateText.slice(idx + PROMPT_SLOT.length)),
  };
}

export interface RenderPromptTemplateOptions {
  readonly stripScoreTags?: boolean;
  readonly prefixOverride?: string;
  readonly suffixOverride?: string;
  /** 紧随模板前缀之后、正文之前的直通词（如用户 `pos`）。 */
  readonly afterPrefix?: ReadonlyArray<string | undefined>;
  readonly beforeSuffix?: ReadonlyArray<string | undefined>;
  readonly afterSuffix?: ReadonlyArray<string | undefined>;
}

/**
 * 槽位渲染纯函数：只拆模板前后缀并拼接已预规范化的正文段落，绝不改写正文中的触发词下划线。
 * 若 `stripScoreTags` 为 true，仅对模板前缀与后缀剥除 `score_*`。
 */
export function renderPromptTemplate(
  templateText: string,
  bodySegments: ReadonlyArray<string | undefined>,
  opts?: RenderPromptTemplateOptions,
): string {
  const parts = extractPromptSlotParts(templateText);
  const rawPrefix = opts?.prefixOverride !== undefined ? stripLeadingAndTrailingComma(opts.prefixOverride) : parts.prefix;
  const rawSuffix = opts?.suffixOverride !== undefined ? stripLeadingAndTrailingComma(opts.suffixOverride) : parts.suffix;
  const prefix = opts?.stripScoreTags === true ? stripScoreTokens(rawPrefix) : rawPrefix;
  const suffix = opts?.stripScoreTags === true ? stripScoreTokens(rawSuffix) : rawSuffix;
  return joinPromptSegments([
    prefix,
    ...(opts?.afterPrefix ?? []),
    ...bodySegments,
    ...(opts?.beforeSuffix ?? []),
    suffix,
    ...(opts?.afterSuffix ?? []),
  ]);
}

export interface RenderNegativeTemplateOptions {
  readonly overrideBase?: string;
  /** 入站 `neg:` 直通词，追加在底模负向词之后。 */
  readonly neg?: string;
  readonly stripScoreTags?: boolean;
}

/** 负向词渲染纯函数：取 JSON 负向文本（可被运行时覆盖），可选剥除 `score_*` 后追加 `neg` 直通词。 */
export function renderNegativeTemplate(templateText: string, opts?: RenderNegativeTemplateOptions): string {
  const rawBase = opts?.overrideBase !== undefined ? opts.overrideBase : templateText;
  const base = opts?.stripScoreTags === true ? stripScoreTokens(rawBase) : stripTrailingComma(rawBase);
  return joinPromptSegments([base, opts?.neg]);
}

/** LoRA 文件名与权重硬闸：文件名仅允许安全字符 + `.safetensors`，权重限定 0.4–1.1。 */
export function assertValidAnimaLora(file: string, weight: number, errorMessage: string): void {
  if (!/^[\w .@()-]+\.safetensors$/.test(file) || !Number.isFinite(weight) || weight < 0.4 || weight > 1.1) {
    throw new Error(errorMessage);
  }
}

/** 静态 LoRA 加载节点构造器：只产出单个节点数据，不含任何链路 / 采样参数。 */
export function createAnimaLoraNode(model: Link, clip: Link, file: string, weight: number, mode: AnimaLoraMode = "remap"): Node {
  assertValidAnimaLora(file, weight, "invalid draw lora");
  if (mode === "native") {
    return {
      class_type: "LoraLoader",
      inputs: {
        model,
        clip,
        lora_name: file,
        strength_model: weight,
        strength_clip: weight,
      },
    };
  }
  return {
    class_type: "AnimaLoRARemapTagLoader",
    inputs: {
      model,
      clip,
      text: `<lora:${file}:${weight}>`,
      default_weight: 1,
      weight_multiplier: 1,
      auto_remap: true,
      save_remapped: false,
      extend_to_new_layers: false,
      extend_strength: 0.5,
      manifest: "Auto (Recommended)",
    },
  };
}

/** Impact-Pack SEGSRangeFilter 的 area(=w*h) 为外扩后 crop_region 的绝对像素面积，按画布像素与 crop_factor² 换算。 */
export function calcRemoteFaceMaxArea(width: number, height: number, cropFactor = 2.0, areaRatio = 0.04): number {
  return Math.round(width * height * areaRatio * cropFactor * cropFactor);
}

/**
 * 快速档基础分辨率等比缩放纯几何：按目标像素数求缩放比（只缩不放），再把宽高各自 round 到 16 的倍数（下限 64）。
 * 目标像素数属于各后端管线参数，由调用方传入；本函数不含任何采样 / 构图参数。
 */
export function fitFastBaseSize(width: number, height: number, targetPixels: number): readonly [number, number] {
  const scale = Math.min(1, Math.sqrt(targetPixels / (width * height)));
  return [
    Math.max(64, Math.round((width * scale) / 16) * 16),
    Math.max(64, Math.round((height * scale) / 16) * 16),
  ];
}

const STAGE2A_SCALE_CANDIDATES = [1.4, 1.3, 1.2] as const;

/**
 * RS 多角色采样器（Stage 1）节点类型：内部经 `installed_ops` 自替换 block attention 并用浮点 `attn_mask`，
 * 既不走 `optimized_attention_override` 也无法吃 SageAttention，其上游链路严禁经过 901/902。
 */
export const RS_SAMPLER_CLASS = "RSMultiCharacterSampler";

/** 会写入 `optimized_attention_override` / 非原生 Anima LLLite `patches` 的 attention 补丁节点。 */
export const ATTENTION_PATCH_CLASSES: ReadonlySet<string> = new Set([
  "PatchSageAttention",
  "AnimaFirstBlockCache",
]);

const LORA_MODEL_LOADER_CLASSES: ReadonlySet<string> = new Set(["AnimaLoRARemapTagLoader", "LoraLoader"]);

function modelSrcId(node: Node | undefined): string | undefined {
  const model = node?.inputs.model;
  return Array.isArray(model) && typeof model[0] === "string" ? model[0] : undefined;
}

/** 沿 `inputs.model` 链回溯，返回 RS 多角色采样器的全部上游节点 id（含采样器自身）。 */
function collectRsSamplerUpstream(graph: Graph): Set<string> {
  const upstream = new Set<string>();
  const stack: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === RS_SAMPLER_CLASS) {
      upstream.add(id);
      stack.push(id);
    }
  }
  while (stack.length > 0) {
    const src = modelSrcId(graph[stack.pop()!]);
    if (src === undefined || upstream.has(src) || graph[src] === undefined) continue;
    upstream.add(src);
    stack.push(src);
  }
  return upstream;
}

/** 允许合法直连 UNETLoader 的 Stage 1 节点：RS 采样器本身与其上游 LoRA 装配节点（共享 LoRA）。 */
function rsStage1UnpatchedNodes(graph: Graph): Set<string> {
  const out = new Set<string>();
  for (const id of collectRsSamplerUpstream(graph)) {
    const cls = graph[id]?.class_type;
    if (cls === RS_SAMPLER_CLASS || (cls !== undefined && LORA_MODEL_LOADER_CLASSES.has(cls))) out.add(id);
  }
  return out;
}

/** RS 多角色采样器上游链路绝不经过 901/902（否则 RS 侧 `validate_model_patches` 直接拒跑）。 */
function assertRsSamplerUpstreamUnpatched(graph: Graph, label: string): void {
  for (const id of collectRsSamplerUpstream(graph)) {
    const cls = graph[id]?.class_type;
    if (cls !== undefined && ATTENTION_PATCH_CLASSES.has(cls)) {
      throw new Error(
        `${label} contract mismatch: ${RS_SAMPLER_CLASS} upstream must not pass ${cls} (node ${id})`,
      );
    }
  }
}

/**
 * 901 PatchSageAttention 的合法上游：UNETLoader 直出，或喂给 RS 采样器的共享 LoRA 装配节点
 * （同 LoRA 分支只加载一次 LoRA，Stage 2 经 901[→902] 同时吃到共享 LoRA + SageAttention）。
 */
function isAllowedSageUpstream(
  graph: Graph,
  src: unknown,
  unetIds: readonly string[],
  allowList: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(src) || typeof src[0] !== "string") return false;
  let id: string | undefined = src[0];
  const seen = new Set<string>();
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    if (unetIds.includes(id)) return true;
    const node = graph[id];
    if (node === undefined || !allowList.has(id) || !LORA_MODEL_LOADER_CLASSES.has(node.class_type)) return false;
    id = modelSrcId(node);
  }
  return false;
}
const STAGE2A_MAX_LONG_EDGE = 2460;

/** 按基础分辨率长边动态选择 Stage 2a 放大倍率：在 [1.4, 1.3, 1.2] 中取使长边 ≤ 2460 的最大倍率，兜底 1.2。 */
export function pickStage2aScaleByLongEdge(width: number, height: number): number {
  const longEdge = Math.max(width, height);
  for (const scale of STAGE2A_SCALE_CANDIDATES) {
    if (longEdge * scale <= STAGE2A_MAX_LONG_EDGE) return scale;
  }
  return 1.2;
}

/**
 * Stage 1 RS 多角色采样器与 Stage 2 全局采样器的模型接线：Stage 1 直连未挂 901/902 的基础模型；
 * 同 LoRA 时共享节点 "4" 只加载一次，Stage 2 经 901[→902] 兼得共享 LoRA + SageAttention。
 */
export function wireRsStageModels(
  g: Graph,
  loraLoader: (model: Link, clip: Link, file: string, weight: number) => Node,
  shared: { readonly file: string; readonly weight: number } | undefined,
): { stage1Model: Link; stage2Model: Link; baseClip: Link } {
  let stage1Model: Link = ["1", 0];
  let baseClip: Link = ["2", 0];
  if (shared !== undefined) {
    g["4"] = loraLoader(stage1Model, baseClip, shared.file, shared.weight);
    g["901"].inputs.model = ["4", 0];
    stage1Model = ["4", 0];
    baseClip = ["4", 1];
  }
  return { stage1Model, stage2Model: g["902"] ? ["902", 0] : ["901", 0], baseClip };
}

/**
 * 加速链消费拓扑契约（各 3.8B / 2B v30e25 后端共用）：
 * 1) RS 多角色采样器上游链路绝不经过 PatchSageAttention / AnimaFirstBlockCache；
 * 2) PatchSageAttention 上游须回溯到 UNETLoader（允许经共享 LoRA 装配节点）；
 * 3) 除 PatchSageAttention 与 RS Stage 1 链外，任何节点不得直接消费 UNETLoader 输出。
 */
export function assertSageConsumerTopology(graph: Graph, label: string, sageId: string, unetIds: readonly string[]): void {
  const rsStage1 = rsStage1UnpatchedNodes(graph);
  assertRsSamplerUpstreamUnpatched(graph, label);
  const sage = graph[sageId];
  if (sage === undefined) return;
  if (!isAllowedSageUpstream(graph, sage.inputs.model, unetIds, rsStage1)) {
    throw new Error(`${label} contract mismatch: node ${sageId} must take UNETLoader output`);
  }
  for (const [id, node] of Object.entries(graph)) {
    if (id === sageId || rsStage1.has(id)) continue;
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && unetIds.includes(value[0])) {
        throw new Error(`${label} contract mismatch: node ${id} bypasses PatchSageAttention`);
      }
    }
  }
}
