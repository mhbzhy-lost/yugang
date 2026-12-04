import { randomBytes } from "node:crypto";
import type { Graph, Link, Node } from "../../engine.ts";
import type {
  DrawMultiLayout,
  DrawMultiPart,
  DrawPromptProfile,
} from "../types.ts";

export interface MaskRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface DualPromptDeps {
  readonly normalizeAnimaPrompt: (text: string, opts?: { stripScoreTags?: boolean }) => string;
  readonly joinPromptSegments: (segments: ReadonlyArray<string | undefined>) => string;
  readonly stripRoleSubjectTags: (text: string) => string;
  readonly normalizeTagForm: (text: string) => string;
  readonly escapeInjected: (text: string) => string;
}

export interface RegionalMultiDeps extends DualPromptDeps {
  readonly singleTemplate: Graph;
  readonly defaultQualityPrefix: string;
  readonly defaultNegative: string;
  readonly defaultStyleSuffix: string;
  readonly validateParts: (parts: readonly DrawMultiPart[]) => void;
  readonly loraLoader: (model: Link, clip: Link, file: string, weight: number, mode?: "remap" | "native") => Node;
  readonly resolveQualityPrefix: (defaultQuality: string, profile?: DrawPromptProfile) => string;
  readonly resolveNegative: (defaultNegative: string, profile?: DrawPromptProfile) => string;
  readonly stripTrailingComma: (text: string) => string;
  readonly applyStage2b: (
    g: Graph,
    opts: {
      readonly upscaleLoaderId: string;
      readonly positiveLink: Link;
      readonly negativeLink: Link;
      readonly vaeLink: Link;
      readonly outNode: string;
      readonly seed?: number;
    },
  ) => void;
  readonly applyConditionalFaceDetailer: (
    g: Graph,
    opts: {
      readonly width: number;
      readonly height: number;
      readonly clipLink: Link;
      readonly negativeLink: Link;
      readonly vaeLink: Link;
      readonly outNode: string;
      readonly qualityPrefix: string;
      readonly roleInject?: string;
      readonly seed?: number;
    },
  ) => void;
  readonly applyHd: (g: Graph, hd: boolean | undefined, outNode: string) => void;
}

export interface RegionalMultiInput {
  readonly prompt: string;
  readonly width: number;
  readonly height: number;
  readonly seed?: number;
  readonly passSeed?: number;
  readonly parts: readonly DrawMultiPart[];
  readonly label?: string;
  readonly layout?: DrawMultiLayout;
  readonly hd?: boolean;
  readonly bypass?: string;
  readonly pbypass?: string;
  readonly framing?: "normal" | "wide";
  readonly spacing?: "together" | "apart";
  readonly modelFile?: string;
  readonly loraMode?: "remap" | "native";
  readonly promptProfile?: DrawPromptProfile;
}

const MAX_REGIONAL_LORA_WEIGHT = 0.9;
const r8 = (n: number): number => Math.round(n / 8) * 8;

const LAYOUT_SPECS: Readonly<
  Record<
    DrawMultiLayout,
    readonly [
      { readonly prefix: string; readonly starter: RegExp },
      { readonly prefix: string; readonly starter: RegExp },
    ]
  >
> = {
  left_right: [
    { prefix: "On the left,", starter: /^(?:on\s+(?:the\s+)?left|left\s+side)\b(?:,\s*|\s+)?/i },
    { prefix: "On the right,", starter: /^(?:on\s+(?:the\s+)?right|right\s+side)\b(?:,\s*|\s+)?/i },
  ],
  top_bottom: [
    {
      prefix: "In the lower-left foreground,",
      starter: /^(?:in\s+the\s+lower[\s-]+left(?:\s+foreground)?|in\s+the\s+lower\s+front|in\s+the\s+lower|on\s+the\s+bottom|at\s+the\s+bottom|below)\b(?:,\s*|\s+)?/i,
    },
    {
      prefix: "In the upper-right,",
      starter: /^(?:in\s+the\s+upper[\s-]+right|in\s+the\s+upper|above|on\s+(?:the\s+)?top|at\s+the\s+top)\b(?:,\s*|\s+)?/i,
    },
  ],
  foreground_background: [
    {
      prefix: "In the left foreground,",
      starter: /^(?:in\s+(?:the\s+)?(?:left\s+)?foreground|foreground)\b(?:,\s*|\s+)?/i,
    },
    {
      prefix: "In the right background,",
      starter: /^(?:in\s+(?:the\s+)?(?:right\s+)?background|background)\b(?:,\s*|\s+)?/i,
    },
  ],
};

