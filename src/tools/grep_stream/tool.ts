import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export interface GrepStreamArgs {
  query: string;
  limit?: number;
}

export function createGrepStreamTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<GrepStreamArgs>(manifest),
    execute: async (args, api, context) => {
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
        | { run?: { inputs?: unknown[] } }
        | undefined;
      const firstInput = live?.run?.inputs?.[0];
      const roundId = firstInput === undefined ? undefined : String(firstInput);
      const unavailableMsg = deps.prompts.messages["grep_stream_unavailable"] ?? "grep_stream_unavailable";
      if (!roundId || !deps.grepGroupStream) {
        return { output: [{ type: "text", text: unavailableMsg }], isError: true };
      }
      const res = deps.grepGroupStream(roundId, args);
      if (!res.ok) {
        const text =
          res.code === "budget_exceeded"
            ? (deps.prompts.messages["grep_stream_budget_exceeded"] ?? "grep_stream_budget_exceeded")
            : unavailableMsg;
        return { output: [{ type: "text", text }], isError: true };
      }
      return { output: [{ type: "text", text: res.text }] };
    },
  });
}
