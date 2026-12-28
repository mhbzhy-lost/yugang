import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { requireMessage } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export interface GrepStreamArgs {
  query: string;
  limit?: number;
}

/** 仅作 Worker 工具包清单占位；真实无状态实现见 src/worker/stream-video-tools.ts。 */
export function createGrepStreamTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<GrepStreamArgs>(manifest),
    execute: async () => ({ output: [{ type: "text", text: requireMessage(deps.prompts.messages, "grep_stream_worker_only") }], isError: true }),
  });
}