function assertValidCanvas(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 64 ||
    height < 64 ||
    width % 8 !== 0 ||
    height % 8 !== 0
  ) {
    throw new Error("invalid interaction canvas");
  }
}

/** 计算 2A-Clean 三种布局的 8px 对齐区域矩形及相减方向（0 无重叠，2 从区域 1 扣去区域 0）。 */
export function computeDisjointRects(
  width: number,
  height: number,
  layout: DrawMultiLayout,
): { rect0: MaskRect; rect1: MaskRect; subtractFrom: 0 | 1 | 2 } {
  assertValidCanvas(width, height);
  if (layout === "left_right") {
    const splitX = Math.floor(width / 16) * 8;
    return {
      rect0: { x: 0, y: 0, w: splitX, h: height },
      rect1: { x: splitX, y: 0, w: width - splitX, h: height },
      subtractFrom: 0,
    };
  }
  if (layout === "top_bottom") {
    const y0 = Math.max(8, Math.min(height - 8, r8(height * 0.25)));
    const w0 = Math.max(8, Math.min(width - 8, r8(width * 0.58)));
    const x1 = Math.max(8, Math.min(width - 8, r8(width * 0.22)));
    const h1 = Math.max(8, Math.min(height, r8(height * 0.72)));
    return {
      rect0: { x: 0, y: y0, w: w0, h: height - y0 },
      rect1: { x: x1, y: 0, w: width - x1, h: h1 },
      subtractFrom: 2,
    };
  }
  const y0 = Math.max(8, Math.min(height - 8, r8(height * 0.26)));
  const w0 = Math.max(8, Math.min(width - 8, r8(width * 0.6)));
  const x1 = Math.max(8, Math.min(width - 8, r8(width * 0.3)));
  const h1 = Math.max(8, Math.min(height, r8(height * 0.7)));
  return {
    rect0: { x: 0, y: y0, w: w0, h: height - y0 },
    rect1: { x: x1, y: 0, w: width - x1, h: h1 },
    subtractFrom: 2,
  };
}

function hasExplicitMultiSubject(text: string): boolean {
  if (/\b(?:(?:[2-9]|\d{2,})(?:girl|boy|other)s?|multiple[\s_]+(?:girls|boys|others))\b/i.test(text)) return true;
  const singleTypes = [
    /\b1girl\b/i.test(text),
    /\b1boy\b/i.test(text),
    /\b1other\b/i.test(text),
  ].filter(Boolean).length;
  return singleTypes >= 2;
}

function inferDefaultMultiSubject(parts: readonly DrawMultiPart[]): string {
  let boys = 0;
  let girls = 0;
  for (const part of parts.slice(0, 2)) {
    const combined = `${part.text}\n${part.role?.inject ?? ""}`;
    const hasBoy = /\b1boy\b/i.test(combined);
    const hasGirl = /\b1girl\b/i.test(combined);
    if (hasBoy && !hasGirl) boys++;
    else if (hasGirl && !hasBoy) girls++;
  }
  if (boys === 2) return "2boys";
  if (boys === 1 && girls === 1) return "1girl, 1boy";
  return "2girls";
}

function formatRoleInject(part: DrawMultiPart, deps: DualPromptDeps): string {
  if (!part.role) return "";
  return deps.escapeInjected(deps.normalizeTagForm(deps.stripRoleSubjectTags(part.role.inject)));
}

