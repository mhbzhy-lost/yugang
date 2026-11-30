import { createAnimaFamilyBackend } from "../anima3.8b/index.ts";

export const anima2bBackend = createAnimaFamilyBackend({
  id: "anima2b",
  defaultModelFile: "oneObsessionAnima_v40.safetensors",
  loraMode: "native",
  allowMulti: false,
});
