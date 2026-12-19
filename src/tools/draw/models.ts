import type { DrawBackendId } from "./backends/ids.ts";

export const DRAW_MODEL_KEYS = [
  "DeltaMix 3.8B V8",
  "Anima DeltaMix 2.9B V8",
  "MiaoMiao_Anima_LH3D2.9B_1.0",
  "NovaAnimeAMV70",
  "HoocH_Hentai_v20",
  "oneObsessionAnima_v40",
  "oneObsessionAnima_v30",
  "Anima-3.8B v30e25",
  "Anima-Aesthetic v30e25",
  "Krea 2 Anime-tuned",
  "Glossline_Anima_3.8B",
  "NovaReOrangeAMV10",
  "DeltaMix 3.8B Q35 V6",
  "Wan + DeltaMix 3.8B V8",
] as const;

export type DrawModelKey = (typeof DRAW_MODEL_KEYS)[number];

export interface DrawModelSpec {
  readonly key: DrawModelKey;
  readonly backendId: DrawBackendId;
  readonly file: string;
  readonly label: string;
}

/** 一模型一独立管线：每个模型 key 映射到各自专属 backendId，默认正负向词唯一事实源归属各后端显式 JSON（test/draw-models.test.ts 与 test/draw-workflow-json.test.ts 守卫）。 */
const SPECS: readonly DrawModelSpec[] = [
  {
    key: "DeltaMix 3.8B V8",
    backendId: "anima3.8b",
    file: "DeltaMix 3.8B V8.safetensors",
    label: "DeltaMix 3.8B V8",
  },
  {
    key: "Anima DeltaMix 2.9B V8",
    backendId: "anima2.9b",
    file: "2.9V8.safetensors",
    label: "Anima DeltaMix 2.9B V8",
  },
  {
    key: "MiaoMiao_Anima_LH3D2.9B_1.0",
    backendId: "miaomiao-2.9b",
    file: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
    label: "MiaoMiao 3D Anima 2.9B",
  },
  {
    key: "NovaAnimeAMV70",
    backendId: "nova-2.9b",
    file: "NovaAnimeAMV70.safetensors",
    label: "Nova Anime AM v7.0 (2.9B)",
  },
  {
    key: "HoocH_Hentai_v20",
    backendId: "hooch-2.9b",
    file: "HoocH_Hentai_v20.safetensors",
    label: "Hooch Anima v2.0 (2.9B)",
  },
  {
    key: "oneObsessionAnima_v40",
    backendId: "anima2b",
    file: "oneObsessionAnima_v40.safetensors",
    label: "OneObsession Anima 2B",
  },
  {
    key: "oneObsessionAnima_v30",
    backendId: "anima2b-v30",
    file: "oneObsessionAnima_v30.safetensors",
    label: "OneObsession Anima 2B v3.0",
  },
  {
    key: "Anima-3.8B v30e25",
    backendId: "anima3.8b-v30e25",
    file: "Anima-3.8B-v1.1-v30e25.safetensors",
    label: "Anima-3.8B v1.1 + v30e25 (ext 0.5)",
  },
  {
    key: "Anima-Aesthetic v30e25",
    backendId: "anima2b-v30e25",
    file: "Anima-Aesthetic-v1.1-v30e25.safetensors",
    label: "Anima-Aesthetic v1.1 + v30e25 (2B)",
  },
  {
    key: "Krea 2 Anime-tuned",
    backendId: "krea2",
    file: "krea2_anime_tuned_turbo_fp8_scaled.safetensors",
    label: "Krea 2 Anime-tuned",
  },
  {
    key: "Glossline_Anima_3.8B",
    backendId: "glossline-3.8b",
    file: "Glossline_Anima_3.8B.safetensors",
    label: "Glossline Anima 3.8B",
  },
  {
    key: "NovaReOrangeAMV10",
    backendId: "nova-reorange-2.9b",
    file: "NovaReOrangeAMV10.safetensors",
    label: "Nova ReOrange AM v1.0 (2.9B)",
  },
  {
    key: "DeltaMix 3.8B Q35 V6",
    backendId: "anima3.8b-q35",
    file: "DeltaMix 3.8 1.1 V6.safetensors",
    label: "DeltaMix 3.8B Qwen 3.5 V6",
  },
  {
    key: "Wan + DeltaMix 3.8B V8",
    backendId: "anima3.8b-wan",
    file: "DeltaMix 3.8B V8.safetensors",
    label: "Wan + DeltaMix 3.8B V8",
  },
];