function formatPartClause(
  part: DrawMultiPart,
  spec: { readonly prefix: string; readonly starter: RegExp },
  stripScoreTags: boolean | undefined,
  deps: DualPromptDeps,
): string {
  const normText = deps.normalizeAnimaPrompt(part.text, { stripScoreTags });
  const roleInject = formatRoleInject(part, deps);
  const m = spec.starter.exec(normText);
  const prefix = m ? `${m[0].trim().replace(/,\s*$/, "")},` : spec.prefix;
  const rest = m ? normText.slice(m[0].length).trim() : normText;
  const body = deps.joinPromptSegments([roleInject, rest]);
  return body ? `${prefix} ${body}` : prefix;
}

/** 生成 2A-Clean 与同 LoRA / 0-LoRA 预编译双人路径共用的结构化双人正文。 */
export function buildDualBasePrompt(
  args: {
    prompt: string;
    parts: readonly DrawMultiPart[];
    layout: DrawMultiLayout;
    framing?: "normal" | "wide";
    spacing?: "together" | "apart";
    stripScoreTags?: boolean;
  },
  deps: DualPromptDeps,
): string {
  const trimmedPrompt = args.prompt.trim();
  const normPrompt = trimmedPrompt
    ? deps.normalizeAnimaPrompt(trimmedPrompt, { stripScoreTags: args.stripScoreTags })
    : "";
  const defaultSubject = inferDefaultMultiSubject(args.parts);
  const normScene = hasExplicitMultiSubject(normPrompt)
    ? normPrompt
    : normPrompt
      ? `${defaultSubject}, ${normPrompt}`
      : defaultSubject;
  const framingExtra =
    args.framing === "wide"
      ? [
          !/\bwide\s+shot\b/i.test(normScene) ? "wide shot" : undefined,
          !/\bfull\s+body\b/i.test(normScene) ? "full body" : undefined,
        ]
      : [];
  const spacingExtra =
    args.spacing === "apart" && !/\bstanding\s+apart\b/i.test(normScene)
      ? "standing apart"
      : undefined;
  const sceneSegment = deps.joinPromptSegments([normScene, ...framingExtra, spacingExtra]);
  const specs = LAYOUT_SPECS[args.layout];
  const clauses = [0, 1].map((i) => formatPartClause(args.parts[i]!, specs[i]!, args.stripScoreTags, deps));
  return deps.joinPromptSegments([sceneSegment, ...clauses]);
}

function buildMaskNodes(
  g: Graph,
  baseId: number,
  width: number,
  height: number,
  rect: MaskRect,
): Link {
  const bgId = String(baseId);
  const fgId = String(baseId + 1);
  const compId = String(baseId + 2);
  g[bgId] = { class_type: "SolidMask", inputs: { value: 0, width, height } };
  g[fgId] = { class_type: "SolidMask", inputs: { value: 1, width: rect.w, height: rect.h } };
  g[compId] = {
    class_type: "MaskComposite",
    inputs: { destination: [bgId, 0], source: [fgId, 0], x: rect.x, y: rect.y, operation: "or" },
  };
  return [compId, 0];
}

