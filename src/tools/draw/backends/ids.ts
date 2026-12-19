export const DEFAULT_DRAW_BACKEND = "anima3.8b";

/** 14 个内置底模后端，一模型一独立管线（与 `models.ts` 的 DRAW_MODELS 严格 1:1）。 */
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
  "glossline-3.8b",
  "nova-reorange-2.9b",
  "anima3.8b-q35",
  "anima3.8b-wan",
] as const;

export type DrawBackendId = (typeof DRAW_BACKEND_IDS)[number];

/** fish.config.json drawBackend 可配置的 13 个独立本地底模（排除主鱼专用混合管线 anima3.8b-wan）。 */
export const CONFIGURABLE_DRAW_BACKEND_IDS = [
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
  "glossline-3.8b",
  "nova-reorange-2.9b",
  "anima3.8b-q35",
] as const;
