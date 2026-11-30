import type { DrawBackendId } from "./backends/ids.ts";

export const DRAW_MODEL_KEYS = [
  "deltamix-3.8b",
  "2.9v8",
  "2.9v7.5",
  "MiaoMiao_Anima_LH3D2.9B_1.0",
  "NovaAnimeAMV70",
  "one-obsession",
  "krea2-anime",
] as const;

export type DrawModelKey = (typeof DRAW_MODEL_KEYS)[number];

export interface DrawModelSpec {
  readonly key: DrawModelKey;
  readonly backendId: DrawBackendId;
  readonly file: string;
  readonly label: string;
}

const SPECS: readonly DrawModelSpec[] = [
  {
    key: "deltamix-3.8b",
    backendId: "anima3.8b",
    file: "DeltaMix 3.8B V8.safetensors",
    label: "DeltaMix 3.8B",
  },
  {
    key: "2.9v8",
    backendId: "anima2.9b",
    file: "2.9V8.safetensors",
    label: "Anima DeltaMix 2.9B V8",
  },
  {
    key: "2.9v7.5",
    backendId: "anima2.9b",
    file: "2.9DeMixV7.5.safetensors",
    label: "Anima DeltaMix 2.9B V7.5",
  },
  {
    key: "MiaoMiao_Anima_LH3D2.9B_1.0",
    backendId: "anima2.9b",
    file: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
    label: "MiaoMiao 3D Anima 2.9B",
  },
  {
    key: "NovaAnimeAMV70",
    backendId: "anima2.9b",
    file: "NovaAnimeAMV70.safetensors",
    label: "Nova Anime AM v7.0 (2.9B)",
  },
  {
    key: "one-obsession",
    backendId: "anima2b",
    file: "oneObsessionAnima_v40.safetensors",
    label: "OneObsession Anima 2B",
  },
  {
    key: "krea2-anime",
    backendId: "krea2",
    file: "krea2_anime_tuned_turbo_fp8_scaled.safetensors",
    label: "Krea 2 Anime-tuned",
  },
];

export const DRAW_MODELS: ReadonlyMap<string, DrawModelSpec> = new Map(
  SPECS.map((spec) => [spec.key, spec]),
);

export function resolveDrawModel(key: string): DrawModelSpec | undefined {
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  return DRAW_MODELS.get(trimmed);
}