function buildRegionChain(
  g: Graph,
  opts: {
    readonly baseId: number;
    readonly part: DrawMultiPart;
    readonly maskLink: Link;
    readonly qualityPrefix: string;
    readonly styleSuffix: string;
    readonly negative: string;
    readonly pbypass?: string;
    readonly stripScoreTags?: boolean;
    readonly loraMode: "remap" | "native";
  },
  deps: RegionalMultiDeps,
): Link {
  const { baseId, part, loraMode } = opts;
  let modelLink: Link = ["101", 0];
  let clipLink: Link = ["2", 0];
  if (part.role?.lora) {
    const loraId = String(baseId);
    const auraId = String(baseId + 1);
    const nagId = String(baseId + 2);
    const clampedWeight = Math.min(part.role.lora.weight, MAX_REGIONAL_LORA_WEIGHT);
    g[loraId] = deps.loraLoader(["1", 0], ["2", 0], part.role.lora.file, clampedWeight, loraMode);
    g[auraId] = { class_type: "ModelSamplingAuraFlow", inputs: { model: [loraId, 0], shift: 6 } };
    g[nagId] = {
      class_type: "HaDeSAnimaAttentionGuidance",
      inputs: {
        model: [auraId, 0],
        guidance_preset: "Custom",
        nag_scale: 3.0,
        nag_alpha: 0.35,
        nag_tau: 2.5,
        start_percent: 0.0,
        end_percent: 0.65,
        only_anima: true,
      },
    };
    modelLink = [nagId, 0];
    clipLink = [loraId, 1];
  }

  const posId = String(baseId + 3);
  const negId = String(baseId + 4);
  const pipeId = String(baseId + 5);
  const provId = String(baseId + 6);
  const regId = String(baseId + 7);
  const normPart = deps.normalizeAnimaPrompt(part.text, { stripScoreTags: opts.stripScoreTags });
  const roleInject = formatRoleInject(part, deps);
  const regPositive = deps.joinPromptSegments([opts.qualityPrefix, opts.pbypass, roleInject, normPart, opts.styleSuffix]);

  g[posId] = { class_type: "CLIPTextEncode", inputs: { text: regPositive, clip: clipLink } };
  g[negId] = { class_type: "CLIPTextEncode", inputs: { text: opts.negative, clip: clipLink } };
  g[pipeId] = {
    class_type: "ToBasicPipe",
    inputs: { model: modelLink, clip: clipLink, vae: ["3", 0], positive: [posId, 0], negative: [negId, 0] },
  };
  g[provId] = {
    class_type: "KSamplerAdvancedProvider",
    inputs: { cfg: 4.8, sampler_name: "euler", scheduler: "sgm_uniform", sigma_factor: 1.0, basic_pipe: [pipeId, 0] },
  };
  g[regId] = {
    class_type: "RegionalPrompt",
    inputs: { mask: opts.maskLink, advanced_sampler: [provId, 0] },
  };
  return [regId, 0];
}

