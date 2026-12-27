import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { renderTemplate } from "../../prompt/index.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

export interface ReadStreamArgs {
  fromSeq?: number;
  limit?: number;
}

export function createReadStreamTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<ReadStreamArgs>(manifest),
    execute: async (args, api, context) => {
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
        | { run?: { inputs?: unknown[] } }
        | undefined;
      const firstInput = live?.run?.inputs?.[0];
      const roundId = firstInput === undefined ? undefined : String(firstInput);
      const unavailableMsg = deps.prompts.messages["read_stream_unavailable"] ?? "read_stream_unavailable";
      if (!roundId || !deps.readGroupStream) {
        return { output: [{ type: "text", text: unavailableMsg }], isError: true };
      }
      const res = deps.readGroupStream(roundId, args);
      if (!res.ok) {
        if (res.code === "out_of_range") {
          const outOfRangeMsg = renderTemplate(deps.prompts.messages["read_stream_out_of_range"] ?? "read_stream_out_of_range", { minSeq: String(res.minSeq), maxSeq: String(res.maxSeq) });
          return { output: [{ type: "text", text: outOfRangeMsg }], isError: true };
        }
        const text =
          res.code === "budget_exceeded"
            ? (deps.prompts.messages["read_stream_budget_exceeded"] ?? "read_stream_budget_exceeded")
            : unavailableMsg;
        return { output: [{ type: "text", text }], isError: true };
      }
      return { output: [{ type: "text", text: res.text }] };
    },
  });
}
