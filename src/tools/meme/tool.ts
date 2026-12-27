/**
 * meme —— 从本地表情包库里挑图。
 *
 * 库是生成数据（<mediaRoot>/memes/ + index.json），由鱼用 meme_add 在对话里收录。
 * 检索底座统一委托 `src/media/meme-search.ts`（一级情绪精确/兜底 + 二级自由词 + 语义向量兜底
 * + 情绪档回退 + 近期发图降权与全量同档打散）。
 */
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { recentMemeFiles } from "../../egress/ledger.ts";
import { sanitizeExternalText } from "../../external/sanitize.ts";
import { searchMemesByMood } from "../../media/meme-search.ts";
import { renderTemplate, requireMessage } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { countMoods, loadMemeIndex } from "./shared.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应（mood 的 anyOf 两分支由 manifest 解析）。 */
interface MemeArgs {
  mood: string;
  tags?: string[];
}

const USED = new Map<string, unknown>();

/** 库内文本（caption / tags 由当年的模型或导入轮按图写入）回显前过基础清洗：剔 bidi / 零宽 / 控制字符，不改可读内容。 */
const cleanEcho = (text: string): string => sanitizeExternalText(text);

export function createMemeTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<MemeArgs>(manifest),
    execute: async (args, api, context) => {
      const entries = loadMemeIndex(deps.mediaRoot);
      if (entries.length === 0) {
        throw new Error(requireMessage(deps.prompts.messages, "meme_empty"));
      }

      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];
      const markUsed = () => {
        if (round !== undefined) USED.set(api.conversationId, round);
      };

      const mood = String(args.mood ?? "").trim();
      const rawTags = (args.tags ?? []).map((t) => t.trim()).filter(Boolean);
      const byTag = mood === "按标签";
      if (byTag && rawTags.length === 0) {
        throw new Error(requireMessage(deps.prompts.messages, "meme_tag_required"));
      }

      // 前置 USED 校验：避免同一轮重复调用时白耗远端 embedding
      if (round !== undefined && USED.get(api.conversationId) === round) {
        throw new Error(requireMessage(deps.prompts.messages, "meme_used"));
      }

      const signal = (context as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
      const result = await searchMemesByMood({
        mediaRoot: deps.mediaRoot,
        mood,
        tags: rawTags,
        limit: 3,
        embedder: deps.memeEmbedder,
        recentFiles: recentMemeFiles(String(api.conversationId)),
        ...(signal ? { signal } : {}),
      });

      if (result.entries.length === 0) {
        const inventory = countMoods(entries, deps.prompts.memeTags)
          .filter((x) => x.count > 0)
          .map((x) => `${x.mood}(${x.count})`)
          .join("、");
        const text = byTag
          ? renderTemplate(requireMessage(deps.prompts.messages, "meme_no_tag"), {
              tags: rawTags.join("、"),
              inventory,
            })
          : renderTemplate(requireMessage(deps.prompts.messages, "meme_no_mood"), {
              mood,
              inventory,
            });
        return { output: [{ type: "text", text }] };
      }

      markUsed();
      const list = result.entries
        .map((e) => `memes/${e.file} — ${cleanEcho(e.caption)}（${e.tags.map(cleanEcho).join(" ")}）`)
        .join("\n");
      const text =
        result.mode === "mood_fallback"
          ? renderTemplate(requireMessage(deps.prompts.messages, "meme_mood_fallback"), {
              mood,
              tags: rawTags.join("、"),
              list,
            })
          : renderTemplate(requireMessage(deps.prompts.messages, "meme_pick"), { list });
      return { output: [{ type: "text", text }] };
    },
  });
}
