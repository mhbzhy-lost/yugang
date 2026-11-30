import { createAnimaFamilyBackend } from "../anima3.8b/index.ts";

export const anima29bBackend = createAnimaFamilyBackend({
  id: "anima2.9b",
  defaultModelFile: "2.9V8.safetensors",
  loraMode: "remap",
  allowMulti: true,
});
