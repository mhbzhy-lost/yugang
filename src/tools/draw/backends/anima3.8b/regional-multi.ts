import { randomBytes } from "node:crypto";
import type { Graph, Link, Node } from "../../engine.ts";
import type {
  DrawMultiFraming,
  DrawMultiLayout,
  DrawMultiPart,
  DrawMultiPlacement,
  DrawPromptProfile,
} from "../types.ts";

export interface RsRegionBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface RsLayoutConfig {
  readonly geometry: "box";
  readonly pos0: RsRegionBox;
  readonly pos1: RsRegionBox;
  readonly interactionPreset: "delay6";
  readonly spatialSeparation: number;
  readonly boundaryHoldSteps: number;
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
  readonly resolveNegative: (defaultNegative: string, profile?: DrawPromptProfile, nbypass?: string) => string;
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
      readonly modelLink?: Link;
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
  readonly fast?: boolean;
  readonly bypass?: string;
  readonly pbypass?: string;
  readonly nbypass?: string;
  readonly framing?: DrawMultiFraming;
  readonly spacing?: "together" | "apart";
  readonly placement?: DrawMultiPlacement;
  readonly modelFile?: string;
  readonly loraMode?: "remap" | "native";
  readonly promptProfile?: DrawPromptProfile;
  /** true：不挂 ModelSamplingAuraFlow "98"/"99"，采样器直连 baseModel / s2ModelSrc。 */
  readonly disableShift?: boolean;
}

const MAX_REGIONAL_LORA_WEIGHT = 0.9;
const MAX_SHARED_LORA_WEIGHT = 1;
const DELETED_SINGLE_NODES = ["7", "8", "10", "14", "101"] as const;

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
      starter: /^(?:in\s+the\s+lower[\s-]+(?:left|right)(?:\s+foreground)?|in\s+the\s+lower\s+(?:foreground|front|part)|in\s+the\s+lower|on\s+the\s+bottom|at\s+the\s+bottom|below)\b(?:,\s*|\s+)?/i,
    },
    {
      prefix: "In the upper-right,",
      starter: /^(?:in\s+the\s+upper[\s-]+(?:left|right)(?:\s+(?:part|background))?|in\s+the\s+upper\s+(?:part|foreground|background)|in\s+the\s+upper|above|on\s+(?:the\s+)?top|at\s+the\s+top)\b(?:,\s*|\s+)?/i,
    },
  ],
  foreground_background: [
    {
      prefix: "In the left foreground,",
      starter: /^(?:in\s+(?:the\s+)?(?:(?:left|right)\s+)?foreground|foreground)\b(?:,\s*|\s+)?/i,
    },
    {
      prefix: "In the right background,",
      starter: /^(?:in\s+(?:the\s+)?(?:(?:left|right)\s+)?background|background)\b(?:,\s*|\s+)?/i,
    },
  ],
};

/** 水平落位 5 档阶梯（left ↔ center_left ↔ center ↔ center_right ↔ right）对应的水平中心 cx，按横/竖图分别给值。 */
function steppedCx(
  placement: DrawMultiPlacement,
  landscape: readonly [number, number, number, number, number],
  portrait: readonly [number, number, number, number, number],
  isPortrait: boolean,
): number {
  const ladder = isPortrait ? portrait : landscape;
  switch (placement) {
    case "left": return ladder[0];
    case "center_left": return ladder[1];
    case "center_right": return ladder[3];
    case "right": return ladder[4];
    default: return ladder[2];
  }
}

const SHIFTED_LAYOUT_PREFIXES: Partial<Record<DrawMultiLayout, readonly [string, string]>> = {
  top_bottom: ["In the lower foreground,", "In the upper part,"],
  foreground_background: ["In the foreground,", "In the background,"],
};

