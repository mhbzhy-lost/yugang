import type { DrawBackendId } from "./backends/ids.ts";
import type { DrawPromptProfile } from "./backends/types.ts";

export const DRAW_MODEL_KEYS = [
  "DeltaMix 3.8B V8",
  "DeltaMix 3.8B V9",
  "Anima DeltaMix 2.9B V8",
  "MiaoMiao_Anima_LH3D2.9B_1.0",
  "NovaAnimeAMV70",
  "HoocH_Hentai_v20",
  "oneObsessionAnima_v40",
  "Krea 2 Anime-tuned",
] as const;

export type DrawModelKey = (typeof DRAW_MODEL_KEYS)[number];

export interface DrawModelSpec {
  readonly key: DrawModelKey;
  readonly backendId: DrawBackendId;
  readonly file: string;
  readonly label: string;
  readonly promptProfile?: DrawPromptProfile;
}

/** 一模型一独立管线：每个模型 key 映射到各自专属 backendId，任意两个模型不得共用同一后端（test/draw-models.test.ts 守卫）。 */
const SPECS: readonly DrawModelSpec[] = [
  {
    key: "DeltaMix 3.8B V8",
    backendId: "anima3.8b",
    file: "DeltaMix 3.8B V8.safetensors",
    label: "DeltaMix 3.8B V8",
    // 默认 0 质量前缀 + 尾部质量词（作者负向词、保留 score tag）；qualityBoost 时才前置作者推荐质量起手词
    promptProfile: {
      qualityPrefix: "",
      qualityBoostPrefix: "masterpiece, best quality, ultra detailed, absurdres, sharp focus, intricate details, cinematic dramatic lighting, strong chiaroscuro, ",
      styleSuffix: "masterpiece, best quality, absurdres, score_7",
      negativeBaseline: "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands, pubic hair, lips, shiny skin, old, early, monochrome, greyscale",
      stripScoreTags: false,
    },
  },
  {
    key: "DeltaMix 3.8B V9",
    backendId: "anima3.8b-v9",
    file: "DeltaMix 3.8B V9.safetensors",
    label: "DeltaMix 3.8B V9",
    // V9 管线默认 0 质量前缀 / 0 styleSuffix / 作者负向词，均由 anima3.8b-v9 后端内置；qualityBoost 时才前置作者推荐质量起手词
    promptProfile: {
      qualityPrefix: "",
      qualityBoostPrefix: "masterpiece, best quality, ultra detailed, absurdres, sharp focus, intricate details, cinematic dramatic lighting, strong chiaroscuro, ",
      stripScoreTags: false,
    },
  },
  {
    key: "Anima DeltaMix 2.9B V8",
    backendId: "anima2.9b",
    file: "2.9V8.safetensors",
    label: "Anima DeltaMix 2.9B V8",
    promptProfile: { stripScoreTags: false },
  },
  {
    key: "MiaoMiao_Anima_LH3D2.9B_1.0",
    backendId: "miaomiao-2.9b",
    file: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
    label: "MiaoMiao 3D Anima 2.9B",
    promptProfile: { stripScoreTags: false },
  },
  {
    key: "NovaAnimeAMV70",
    backendId: "nova-2.9b",
    file: "NovaAnimeAMV70.safetensors",
    label: "Nova Anime AM v7.0 (2.9B)",
    promptProfile: { stripScoreTags: false },
  },
  {
    key: "HoocH_Hentai_v20",
    backendId: "hooch-2.9b",
    file: "HoocH_Hentai_v20.safetensors",
    label: "Hooch Anima v2.0 (2.9B)",
    promptProfile: { stripScoreTags: false },
  },
  {
    key: "oneObsessionAnima_v40",
    backendId: "anima2b",
    file: "oneObsessionAnima_v40.safetensors",
    label: "OneObsession Anima 2B",
    promptProfile: { stripScoreTags: false },
  },
  {
    key: "Krea 2 Anime-tuned",
    backendId: "krea2",
    file: "krea2_anime_tuned_turbo_fp8_scaled.safetensors",
    label: "Krea 2 Anime-tuned",
  },
];

export const DRAW_MODELS: ReadonlyMap<string, DrawModelSpec> = new Map(
  SPECS.map((spec) => [spec.key, spec]),
);

const DRAW_MODELS_BY_FILE: ReadonlyMap<string, DrawModelSpec> = new Map(
  SPECS.map((spec) => [spec.file, spec]),
);

export function resolveDrawModel(key: string): DrawModelSpec | undefined {
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  return DRAW_MODELS.get(trimmed);
}

export function resolveDrawModelByFile(file: string): DrawModelSpec | undefined {
  const trimmed = file.trim();
  if (!trimmed) return undefined;
  return DRAW_MODELS_BY_FILE.get(trimmed);
}
