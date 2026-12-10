export const DEFAULT_DRAW_BACKEND = "anima3.8b";

/** 10 个内置底模后端，一模型一独立管线（与 `models.ts` 的 DRAW_MODELS 严格 1:1）。 */
export const DRAW_BACKEND_IDS = [
  "anima3.8b",
  "anima2.9b",
  "miaomiao-2.9b",
  "nova-2.9b",
  "hooch-2.9b",
  "anima2b",
  "anima2b-v30",
  "anima3.8b-v30e25",
  "anima2b-v30e25",
  "krea2",
] as const;

export type DrawBackendId = (typeof DRAW_BACKEND_IDS)[number];
