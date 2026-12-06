export const DEFAULT_DRAW_BACKEND = "anima3.8b";

export const DRAW_BACKEND_IDS = ["anima3.8b", "anima3.8b-v9", "anima2.9b", "anima2b", "krea2"] as const;

export type DrawBackendId = (typeof DRAW_BACKEND_IDS)[number];
