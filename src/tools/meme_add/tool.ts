/**
 * meme_add —— 把一张图收进表情包库，标签由鱼自己在对话里打。
 *
 * 为什么不是离线批量打标：批量导入时视觉模型只看得到图，看不到谁发的、
 * 配了什么话、群里怎么接——信息最少的时候打标，检索又是关键词字面匹配，
 * 召回自然经常不搭。鱼在对话里判断「这张图想表达什么」时信息最全，
 * 让它当场写 caption + tags，库的质量才对得上它的理解。
 *
 * 隐私：只允许**主人**触发，且只收本轮消息里出现过的图（inbound/…）。
 * 群友随手发的截图不会被自动收进库。
 *
 * 本地导入例外：ref 落在 meme-inbox/ 时，必须同时满足「主人触发」「当前轮 meme_import 清单里有这张」
 * 「这一轮模型真的见过这张」（inline 模式 = meme_import 结果里直接附过图，fallback 模式 = look 过）；
 * 动图的既有豁免只适用于 inbound/ 自动收图、且 fish.config.json 的
 * gifAutoCollect 开着（缺省 false = 动图也要主人点头），
 * 不能用来绕开本地清单，也不能把其他目录的 gif 当成群图。
 *
 * 导入轮的清单状态只有 meme_import/shared.ts 一份，这里只读「在清单里 / 看过」两个凭据。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { extname, relative, resolve, sep } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../../channel/chat-sandbox.ts";
import { addMeme, dedupeMemeTags, MEME_CAPTION_MAX } from "../../media/meme-store.ts";
import { DEFAULT_LIMITS } from "../../egress/policy.ts";
import { memeImportHas, memeImportLooked } from "../meme_import/shared.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { hasAnyMasterConfigured, isTriggeredByMaster } from "../fs-shared.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface MemeAddArgs {
  ref: string;
  caption: string;
  tags: string[];
}

/** 主人闸是硬前提：无主人配置时 factory 返回 undefined，由注册方跳过（不进工具面）。 */
export function createMemeAddTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!hasAnyMasterConfigured(deps)) return undefined;
  const root = resolve(deps.mediaRoot);
  const maxBytes = deps.limits?.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<MemeAddArgs>(manifest),
    execute: async (args, api, context) => {
      // 宿主机械提示：导入轮连打几十张也只在本轮第一次调用时说一句（working_meme_add）；
      // 收图静默轮不经 submitRound、宿主没有本轮会话映射，宿主侧自行不发
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];

      const ref = args.ref.trim().replace(/^\[|\]$/g, "");
      const full = resolve(root, ref);
      // 越界先否掉，后面的目录判断只认真实的落点
      if (full !== root && !full.startsWith(root + sep)) {
        throw new Error(renderTemplate(deps.prompts.messages["meme_add_missing"] ?? "{{ref}}", { ref }));
      }
      const localRef = relative(root, full).split(sep).join("/");
      const inInbox = localRef.startsWith("meme-inbox/");
      const inInbound = localRef.startsWith("inbound/");
      const isGif = extname(full).toLowerCase() === ".gif";

      const roundId = round === undefined ? undefined : String(round);
      const trigger = round !== undefined ? deps.triggerOf?.(round) : undefined;
      const byMaster = isTriggeredByMaster(deps, String(api.conversationId), trigger);

      // 本地导入：主人 + 本轮 meme_import 清单 + 这一轮真的看过它，三条都要；动图豁免在这里不适用
      if (inInbox) {
        if (!byMaster) throw new Error(deps.prompts.messages["meme_add_master"] ?? "meme_add_master");
        if (roundId === undefined || !memeImportHas(roundId, localRef)) {
          throw new Error(
            renderTemplate(deps.prompts.messages["meme_add_import_outside"] ?? "{{ref}}", { ref: localRef }),
          );
        }
        if (!memeImportLooked(roundId, localRef)) {
          throw new Error(renderTemplate(deps.prompts.messages["meme_add_not_looked"] ?? "{{ref}}", { ref: localRef }));
        }
      } else {
        // 收录规则：动图（.gif）在 gifAutoCollect 开着时允许鱼自己判断入库——但只限
        // 群里来的 inbound/ 图；开关关着（缺省）、其他格式、以及其他目录的动图，
        // 都必须主人点头。
        if (!byMaster && !((deps.gifAutoCollect?.() ?? false) && isGif && inInbound)) {
          throw new Error(deps.prompts.messages["meme_add_master"] ?? "meme_add_master");
        }
      }

      const caption = args.caption.trim().slice(0, MEME_CAPTION_MAX);
      if (!caption) throw new Error(deps.prompts.messages["meme_add_caption"] ?? "meme_add_caption");
      const tags = dedupeMemeTags(args.tags).slice(0, 8);
      if (tags.length === 0) throw new Error(deps.prompts.messages["meme_add_caption"] ?? "meme_add_caption");
      // 一级情绪词：必须至少有一个，否则以后检索不到（自由词随便加，不强制用）
      const moods = deps.prompts.memeTags;
      if (moods.length > 0 && !tags.some((t) => moods.some((m) => m.toLowerCase() === t.toLowerCase()))) {
        throw new Error(
          renderTemplate(deps.prompts.messages["meme_add_mood"] ?? "{{moods}}", { moods: moods.join("、") }),
        );
      }

      const convId = String(api.conversationId);
      const chatKey = deps.chatKeyOf?.(convId) ?? deps.sessionScopeOf?.(convId)?.chatKey;
      const chatRoot = chatKey ? chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), chatKey) : undefined;
      let sourceRoot = root;
      let sourcePath = full;
      if (inInbound && chatRoot) {
        const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: root, relPath: localRef });
        if (!resolved.ok) {
          throw new Error(renderTemplate(deps.prompts.messages["meme_add_missing"] ?? "{{ref}}", { ref: localRef }));
        }
        sourceRoot = resolved.root;
        sourcePath = localRef;
      }
      deps.onLongWork?.("meme_add", round);
      const result = await addMeme({ mediaRoot: root, sourceRoot, source: sourcePath, caption, tags, maxBytes });
      if (result.status === "rejected") {
        // 来源校验在库里再做了一次（lstat/realpath/大小/文件头）：拒绝理由逐个翻成文案
        const template =
          result.code === "link"
            ? deps.prompts.messages["meme_add_link"]
            : result.code === "big"
              ? deps.prompts.messages["meme_add_big"]
              : result.code === "magic"
                ? deps.prompts.messages["meme_add_magic"]
                : result.code === "type"
                  ? deps.prompts.messages["meme_add_type"]
                  : deps.prompts.messages["meme_add_missing"];
        throw new Error(renderTemplate(template ?? "{{ref}}", { ref: localRef }));
      }
      if (result.status === "duplicate") {
        return {
          output: [{ type: "text", text: renderTemplate(deps.prompts.messages["meme_add_dup"] ?? "", { file: result.entry.file }) }],
        };
      }

      console.log(`[鱼缸] meme_add ${result.entry.file} ${caption} [${result.entry.tags.join(" ")}]`);
      return {
        output: [
          {
            type: "text",
            text: renderTemplate(deps.prompts.messages["meme_add_done"] ?? "memes/{{file}}", {
              file: result.entry.file,
              count: String(result.count),
            }),
          },
        ],
      };
    },
  });
}
