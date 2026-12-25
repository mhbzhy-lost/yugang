import * as slot01 from "./slot_01_layer_and_imports.mjs";
import * as slot02 from "./slot_02_docs_and_agents.mjs";
import * as slot03 from "./slot_03_typecheck_and_biome.mjs";
import * as slot04 from "./slot_04_vitest_and_vectors.mjs";
import * as slot05 from "./slot_05_gate_hygiene_and_deps.mjs";
import * as slot06 from "./slot_06_yugang_integrity.mjs";

export const ALL_SLOTS = [slot01, slot02, slot03, slot04, slot05, slot06];

export function loadSlots({ lane } = {}) {
  if (!lane) return [...ALL_SLOTS];
  return ALL_SLOTS.filter((slot) => slot.manifest.lane === lane);
}