/** 构造基于 Impact-Pack RegionalSampler 的 2A-Clean 零重叠互斥分区双人图。 */
export function buildRegionalMultiGraph(input: RegionalMultiInput, deps: RegionalMultiDeps): Graph {
  deps.validateParts(input.parts);
  const layout: DrawMultiLayout = input.layout ?? "left_right";
  const { rect0, rect1, subtractFrom } = computeDisjointRects(input.width, input.height, layout);

  const g = structuredClone(deps.singleTemplate);
  if (input.modelFile) g["1"].inputs.unet_name = input.modelFile;
  delete g["4"];

  g["98"].inputs.model = ["1", 0];
  g["99"].inputs.model = ["1", 0];
  for (const id of ["7", "8", "25", "26"]) g[id].inputs.clip = ["2", 0];

  const loraMode = input.loraMode ?? "remap";
  const qualityPrefix = deps.resolveQualityPrefix(deps.defaultQualityPrefix, input.promptProfile);
  const styleSuffix = deps.stripTrailingComma(input.promptProfile?.styleSuffix ?? deps.defaultStyleSuffix);
  const negative = deps.resolveNegative(deps.defaultNegative, input.promptProfile);
  const dualBody = buildDualBasePrompt(
    {
      prompt: input.prompt,
      parts: input.parts,
      layout,
      framing: input.framing,
      spacing: input.spacing,
      stripScoreTags: input.promptProfile?.stripScoreTags,
    },
    deps,
  );
  const basePositive = deps.joinPromptSegments([qualityPrefix, input.bypass, input.pbypass, dualBody, styleSuffix]);

  g["7"].inputs.text = basePositive;
  g["8"].inputs.text = negative;
  g["25"].inputs.text = basePositive;
  g["26"].inputs.text = negative;
  g["10"].inputs.width = input.width;
  g["10"].inputs.height = input.height;

  g["400"] = {
    class_type: "ToBasicPipe",
    inputs: { model: ["101", 0], clip: ["2", 0], vae: ["3", 0], positive: ["7", 0], negative: ["8", 0] },
  };
  g["401"] = {
    class_type: "KSamplerAdvancedProvider",
    inputs: { cfg: 4.8, sampler_name: "euler", scheduler: "sgm_uniform", sigma_factor: 1.0, basic_pipe: ["400", 0] },
  };

  const rawMask0 = buildMaskNodes(g, 420, input.width, input.height, rect0);
  const rawMask1 = buildMaskNodes(g, 440, input.width, input.height, rect1);
  let mask0Link = rawMask0;
  let mask1Link = rawMask1;
  if (subtractFrom === 2) {
    g["445"] = {
      class_type: "MaskComposite",
      inputs: { destination: rawMask1, source: rawMask0, x: 0, y: 0, operation: "subtract" },
    };
    mask1Link = ["445", 0];
  } else if (subtractFrom === 1) {
    g["445"] = {
      class_type: "MaskComposite",
      inputs: { destination: rawMask0, source: rawMask1, x: 0, y: 0, operation: "subtract" },
    };
    mask0Link = ["445", 0];
  }

  const reg0Link = buildRegionChain(
    g,
    {
      baseId: 410,
      part: input.parts[0]!,
      maskLink: mask0Link,
      qualityPrefix,
      styleSuffix,
      negative,
      pbypass: input.pbypass,
      stripScoreTags: input.promptProfile?.stripScoreTags,
      loraMode,
    },
    deps,
  );
  const reg1Link = buildRegionChain(
    g,
    {
      baseId: 430,
      part: input.parts[1]!,
      maskLink: mask1Link,
      qualityPrefix,
      styleSuffix,
      negative,
      pbypass: input.pbypass,
      stripScoreTags: input.promptProfile?.stripScoreTags,
      loraMode,
    },
    deps,
  );

  g["450"] = {
    class_type: "CombineRegionalPrompts",
    inputs: { regional_prompts1: reg0Link, regional_prompts2: reg1Link },
  };

  const seed = input.seed ?? randomBytes(4).readUInt32BE(0);
  const passSeed = input.passSeed ?? randomBytes(4).readUInt32BE(0);
  g["11"] = {
    class_type: "RegionalSampler",
    inputs: {
      seed,
      seed_2nd: 0,
      seed_2nd_mode: "ignore",
      steps: 34,
      base_only_steps: 10,
      denoise: 1.0,
      samples: ["10", 0],
      base_sampler: ["401", 0],
      regional_prompts: ["450", 0],
      overlap_factor: 16,
      restore_latent: true,
      additional_mode: "DISABLE",
      additional_sampler: "AUTO",
      additional_sigma_ratio: 0.3,
    },
  };

  const label = input.label ?? "sit-haystack";
  g["12"].inputs.filename_prefix = `interaction/${label}/initial`;
  g["38"].inputs.filename_prefix = `interaction/${label}/final`;

  g["27"].inputs.model = ["99", 0];
  g["27"].inputs.positive = ["25", 0];
  g["27"].inputs.negative = ["26", 0];
  g["27"].inputs.seed = passSeed;
  g["27"].inputs.denoise = 0.28;

  deps.applyStage2b(g, {
    upscaleLoaderId: "21",
    positiveLink: ["25", 0],
    negativeLink: ["26", 0],
    vaeLink: ["3", 0],
    outNode: "38",
  });
  g["199"].inputs.denoise = 0.18;

  deps.applyConditionalFaceDetailer(g, {
    width: input.width,
    height: input.height,
    clipLink: ["2", 0],
    negativeLink: ["26", 0],
    vaeLink: ["3", 0],
    outNode: "38",
    qualityPrefix,
  });
  deps.applyHd(g, input.hd, "38");
  return g;
}