function assertValidCanvas(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 64 ||
    height < 64 ||
    width > 4096 ||
    height > 4096 ||
    width % 16 !== 0 ||
    height % 16 !== 0
  ) {
    throw new Error("invalid interaction canvas");
  }
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** very_wide 超远景：双人框缩到画面高度约 1/3 并下沉到底部，头顶留给压顶空景框（经实测 38%–48% 画面高度仍保五官清晰）。 */
function computeVeryWideBoxes(
  layout: DrawMultiLayout,
  spacing: "together" | "apart",
  placement: DrawMultiPlacement,
  isPortrait: boolean,
): readonly [RsRegionBox, RsRegionBox] {
  if (layout === "left_right") {
    if (spacing === "apart") {
      const w = isPortrait ? 0.22 : 0.19;
      const h = isPortrait ? 0.3 : 0.34;
      const y = isPortrait ? 0.79 : 0.78;
      if (placement === "left") {
        return [
          { x: 0.14, y, width: w, height: h },
          { x: 0.37, y, width: w, height: h },
        ];
      }
      if (placement === "right") {
        return [
          { x: 0.63, y, width: w, height: h },
          { x: 0.86, y, width: w, height: h },
        ];
      }
      const shift = placement === "center_left" ? -(isPortrait ? 0.03 : 0.06) : placement === "center_right" ? (isPortrait ? 0.03 : 0.06) : 0;
      return [
        { x: round3(0.18 + shift), y, width: w, height: h },
        { x: round3(0.82 + shift), y, width: w, height: h },
      ];
    }
    const w = isPortrait ? 0.2 : 0.14;
    const h = isPortrait ? 0.3 : 0.34;
    const dx = isPortrait ? 0.07 : 0.055;
    const cx = steppedCx(placement, [0.18, 0.34, 0.5, 0.66, 0.82], [0.2, 0.35, 0.5, 0.65, 0.8], isPortrait);
    const y0 = isPortrait ? 0.79 : 0.78;
    const y1 = isPortrait ? 0.78 : 0.77;
    return [
      { x: round3(cx - dx), y: y0, width: w, height: h },
      { x: round3(cx + dx), y: y1, width: w, height: h },
    ];
  }
  const w = isPortrait ? 0.22 : 0.18;
  const h = 0.34;
  const dx = isPortrait ? 0.07 : 0.055;
  const cx = steppedCx(placement, [0.17, 0.335, 0.5, 0.665, 0.83], [0.21, 0.355, 0.5, 0.645, 0.79], isPortrait);
  if (layout === "top_bottom") {
    return [
      { x: round3(cx - dx), y: 0.76, width: w, height: h },
      { x: round3(cx + dx), y: 0.7, width: w, height: h },
    ];
  }
  return [
    { x: round3(cx - dx), y: 0.75, width: w, height: h },
    { x: round3(cx + dx), y: 0.72, width: w, height: h },
  ];
}

