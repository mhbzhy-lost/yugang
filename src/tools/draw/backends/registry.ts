import { DRAW_BACKEND_IDS } from "./ids.ts";
import type { DrawBackend } from "./types.ts";
import { anima38bBackend } from "./anima3.8b/index.ts";
import { anima29bBackend } from "./anima2.9b/index.ts";
import { miaomiao29bBackend } from "./miaomiao-2.9b/index.ts";
import { nova29bBackend } from "./nova-2.9b/index.ts";
import { hooch29bBackend } from "./hooch-2.9b/index.ts";
import { anima2bBackend } from "./anima2b/index.ts";
import { anima2bV30Backend } from "./anima2b-v30/index.ts";
import { anima38bV30e25Backend } from "./anima3.8b-v30e25/index.ts";
import { anima2bV30e25Backend } from "./anima2b-v30e25/index.ts";
import { krea2Backend } from "./krea2/index.ts";
import { glossline38bBackend } from "./glossline-3.8b/index.ts";
import { novaReorange29bBackend } from "./nova-reorange-2.9b/index.ts";
import { anima38bQ35Backend } from "./anima3.8b-q35/index.ts";
import { anima38bWanBackend } from "./anima3.8b-wan/index.ts";

/** 一模型一独立管线：14 个后端各自自包含，互不 import 构图逻辑。 */
export const DRAW_BACKENDS: ReadonlyMap<string, DrawBackend> = new Map<string, DrawBackend>([
  [anima38bBackend.id, anima38bBackend],
  [anima29bBackend.id, anima29bBackend],
  [miaomiao29bBackend.id, miaomiao29bBackend],
  [nova29bBackend.id, nova29bBackend],
  [hooch29bBackend.id, hooch29bBackend],
  [anima2bBackend.id, anima2bBackend],
  [anima2bV30Backend.id, anima2bV30Backend],
  [anima38bV30e25Backend.id, anima38bV30e25Backend],
  [anima2bV30e25Backend.id, anima2bV30e25Backend],
  [krea2Backend.id, krea2Backend],
  [glossline38bBackend.id, glossline38bBackend],
  [novaReorange29bBackend.id, novaReorange29bBackend],
  [anima38bQ35Backend.id, anima38bQ35Backend],
  [anima38bWanBackend.id, anima38bWanBackend],
]);

const expectedIds = new Set<string>(DRAW_BACKEND_IDS);
const actualIds = new Set<string>(DRAW_BACKENDS.keys());
if (expectedIds.size !== actualIds.size || [...expectedIds].some((id) => !actualIds.has(id))) {
  throw new Error("DRAW_BACKENDS registry mismatch with DRAW_BACKEND_IDS");
}

export function getDrawBackend(id: string, overrides?: ReadonlyMap<string, DrawBackend>): DrawBackend | undefined {
  return (overrides ?? DRAW_BACKENDS).get(id);
}

export function validateAllDrawBackends(backends: ReadonlyMap<string, DrawBackend> = DRAW_BACKENDS): void {
  for (const backend of backends.values()) {
    backend.validateStartup();
  }
}
