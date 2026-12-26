/**
 * 统一按需指南读取工具 read_guide：
 * - 3 份跨工具领域 SOP 直接复用 agents/{meme-ingest,eh,download}/system.md（meme 附带 prompt/meme-tags.md）；
 * - 其余 topic 直接读取已授权工具包的 TOOL.md guide 正文；
 * - 未授权 topic 严格 fail-closed 返回 { isError: true, text: "guide_not_allowed" }。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT } from "../paths.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import type { ToolManifest } from "../tools/types.ts";
import type { WorkerCapabilityPolicy } from "./types.ts";

export interface ReadGuideToolOptions {
  readonly policy: WorkerCapabilityPolicy;
  readonly agentsRoot?: string;
  readonly promptRoot?: string;
  readonly manifests?: readonly ToolManifest[];
  readonly loadedGuides?: Set<string>;
}

const SANDBOX_TOOL_NAMES = new Set(["read", "write", "edit", "grep", "bash"]);

function isDomainSopAllowed(topic: string, policy: WorkerCapabilityPolicy): boolean {
  if (topic === "meme") return policy.memeRead || policy.memeAdd || policy.memeMasterManage;
  if (topic === "eh") return policy.eh;
  if (topic === "download") return policy.download;
  return false;
}

function isToolGuideAllowed(topic: string, policy: WorkerCapabilityPolicy): boolean {
  if (topic === "remind") return policy.remind;
  if (topic === "screenshot_messages") return policy.screenshot;
  if (topic === "recall_messages") return policy.recall;
  if (SANDBOX_TOOL_NAMES.has(topic)) return policy.sandbox;
  if (topic === "draw" || topic === "draw_remote" || topic === "generate_image") return policy.draw;
  if (topic === "look") return true;
  return false;
}

function loadMemeTagsText(promptRoot: string): string {
  const path = join(promptRoot, "meme-tags.md");
  if (!existsSync(path)) return "";
  const lines = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0) return "";
  return `\n\n## 一级情绪词表（prompt/meme-tags.md）\n${lines.join("、")}`;
}

export function createReadGuideTool(opts: ReadGuideToolOptions): SubagentTool {
  const agentsRoot = opts.agentsRoot ?? AGENTS_ROOT;
  const promptRoot = opts.promptRoot ?? PROMPT_ROOT;
  const manifestByName = new Map<string, ToolManifest>(
    (opts.manifests ?? []).map((m) => [m.name, m]),
  );

  return {
    name: "read_guide",
    description:
      "按需读取领域 SOP（meme / eh / download）或指定已授权工具的完整使用指南（TOOL.md 正文）。调用领域工具前先读取对应指南。",
    parameters: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          description: "指南主题：领域 SOP（meme / eh / download）或已授权工具名（如 remind / screenshot_messages / recall_messages / bash）",
        },
      },
      required: ["topic"],
      additionalProperties: false,
    },
    execute(args): SubagentToolResult {
      const rawTopic = typeof args.topic === "string" ? args.topic.trim() : "";
      if (!rawTopic) {
        return { isError: true, text: "guide_not_allowed" };
      }

      if (rawTopic === "meme" || rawTopic === "eh" || rawTopic === "download") {
        if (!isDomainSopAllowed(rawTopic, opts.policy)) {
          return { isError: true, text: "guide_not_allowed" };
        }
        const rel =
          rawTopic === "meme"
            ? "meme-ingest/system.md"
            : rawTopic === "eh"
              ? "eh/system.md"
              : "download/system.md";
        const filePath = join(agentsRoot, rel);
        if (!existsSync(filePath)) {
          return { isError: true, text: `guide_missing:${rawTopic}` };
        }
        let text = readFileSync(filePath, "utf8").trim();
        if (rawTopic === "meme") {
          text += loadMemeTagsText(promptRoot);
        }
        opts.loadedGuides?.add(rawTopic);
        return { text };
      }

      const manifest = manifestByName.get(rawTopic);
      if (!manifest || !isToolGuideAllowed(rawTopic, opts.policy)) {
        return { isError: true, text: "guide_not_allowed" };
      }
      opts.loadedGuides?.add(rawTopic);
      return { text: manifest.guide };
    },
  };
}