/** 底模常用别名：同时渲染进画图 Agent 底模目录，并作为 resolveDrawModel 大小写不敏感兜底。 */
export const DRAW_MODEL_ALIASES: Readonly<Partial<Record<DrawModelKey, readonly string[]>>> = {
  "DeltaMix 3.8B V8": ["3.8b", "v8"],
  "oneObsessionAnima_v30": ["2b", "v30", "30"],
};

export const DRAW_MODELS: ReadonlyMap<string, DrawModelSpec> = new Map(
  SPECS.map((spec) => [spec.key, spec]),
);

/**
 * 严格纯 Danbooru tag 底模（仅 oneObsessionAnima_v30）：只吃纯英文逗号分隔的 Danbooru tag，不写英文自然语言长句。
 * 其余 Anima 底模（含 2B 的 oneObsessionAnima_v40 / Anima-Aesthetic v30e25）一律走「少量核心 tag + 英文自然语言画面描述」，
 * 各底模的写法差异由 agents/draw-model-guides.md 的专属指南承载，不在这里扩集合。
 * 唯一事实源：底模目录标注与 planLocalDraw / prepareCloudDrawArgs 的自纠护栏都从这里取（test/draw-models.test.ts 守卫）。
 */
export const TAG_ONLY_DRAW_BACKENDS: ReadonlySet<DrawBackendId> = new Set<DrawBackendId>([
  "anima2b-v30",
]);

export function isTagOnlyDrawBackend(backendId: string): boolean {
  return TAG_ONLY_DRAW_BACKENDS.has(backendId as DrawBackendId);
}

/**
 * 底模专属指南（agents/draw-model-guides.md）逐行缩进 2 空格，作为嵌套列表紧附在底模目录对应条目下方；
 * 无指南的底模返回空数组，目录保持原样。空行保持为空，避免行尾空白。
 */
export function renderDrawModelGuideLines(key: string, modelGuides?: Readonly<Record<string, string>>): string[] {
  const guide = modelGuides?.[key]?.trim();
  if (!guide) return [];
  return guide
    .split("\n")
    .map((line) => {
      const text = line.trimEnd();
      return text.trim() ? `  ${text}` : "";
    });
}

const DRAW_MODELS_BY_ALIAS: ReadonlyMap<string, DrawModelSpec> = new Map(
  SPECS.flatMap((spec) => (DRAW_MODEL_ALIASES[spec.key] ?? []).map((alias) => [alias.toLowerCase(), spec] as const)),
);

/** 按模型文件反查默认底模：先到先得（DeltaMix 3.8B V8.safetensors 始终映射回 anima3.8b）。 */
const DRAW_MODELS_BY_FILE: ReadonlyMap<string, DrawModelSpec> = (() => {
  const map = new Map<string, DrawModelSpec>();
  for (const spec of SPECS) {
    if (!map.has(spec.file)) map.set(spec.file, spec);
  }
  return map;
})();

export function resolveDrawModel(key: string): DrawModelSpec | undefined {
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  return DRAW_MODELS.get(trimmed) ?? DRAW_MODELS_BY_ALIAS.get(trimmed.toLowerCase());
}

export function resolveDrawModelByFile(file: string): DrawModelSpec | undefined {
  const trimmed = file.trim();
  if (!trimmed) return undefined;
  return DRAW_MODELS_BY_FILE.get(trimmed);
}