/** 计算轻量化 RS 注意力隔离布局参数：全模式统一交叠框+delay6（apart 互斥框），同/0-LoRA 适当提高隔离强度防同权重串件；wide/very_wide 或偏置落位改用紧凑框避免宽屏生第三人。 */
export function computeRsLayoutConfig(
  layout: DrawMultiLayout,
  spacing: "together" | "apart",
  isSharedOrZeroLora: boolean,
  framing: DrawMultiFraming = "normal",
  placement: DrawMultiPlacement = "center",
  aspectRatio = 4 / 3,
): RsLayoutConfig {
  const spatialSeparation = isSharedOrZeroLora ? 0.95 : 0.9;
  const boundaryHoldSteps = isSharedOrZeroLora ? 4 : 3;
  const isWideOrShifted = framing === "wide" || placement !== "center";
  const isPortrait = aspectRatio < 1;

  if (framing === "very_wide") {
    const [pos0, pos1] = computeVeryWideBoxes(layout, spacing, placement, isPortrait);
    return {
      geometry: "box",
      pos0,
      pos1,
      interactionPreset: "delay6",
      spatialSeparation,
      boundaryHoldSteps,
    };
  }

  let pos0: RsRegionBox;
  let pos1: RsRegionBox;

  if (layout === "left_right") {
    if (spacing === "apart") {
      if (placement === "left") {
        pos0 = { x: 0.16, y: 0.52, width: 0.24, height: 0.84 };
        pos1 = { x: 0.42, y: 0.52, width: 0.24, height: 0.84 };
      } else if (placement === "right") {
        pos0 = { x: 0.58, y: 0.52, width: 0.24, height: 0.84 };
        pos1 = { x: 0.84, y: 0.52, width: 0.24, height: 0.84 };
      } else if (placement === "center_left" || placement === "center_right") {
        const w = isPortrait ? 0.36 : 0.32;
        const half = w / 2 + 0.01;
        const pcx = 0.5 + (placement === "center_left" ? -1 : 1) * (isPortrait ? 0.09 : 0.13);
        pos0 = { x: round3(pcx - half), y: 0.52, width: w, height: 0.84 };
        pos1 = { x: round3(pcx + half), y: 0.52, width: w, height: 0.84 };
      } else if (framing === "wide") {
        const w = isPortrait ? 0.36 : 0.32;
        pos0 = { x: 0.2, y: 0.52, width: w, height: 0.84 };
        pos1 = { x: 0.8, y: 0.52, width: w, height: 0.84 };
      } else {
        pos0 = { x: 0.24, y: 0.5, width: 0.44, height: 0.9 };
        pos1 = { x: 0.76, y: 0.5, width: 0.44, height: 0.9 };
      }
    } else if (!isWideOrShifted) {
      pos0 = { x: 0.33, y: 0.56, width: 0.58, height: 0.88 };
      pos1 = { x: 0.67, y: 0.46, width: 0.58, height: 0.88 };
    } else {
      const w = isPortrait ? 0.36 : 0.28;
      const h = 0.84;
      const dx = isPortrait ? 0.11 : 0.085;
      const cx = steppedCx(placement, [0.25, 0.37, 0.5, 0.63, 0.75], [0.32, 0.41, 0.5, 0.59, 0.68], isPortrait);
      const y0 = placement === "left" ? 0.5 : 0.54;
      const y1 = placement === "left" ? 0.54 : 0.5;
      pos0 = { x: round3(cx - dx), y: y0, width: w, height: h };
      pos1 = { x: round3(cx + dx), y: y1, width: w, height: h };
    }
  } else if (!isWideOrShifted) {
    if (layout === "top_bottom") {
      pos0 = { x: 0.36, y: 0.62, width: 0.62, height: 0.76 };
      pos1 = { x: 0.62, y: 0.36, width: 0.64, height: 0.72 };
    } else {
      pos0 = { x: 0.36, y: 0.6, width: 0.64, height: 0.78 };
      pos1 = { x: 0.64, y: 0.4, width: 0.64, height: 0.78 };
    }
  } else {
    const w = isPortrait ? 0.44 : 0.34;
    const dx = isPortrait ? 0.08 : 0.06;
    const cx = steppedCx(placement, [0.26, 0.38, 0.5, 0.62, 0.74], [0.33, 0.415, 0.5, 0.585, 0.67], isPortrait);
    if (layout === "top_bottom") {
      pos0 = { x: round3(cx - dx), y: 0.62, width: w, height: 0.68 };
      pos1 = { x: round3(cx + dx), y: 0.38, width: w, height: 0.64 };
    } else {
      pos0 = { x: round3(cx - dx), y: 0.58, width: w, height: 0.72 };
      pos1 = { x: round3(cx + dx), y: 0.42, width: w, height: 0.72 };
    }
  }

  return {
    geometry: "box",
    pos0,
    pos1,
    interactionPreset: "delay6",
    spatialSeparation,
    boundaryHoldSteps,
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

function ensureSentenceEnd(text: string): string {
  const cleaned = text.trim().replace(/,\s*$/, "");
  if (!cleaned) return "";
  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

function buildSceneSegment(
  args: {
    prompt: string;
    parts: readonly DrawMultiPart[];
    framing?: DrawMultiFraming;
    spacing?: "together" | "apart";
    placement?: DrawMultiPlacement;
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
    args.framing === "very_wide"
      ? [
          !/\bvery\s+wide\s+shot\b/i.test(normScene) ? "very wide shot" : undefined,
          !/\bfull\s+body\b/i.test(normScene) ? "full body" : undefined,
          !/\bscenery\b/i.test(normScene) ? "scenery" : undefined,
        ]
      : args.framing === "wide"
        ? [
            !/\bwide\s+shot\b/i.test(normScene) ? "wide shot" : undefined,
            !/\bfull\s+body\b/i.test(normScene) ? "full body" : undefined,
          ]
        : [];
  const spacingExtra =
    args.spacing === "apart" && !/\bstanding\s+apart\b/i.test(normScene)
      ? "standing apart"
      : undefined;
  const placementExtra =
    args.placement === "left" && !/\b(?:on\s+the\s+left(?:\s+side)?|left\s+side\s+of\s+the\s+frame)\b/i.test(normScene)
      ? "on the left side of the frame"
      : args.placement === "right" && !/\b(?:on\s+the\s+right(?:\s+side)?|right\s+side\s+of\s+the\s+frame)\b/i.test(normScene)
        ? "on the right side of the frame"
        : undefined;
  const extras = [...framingExtra, spacingExtra, placementExtra].filter((s): s is string => Boolean(s));
  if (extras.length === 0) return normScene;
  const sentBreak = /([.!?]+)(\s+)(?=\S)/.exec(normScene);
  if (sentBreak) {
    const firstStem = normScene.slice(0, sentBreak.index).trimEnd();
    const firstPunct = sentBreak[1]!;
    const ws = sentBreak[2]!;
    const rest = normScene.slice(sentBreak.index + sentBreak[0].length);
    return `${deps.joinPromptSegments([firstStem, ...extras])}${firstPunct}${ws}${rest}`;
  }
  const punctMatch = normScene.match(/([.!?]+)$/);
  const stem = punctMatch ? normScene.slice(0, -punctMatch[1].length).trimEnd() : normScene;
  const trailingPunct = punctMatch ? punctMatch[1] : "";
  return `${deps.joinPromptSegments([stem, ...extras])}${trailingPunct}`;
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

/** 生成句号分句的双人正文（供 Stage 2 全局轻精修锁定各角色瞳色/服饰，避免 Qwen3 跨体串色）。 */
export function buildDualBasePrompt(
  args: {
    prompt: string;
    parts: readonly DrawMultiPart[];
    layout: DrawMultiLayout;
    framing?: DrawMultiFraming;
    spacing?: "together" | "apart";
    placement?: DrawMultiPlacement;
    stripScoreTags?: boolean;
  },
  deps: DualPromptDeps,
): string {
  const sceneSegment = buildSceneSegment(args, deps);
  const baseSpecs = LAYOUT_SPECS[args.layout];
  const shiftedPrefixes = args.placement && args.placement !== "center" ? SHIFTED_LAYOUT_PREFIXES[args.layout] : undefined;
  const specs = shiftedPrefixes
    ? ([
        { prefix: shiftedPrefixes[0], starter: baseSpecs[0].starter },
        { prefix: shiftedPrefixes[1], starter: baseSpecs[1].starter },
      ] as const)
    : baseSpecs;
  const clauses = [0, 1].map((i) => formatPartClause(args.parts[i]!, specs[i]!, args.stripScoreTags, deps));
  return deps.joinPromptSegments([ensureSentenceEnd(sceneSegment), ...clauses.map(ensureSentenceEnd)]);
}

/** Stage 1 `common` 清洗结果：纯净场景词 + 剥离出的互动/朝向词（回填到角色槽）+ 是否含 full body。 */
export interface Stage1SceneSplit {
  readonly cleanScene: string;
  readonly interactionTags: readonly string[];
  readonly fullBody: boolean;
}

const STAGE1_SUBJECT_COUNT = /^(?:\d+\s*(?:girl|boy|other)s?|multiple\s+(?:girls|boys|others)|solo)$/i;
const STAGE1_FULL_BODY = /^full[\s-]*body$/i;
/** 纯方位短语（含 placement 自动补的 on the right side of the frame），仅描述人物位置，空景/场景不需要。 */
const STAGE1_POSITION_ONLY = /^(?:on\s+)?(?:the\s+)?(?:left|right)(?:\s+side)?(?:\s+of\s+the\s+(?:frame|image|picture|canvas))?$/i;
/** 仅剥离不回填角色槽的布局词（apart 布局由区域框表达）。 */
const STAGE1_LAYOUT_ONLY = /^(?:standing\s+apart|apart|separate|far\s+apart\s+from\s+each\s+other)$/i;
const STAGE1_PERSON_WORD = /\b(?:girls?|boys?|women?|men|person|people|they|both|characters?|figures?|others)\b/i;
const STAGE1_SIDE_PHRASE = /\b(?:left|right)\b/i;
const STAGE1_INTERACTION = /\b(?:holding\s+(?:hands?|each\s+other'?s?\s+hand)|hand\s+in\s+hand|hands\s+held|walking\s+together|standing\s+together|sitting\s+together|running\s+together|dancing\s+together|walking\s+(?:towards?|to)\s+(?:the\s+)?(?:viewer|camera)|looking\s+at\s+(?:the\s+)?viewer|looking\s+at\s+(?:each\s+other|one\s+another|partner)|front\s+view|three-quarter\s+view|from\s+behind|back\s+view|rear\s+view|facing\s+(?:the\s+)?viewer|facing\s+(?:each\s+other|one\s+another)|hugging|embracing|kissing|cuddling|arm\s+in\s+arm|linking\s+arms|interlocked\s+(?:fingers|arms)|piggyback|carrying|looking\s+back|waving|gazing\s+at\s+(?:each\s+other|one\s+another)|side\s+view|profile\s+view)\b/i;

/**
 * 把 Stage 1 `common` 顶层 prompt 拆成「纯净场景/光照/镜头词」与「人物相关词」：
 * RS routing.py 会让 background cell 吃到 common 里的人物词并把人拉回居中，
 * 所以人数词、full body、人物方位短语、互动/朝向短语全部剥离（后两类回填到角色槽）。
 */
export function splitSceneForRegionalStage1(scene: string): Stage1SceneSplit {
  const kept: string[] = [];
  const interactionTags: string[] = [];
  let fullBody = false;
  // 先按句子再按逗号切 token，保证句尾标点跟随句子而不是把下一句吞进同一 token。
  const sentences = scene.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const sentencePunct = sentence.match(/[.!?]+$/)?.[0] ?? "";
    const tokens = sentence.split(/,\s*/).map((t) => t.trim()).filter(Boolean);
    const keptInSentence: string[] = [];
    let carryPunct = "";
    for (const raw of tokens) {
      const punct = raw.match(/[.!?]+$/)?.[0] ?? "";
      const body = punct ? raw.slice(0, -punct.length).trimEnd() : raw;
      if (!body) continue;
      let kind: "keep" | "drop" | "interaction" = "keep";
      if (STAGE1_SUBJECT_COUNT.test(body) || STAGE1_POSITION_ONLY.test(body) || STAGE1_LAYOUT_ONLY.test(body)) {
        kind = "drop";
      } else if (STAGE1_FULL_BODY.test(body)) {
        fullBody = true;
        kind = "drop";
      } else if (STAGE1_INTERACTION.test(body)) {
        kind = "interaction";
      } else if (STAGE1_PERSON_WORD.test(body) && STAGE1_SIDE_PHRASE.test(body)) {
        kind = "drop";
      }
      if (kind === "keep") {
        keptInSentence.push(body);
        carryPunct = punct || carryPunct;
      } else {
        if (kind === "interaction") interactionTags.push(body);
        if (punct) carryPunct = punct;
      }
    }
    if (keptInSentence.length === 0) continue;
    keptInSentence[keptInSentence.length - 1] = `${keptInSentence[keptInSentence.length - 1]}${carryPunct || sentencePunct}`;
    kept.push(keptInSentence.join(", "));
  }
  const seen = new Set<string>();
  const uniqueInteractions = interactionTags.filter((tag) => {
    const key = tag.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { cleanScene: kept.join(" "), interactionTags: uniqueInteractions, fullBody };
}

function enrichSlotText(base: string, tags: readonly string[]): string {
  const lower = base.toLowerCase();
  const add = tags.filter((t) => !lower.includes(t.toLowerCase()));
  return add.length > 0 ? `${base}, ${add.join(", ")}` : base;
}

export interface RsScenerySlot {
  readonly box: RsRegionBox;
  readonly text: string;
}

/** RS 框安全边距：所有生成的 box 的四边都必须离画幅至少这么多，防 RSMultiCharacterFinalize 报 box outside image。 */
const BOX_MARGIN = 0.005;
/** 左/右空景框最小宽度，低于此值不值得单独占槽。 */
const MIN_SIDE_SCENERY_WIDTH = 0.08;
/** 角色头顶离画顶至少这么高才值得压顶。 */
const MIN_TOP_SCENERY_HEIGHT = 0.15;

function edgesToBox(left: number, top: number, right: number, bottom: number): RsRegionBox {
  const width = round3(right - left);
  const height = round3(bottom - top);
  let x = round3((left + right) / 2);
  let y = round3((top + bottom) / 2);
  // round3 四舍五入可能把中心进位到边距之外（如 0.7375 → 0.738 使右缘 0.9955），按 0.001 步长夹回安全区。
  const hi = 1 - BOX_MARGIN;
  const floor3 = (v: number) => Math.floor(v * 1000 + 1e-9) / 1000;
  const ceil3 = (v: number) => Math.ceil(v * 1000 - 1e-9) / 1000;
  if (x - width / 2 < BOX_MARGIN - 1e-9) x = ceil3(BOX_MARGIN + width / 2);
  if (x + width / 2 > hi + 1e-9) x = floor3(hi - width / 2);
  if (y - height / 2 < BOX_MARGIN - 1e-9) y = ceil3(BOX_MARGIN + height / 2);
  if (y + height / 2 > hi + 1e-9) y = floor3(hi - height / 2);
  return { x, y, width, height };
}

/**
 * 偏置/超远景时在双人联合外接矩形之外铺空景框：左侧、右侧（覆盖角色高度带）与压顶（全宽），
 * 文本为 no humans + 纯净场景词，彻底锁死留白区不长人、头顶不被拉高。
 */
export function computeSceneryBoxes(pos0: RsRegionBox, pos1: RsRegionBox, cleanScene: string): readonly RsScenerySlot[] {
  const leftEdge = Math.min(pos0.x - pos0.width / 2, pos1.x - pos1.width / 2);
  const rightEdge = Math.max(pos0.x + pos0.width / 2, pos1.x + pos1.width / 2);
  const topEdge = Math.min(pos0.y - pos0.height / 2, pos1.y - pos1.height / 2);
  const scene = cleanScene.trim();
  const slots: RsScenerySlot[] = [];
  const hasTop = topEdge - BOX_MARGIN >= MIN_TOP_SCENERY_HEIGHT;
  if (hasTop) {
    slots.push({
      box: edgesToBox(BOX_MARGIN, BOX_MARGIN, 1 - BOX_MARGIN, topEdge - BOX_MARGIN),
      text: `no humans, sky, upper scenery${scene ? `, ${scene}` : ""}`,
    });
  }
  const sideTop = hasTop ? topEdge : BOX_MARGIN;
  if (leftEdge - BOX_MARGIN >= MIN_SIDE_SCENERY_WIDTH) {
    slots.push({
      box: edgesToBox(BOX_MARGIN, sideTop, leftEdge - BOX_MARGIN, 1 - BOX_MARGIN),
      text: `no humans, empty scenery${scene ? `, ${scene}` : ""}`,
    });
  }
  if (1 - BOX_MARGIN - rightEdge >= MIN_SIDE_SCENERY_WIDTH) {
    slots.push({
      box: edgesToBox(rightEdge + BOX_MARGIN, sideTop, 1 - BOX_MARGIN, 1 - BOX_MARGIN),
      text: `no humans, empty scenery${scene ? `, ${scene}` : ""}`,
    });
  }
  return slots;
}

function buildRsPromptNode(
  parts: readonly DrawMultiPart[],
  slotExtra: readonly string[],
  scenery: readonly RsScenerySlot[],
  pbypass: string | undefined,
  stripScoreTags: boolean | undefined,
  deps: DualPromptDeps,
): Node {
  const total = 2 + scenery.length;
  const inputs: Record<string, unknown> = { character_count: total };
  for (let i = 0; i < 2; i++) {
    const part = parts[i]!;
    const roleInject = formatRoleInject(part, deps);
    const normText = enrichSlotText(deps.normalizeAnimaPrompt(part.text, { stripScoreTags }), slotExtra);
    inputs[`character${i + 1}_enable`] = true;
    inputs[`character${i + 1}_kind`] = "character";
    inputs[`character${i + 1}`] = deps.joinPromptSegments([pbypass, roleInject, normText]);
  }
  scenery.forEach((slot, idx) => {
    const n = idx + 3;
    inputs[`character${n}_enable`] = true;
    inputs[`character${n}_kind`] = "character";
    inputs[`character${n}`] = slot.text;
  });
  for (let idx = total + 1; idx <= 10; idx++) {
    inputs[`character${idx}_enable`] = false;
    inputs[`character${idx}_kind`] = "character";
  }
  return { class_type: "RSMultiCharacterPrompt", inputs };
}

function buildRsLoraNode(
  parts: readonly DrawMultiPart[],
  isSharedOrZeroLora: boolean,
  sceneryCount: number,
): Node {
  const total = 2 + sceneryCount;
  const inputs: Record<string, unknown> = {
    character_count: total,
    lora_application_mode: "normal",
    building_pipe: ["301", 0],
  };
  for (let idx = 1; idx <= 10; idx++) {
    const lora = !isSharedOrZeroLora && idx <= 2 ? parts[idx - 1]?.role?.lora : undefined;
    const strength = lora ? Math.min(lora.weight, MAX_REGIONAL_LORA_WEIGHT) : 1;
    inputs[`character${idx}_lora`] = lora?.file ?? "None";
    inputs[`character${idx}_lora_strength`] = strength;
    inputs[`character${idx}_lora_clip_strength`] = strength;
  }
  return { class_type: "RSMultiCharacterLoRA", inputs };
}

function buildRsPositionNode(layoutCfg: RsLayoutConfig, scenery: readonly RsScenerySlot[]): Node {
  const total = 2 + scenery.length;
  const inputs: Record<string, unknown> = {
    character_count: total,
    building_pipe: ["302", 0],
  };
  const boxes: RsRegionBox[] = [layoutCfg.pos0, layoutCfg.pos1, ...scenery.map((s) => s.box)];
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]!;
    inputs[`character${i + 1}_geometry`] = "box";
    inputs[`character${i + 1}_x`] = box.x;
    inputs[`character${i + 1}_y`] = box.y;
    inputs[`character${i + 1}_width`] = box.width;
    inputs[`character${i + 1}_height`] = box.height;
  }
  for (let idx = total + 1; idx <= 10; idx++) {
    inputs[`character${idx}_geometry`] = "point";
    inputs[`character${idx}_x`] = 0.5;
    inputs[`character${idx}_y`] = 0.5;
    inputs[`character${idx}_width`] = 0.4;
    inputs[`character${idx}_height`] = 0.8;
  }
  return { class_type: "RSMultiCharacterPosition", inputs };
}

/** 构造轻量化 RSMultiCharacterSampler + RSMultiCharacterInteraction + 锁瞳色轻精修 Stage 2 双人图；`fast` 时跳过 Stage 2b 并降步数/放大倍率（与单人 fast 对齐）。 */
export function buildRegionalMultiGraph(input: RegionalMultiInput, deps: RegionalMultiDeps): Graph {
  deps.validateParts(input.parts);
  assertValidCanvas(input.width, input.height);

  const layout: DrawMultiLayout = input.layout ?? "left_right";
  const spacing = input.spacing ?? "together";
  const lora0 = input.parts[0]?.role?.lora;
  const lora1 = input.parts[1]?.role?.lora;
  const isSameLora = lora0 !== undefined && lora1 !== undefined && lora0.file === lora1.file;
  const isSharedOrZeroLora = (!lora0 && !lora1) || isSameLora;
  const layoutCfg = computeRsLayoutConfig(
    layout,
    spacing,
    isSharedOrZeroLora,
    input.framing ?? "normal",
    input.placement ?? "center",
    input.width / input.height,
  );

  const g = structuredClone(deps.singleTemplate);
  if (input.modelFile) g["1"].inputs.unet_name = input.modelFile;
  for (const id of DELETED_SINGLE_NODES) delete g[id];

  const loraMode = input.loraMode ?? "remap";
  let baseModel: Link;
  let baseClip: Link;
  let s2ModelSrc: Link;
  let s2ClipSrc: Link;
  if (isSameLora) {
    const sharedWeight = Math.min(Math.max(lora0.weight, lora1.weight), MAX_SHARED_LORA_WEIGHT);
    g["4"] = deps.loraLoader(["1", 0], ["2", 0], lora0.file, sharedWeight, loraMode);
    baseModel = ["4", 0];
    baseClip = ["4", 1];
    s2ModelSrc = ["4", 0];
    s2ClipSrc = ["4", 1];
  } else {
    delete g["4"];
    baseModel = ["1", 0];
    baseClip = ["2", 0];
    s2ModelSrc = ["1", 0];
    s2ClipSrc = ["2", 0];
  }

  const disableShift = input.disableShift === true;
  if (disableShift) {
    // 单人模板自带 98/99，disableShift 时删除，采样器直连 baseModel / s2ModelSrc
    delete g["98"];
    delete g["99"];
  } else {
    g["98"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: baseModel, shift: 6 } };
    g["99"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: s2ModelSrc, shift: 3.5 } };
  }

  const stripScoreTags = input.promptProfile?.stripScoreTags;
  const qualityPrefix = deps.resolveQualityPrefix(deps.defaultQualityPrefix, input.promptProfile);
  const styleSuffix = deps.stripTrailingComma(input.promptProfile?.styleSuffix ?? deps.defaultStyleSuffix);
  const negative = deps.resolveNegative(deps.defaultNegative, input.promptProfile, input.nbypass);

  const sceneSegment = buildSceneSegment(
    {
      prompt: input.prompt,
      parts: input.parts,
      framing: input.framing,
      spacing: input.spacing,
      placement: input.placement,
      stripScoreTags,
    },
    deps,
  );
  // 偏置落位或超远景：Stage 1 common 去人物词 + 偏置侧铺空景框；普通居中保持 2 槽向后兼容。
  const placement = input.placement ?? "center";
  const framing = input.framing ?? "normal";
  const needsSceneryIsolation = placement !== "center" || framing === "very_wide";
  const stage1Split = needsSceneryIsolation ? splitSceneForRegionalStage1(sceneSegment) : undefined;
  const stage1Scene = stage1Split ? stage1Split.cleanScene : sceneSegment;
  const slotExtra = stage1Split
    ? [
        ...stage1Split.interactionTags,
        ...(stage1Split.fullBody && framing !== "normal" ? ["full body"] : []),
      ]
    : [];
  const scenery = needsSceneryIsolation ? computeSceneryBoxes(layoutCfg.pos0, layoutCfg.pos1, stage1Scene) : [];
  const stage1Prompt = deps.joinPromptSegments([qualityPrefix, input.bypass, stage1Scene, styleSuffix]);
  const dualBody = buildDualBasePrompt(
    {
      prompt: input.prompt,
      parts: input.parts,
      layout,
      framing: input.framing,
      spacing: input.spacing,
      placement: input.placement,
      stripScoreTags,
    },
    deps,
  );
  const stage2Positive = deps.joinPromptSegments([qualityPrefix, input.bypass, input.pbypass, dualBody, styleSuffix]);

  g["301"] = buildRsPromptNode(input.parts, slotExtra, scenery, input.pbypass, stripScoreTags, deps);
  g["302"] = buildRsLoraNode(input.parts, isSharedOrZeroLora, scenery.length);
  g["303"] = buildRsPositionNode(layoutCfg, scenery);
  g["304"] = {
    class_type: "RSMultiCharacterInteraction",
    inputs: {
      preset: layoutCfg.interactionPreset,
      delay_steps: 6,
      decrement: 0.2,
      building_pipe: ["303", 0],
    },
  };
  g["305"] = {
    class_type: "RSMultiCharacterFinalize",
    inputs: { building_pipe: ["304", 0] },
  };

  const seed = input.seed ?? randomBytes(4).readUInt32BE(0);
  const passSeed = input.passSeed ?? randomBytes(4).readUInt32BE(0);
  const label = input.label ?? "sit-haystack";

  g["11"] = {
    class_type: "RSMultiCharacterSampler",
    inputs: {
      model: disableShift ? baseModel : ["98", 0],
      clip: baseClip,
      vae: ["3", 0],
      character_pipe: ["305", 0],
      prompt: stage1Prompt,
      negative_prompt: negative,
      width: input.width,
      height: input.height,
      seed,
      steps: input.fast === true ? 22 : 30,
      cfg: 4.5,
      sampler_name: "euler_ancestral",
      scheduler: "sgm_uniform",
      autosave: false,
      save_format: "PNG",
      webp_quality: 90,
      prompt_syntax: "ComfyUI",
      use_image_settings: false,
      region_feather: 0.04,
      initial_common_prior: 0.05,
      common_after_step3_boost: 0.1,
      initial_character_gain: 1.7,
      initial_spatial_separation: layoutCfg.spatialSeparation,
      boundary_hold_steps: layoutCfg.boundaryHoldSteps,
      boundary_decrement: 0.2,
      layout_method: "regional",
    },
  };
  g["12"] = {
    class_type: "SaveImage",
    inputs: { images: ["11", 0], filename_prefix: `interaction/${label}/initial` },
  };

  const fast = input.fast === true;
  g["22"].inputs.image = ["11", 0];
  // 模板默认 27 → 28(VAEDecode) → 38，fast 跳过 Stage 2b 时该链直接作为最终输出。
  g["38"].inputs.images = ["28", 0];
  g["23"].inputs.scale_by = fast ? 0.3 : 0.35;
  g["25"] = { class_type: "CLIPTextEncode", inputs: { text: stage2Positive, clip: s2ClipSrc } };
  g["26"] = { class_type: "CLIPTextEncode", inputs: { text: negative, clip: s2ClipSrc } };
  g["27"] = {
    class_type: "KSampler",
    inputs: {
      model: disableShift ? s2ModelSrc : ["99", 0],
      positive: ["25", 0],
      negative: ["26", 0],
      latent_image: ["24", 0],
      seed: passSeed,
      steps: fast ? 8 : 14,
      cfg: 4.2,
      sampler_name: "er_sde",
      scheduler: "simple",
      denoise: 0.12,
    },
  };
  g["38"].inputs.filename_prefix = `interaction/${label}/final`;

  if (!fast) {
    deps.applyStage2b(g, {
      upscaleLoaderId: "21",
      positiveLink: ["25", 0],
      negativeLink: ["26", 0],
      vaeLink: ["3", 0],
      outNode: "38",
      modelLink: disableShift ? s2ModelSrc : undefined,
    });
    g["199"].inputs.steps = 10;
    g["199"].inputs.cfg = 4.2;
    g["199"].inputs.denoise = 0.08;
  }

  deps.applyHd(g, input.hd, "38");
  return g;
}
