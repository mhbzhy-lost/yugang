/**
 * 同源初始会话 Prompt 观测 · 核心捕获与诊断。
 *
 * 严格复用真实 `openFish()` + `MemoryStorage` + 捕获型 `Models`，在 `streamSimple` 入口
 * 截获 `pi-durable` 传给模型的原始 `{ messages }` 后立刻返回最小空 `stop` `AssistantMessage`
 * （零网络、零落盘、不碰活鱼进程），完整走通：
 *   installToolSurface → installExtensions → installHarness → installMemorySnapshot →
 *   installGroup → conv.submit → pi-durable → @earendil-works/pi-ai/utils/transcript
 *
 * 对外导出 `inspectInitialSessionPrompt` / `buildDiagnostics`（经上级 barrel 重导）；
 * `pct` / `textFromContent` / `sha256Short` 仅供兄弟子模块复用，不经 barrel 外泄。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Message, SystemMessage, Tool } from "@earendil-works/pi-ai/types";
import {
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai/utils/transcript";
import { MemoryStorage, type Conversation } from "@earendil-works/pi-durable";
import { isPrivateChatKey } from "../../channel/address.ts";
import { withContext } from "../../channel/debounce.ts";
import { formatGroupPresenceStatus } from "../../channel/group-presence.ts";
import type { EngagementMode } from "../../fish-config.ts";
import { openFish, DEFAULT_PERSONA, type ModelRef } from "../../harness.ts";
import { privateMemoryKeyOf } from "../../memory/scope.ts";
import { PROMPT_ROOT } from "../../paths.ts";
import {
  appendConditionalRoundHints,
  appendGroupSelfGateHint,
  applyGroupInjectionGuard,
  assembleRoundContent,
  prependRoundTimeHint,
  renderBrowseOpportunity,
  renderOpenMessageList,
  renderOpenQuotedText,
  type OpenMessage,
} from "../../qq/round-input.ts";
import {
  GroupProfileDoc,
  MEMORY_SNAPSHOT_SCHEMA,
  MemoryDoc,
  MemoryPrivateDoc,
  MemorySnapshotDoc,
  WatchDoc,
} from "../../store.ts";
import { SUBAGENT_INTERNAL_TOOL_PACKAGES } from "../../tools/loader.ts";
import { GROUP_ONLY_TOOL_NAMES, PRIVATE_ONLY_TOOL_NAMES } from "../../tools/catalog.ts";
import { loadToolManifests } from "../../tools/manifest.ts";
import { makeReminderTask } from "../../tools/remind/task.ts";
import {
  DEFAULT_GROUP_CHAT_KEY,
  DEFAULT_MASTER_QQ,
  DEFAULT_PRIVATE_CHAT_KEY,
  INSPECT_CLOUD_PROVIDER,
  type CollapsedSectionInfo,
  type InspectChatKind,
  type InspectRoundKind,
  type InspectStage,
  type PromptInspectDiagnostic,
  type PromptInspectOptions,
  type PromptInspectReport,
  type RatioEntry,
  type RawMessageSummary,
} from "./types.ts";
import { defaultGroupProfileFixture, estimateApproxTokens } from "./fixtures.ts";

export function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Number(((part / total) * 100).toFixed(1));
}

export function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object" && "text" in block && typeof (block as { text?: unknown }).text === "string") {
          return (block as { text: string }).text;
        }
        return "";
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return "";
}

function previewText(text: string, max = 120): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max)}…`;
}

/**
 * 构造捕获型 Models：注册 inspect-cloud 虚拟 provider，
 * 配合 uncensoredModels 热配置走真实 isUncensoredModel() 判定标准 vs 开放 conduct。
 */
function createCapturingModels(): {
  models: Models;
  modelRef: ModelRef;
  captured: () => readonly Message[] | undefined;
} {
  const cloudFaux = fauxProvider({ provider: INSPECT_CLOUD_PROVIDER });
  cloudFaux.setResponses([fauxAssistantMessage("")]);

  const base = createModels();
  base.setProvider(cloudFaux.provider);

  let capturedMessages: readonly Message[] | undefined;

  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") {
        return (model: Parameters<Models["streamSimple"]>[0], context: Parameters<Models["streamSimple"]>[1], options?: Parameters<Models["streamSimple"]>[2]) => {
          if (capturedMessages === undefined && Array.isArray(context?.messages)) {
            capturedMessages = context.messages.slice();
          }
          return target.streamSimple(model, context, options);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    models: proxy,
    modelRef: { provider: cloudFaux.provider.id, modelId: cloudFaux.models[0]!.id },
    captured: () => capturedMessages,
  };
}

interface EntryMessageCandidate {
  kind: string;
  role: string;
  hasSections: boolean;
  content: string;
  used: boolean;
}

/**
 * 将 pi-durable 经 leadWithSystem 重排后的 rawMessages 准确关联回源 entry.kind：
 * 不能按扁平数组下标直接对应，因为 private / compacted 会话中 pi.system 会被 leadWithSystem 提到索引 0。
 */
function resolveEntryKinds(
  raw: readonly Message[],
  entries: readonly { kind?: string; model?: readonly unknown[] }[],
): (string | undefined)[] {
  const pool: EntryMessageCandidate[] = [];
  for (const entry of entries) {
    if (!entry.kind || !Array.isArray(entry.model)) continue;
    for (const m of entry.model) {
      if (!m || typeof m !== "object") continue;
      const msg = m as { role?: unknown; content?: unknown; sections?: unknown };
      pool.push({
        kind: entry.kind,
        role: typeof msg.role === "string" ? msg.role : "",
        hasSections: msg.role === "system" && msg.sections !== undefined,
        content: textFromContent(msg.content),
        used: false,
      });
    }
  }
  return raw.map((msg) => {
    const hasSections = msg.role === "system" && (msg as SystemMessage).sections !== undefined;
    const content = textFromContent((msg as { content?: unknown }).content);
    const exact = pool.find(
      (c) => !c.used && c.role === msg.role && c.hasSections === hasSections && c.content === content,
    );
    if (exact) {
      exact.used = true;
      return exact.kind;
    }
    const fallback = pool.find((c) => !c.used && c.role === msg.role && c.hasSections === hasSections);
    if (fallback) {
      fallback.used = true;
      return fallback.kind;
    }
    return undefined;
  });
}

export function buildDiagnostics(params: {
  kind: InspectChatKind;
  rawMessages: readonly RawMessageSummary[];
  leadingContentChars: number;
  sections: readonly CollapsedSectionInfo[];
  privateOnlyTools: readonly string[];
  /** 送模工具面里实际出现的群聊专属工具（可选，保持既有直接调用向后兼容）：私聊路由非空即 P0。 */
  groupOnlyTools?: readonly string[];
  deferredToolCount?: number;
}): PromptInspectDiagnostic[] {
  const diags: PromptInspectDiagnostic[] = [];
  const { kind, rawMessages, leadingContentChars, sections, privateOnlyTools } = params;

  const firstUserIdx = rawMessages.findIndex((m) => m.role === "user");
  const priorNonPiSystem = rawMessages.some(
    (m, idx) => (firstUserIdx < 0 || idx < firstUserIdx) && m.role === "system" && m.entryKind !== "pi.system",
  );
  const piSystemAfterUser =
    firstUserIdx >= 0 &&
    rawMessages.some((m, idx) => idx > firstUserIdx && m.role === "system" && m.entryKind === "pi.system");
  if (priorNonPiSystem && piSystemAfterUser) {
    diags.push({
      code: "baseline_displaced_by_prior_system",
      severity: "P0",
      message: "rawMessages 中在 user 之前出现非 pi.system 的 system 消息，导致 pi.system 被推迟到 user 之后。",
    });
  }

  if (leadingContentChars > 0) {
    diags.push({
      code: "system_content_precedes_sections",
      severity: "P0",
      message: `collapsed system 中存在非 section 的前导 content（${leadingContentChars} 字），排在 runtime 之前。`,
    });
  }

  const sectionKeys = sections.map((s) => s.key);
  if (kind === "group" && sectionKeys.includes("ops")) {
    diags.push({
      code: "group_chat_has_ops_section",
      severity: "P1",
      message: "群聊会话包含 ops section（运维指令仅主人私聊使用）。",
    });
  }

  // 主鱼工具面全静态 eager（Plan Task 13）：任何路由都不允许出现 deferred / tool_search / tool_catalog
  if ((params.deferredToolCount ?? 0) > 0) {
    diags.push({
      code: "deferred_tools_present",
      severity: "P0",
      message: `已启用工具里有 ${params.deferredToolCount} 个未进送模工具面（deferred 残留），主鱼工具面必须全静态 eager。`,
    });
  }
  if (sectionKeys.includes("tool_catalog")) {
    diags.push({
      code: "tool_catalog_section_present",
      severity: "P0",
      message: "system prompt 里出现 tool_catalog section（已随 deferred / tool_search 一并移除）。",
    });
  }
  // 私聊专属工具（config）由 sessionToolChangeFor 在建会话时静态剔除：群聊 / worker / root 路由一个都不能出现
  if (kind !== "private" && privateOnlyTools.length > 0) {
    diags.push({
      code: "group_chat_exposes_private_tools",
      severity: "P0",
      message: `${kind === "group" ? "群聊" : kind}会话工具面暴露私聊专属工具（${privateOnlyTools.length} 个：${privateOnlyTools.join(", ")}）。`,
    });
  }
  // 群聊专属工具（remind / dispatch_research / screenshot_messages）同样由 sessionToolChangeFor
  // 在私聊建会话时静态剔除（2026-12-16 工具面瘦身 §2.5）：私聊路由一个都不能出现，与上一条对称
  const groupOnlyTools = params.groupOnlyTools ?? [];
  if (kind === "private" && groupOnlyTools.length > 0) {
    diags.push({
      code: "private_chat_exposes_group_tools",
      severity: "P0",
      message: `私聊会话工具面暴露群聊专属工具（${groupOnlyTools.length} 个：${groupOnlyTools.join(", ")}）。`,
    });
  }

  const watchedIdx = sectionKeys.indexOf("watched");
  const memoryIdx = sectionKeys.indexOf("memory");
  if (watchedIdx >= 0 && memoryIdx >= 0 && watchedIdx < memoryIdx) {
    diags.push({
      code: "dynamic_section_before_frozen_memory",
      severity: "P1",
      message: "动态 section（watched）排在整页冻结的 memory section 之前，变更关注名单会打穿后续前缀缓存。",
    });
  }

  if (kind === "private" && sectionKeys.includes("memory")) {
    diags.push({
      code: "private_chat_has_memory_section",
      severity: "P0",
      message: "私聊会话意外出现 memory section（违反私聊不参与长期记忆红线）。",
    });
  }

  return diags;
}

/**
 * 核心同源观测函数：直接走真实 openFish() + MemoryStorage + 捕获型 Models。
 */
export async function inspectInitialSessionPrompt(
  options: PromptInspectOptions = {},
): Promise<PromptInspectReport> {
  const kind: InspectChatKind =
    options.kind ??
    (options.chatKey ? (isPrivateChatKey(options.chatKey) ? "private" : "group") : "group");
  const chatKey: string | null =
    kind === "root"
      ? null
      : (options.chatKey ?? (kind === "private" ? DEFAULT_PRIVATE_CHAT_KEY : DEFAULT_GROUP_CHAT_KEY));
  const persona = options.persona ?? DEFAULT_PERSONA;
  const engageMode: EngagementMode = options.engageMode ?? (kind === "group" ? "free" : "legacy");
  const uncensored = options.uncensored ?? false;
  const stage: InspectStage = options.stage ?? "fresh";
  const round: InspectRoundKind = options.round ?? (kind === "private" ? "private" : "burst");
  const master = options.master === undefined ? DEFAULT_MASTER_QQ : options.master;
  const includeRemind = options.includeRemind ?? true;
  const promptRoot = options.promptRoot ?? PROMPT_ROOT;
  const nowTs = options.now ?? 1_700_000_000_000;

  const { models, modelRef, captured } = createCapturingModels();
  const modelKey = `${modelRef.provider}/${modelRef.modelId}`;

  const tempRoot = mkdtempSync(join(tmpdir(), "yg-prompt-inspect-"));
  const mediaRoot = join(tempRoot, "media");
  const workspaceRoot = join(tempRoot, "ws");

  const ctx = BACKGROUND_CONTEXT;
  let fishRef: Awaited<ReturnType<typeof openFish>> | undefined;

  try {
    const fish = await openFish({
      storage: new MemoryStorage(),
      models,
      model: modelRef,
      modelForChat: () => ({ model: modelRef }),
      promptRoot,
      mediaRoot,
      workspaceRoot,
      ...(master ? { master } : {}),
      engagementOf: () => engageMode,
      uncensoredModels: () => (uncensored ? [modelKey] : []),
      ...(includeRemind
        ? {
            reminderTask: makeReminderTask({
              messages: () => fishRef?.prompts.messages ?? {},
              drain: async () => {},
              log: () => {},
            }),
          }
        : {}),
      emit: () => {},
      react: () => {},
      // 异步任务面（生产由 src/app/runtime.ts 恒注入协调器）：job_control 与 4 个 dispatch_* 派单入口都是 eager，
      // 审查视图必须与真实工具面一致；这里只验注册不派单，给拖底抛错的桩即可
      asyncJobs: { listForChat: () => [], cancel: () => false },
      asyncJobCoordinator: { enqueue: () => {
        throw new Error("prompt 审查不派单");
      } },
      now: () => nowTs,
    });
    fishRef = fish;

    const effectivePersona =
      persona !== DEFAULT_PERSONA && fish.personas.includes(persona) ? persona : DEFAULT_PERSONA;

    // 若提供了公共/私有记忆，在 fish.group() 前写入真实 MemoryDoc / MemoryPrivateDoc，
    // 让 installGroup 走真实 refreshMemorySnapshot 渲染 MemorySnapshotDoc
    if (chatKey && (options.memoryPublic || options.memoryPrivate)) {
      await fish.harness.commit(async (tx) => {
        if (options.memoryPublic) {
          const doc = await tx.doc(MemoryDoc, effectivePersona, effectivePersona);
          doc.people = structuredClone(options.memoryPublic.people);
          doc.lore = structuredClone(options.memoryPublic.lore);
          doc.cards = structuredClone(options.memoryPublic.cards);
          if (options.memoryPublic.updatedAt !== undefined) {
            doc.updatedAt = options.memoryPublic.updatedAt;
          }
        }
        if (options.memoryPrivate) {
          const privKey = privateMemoryKeyOf(effectivePersona, chatKey);
          const doc = await tx.doc(MemoryPrivateDoc, privKey, privKey);
          doc.people = structuredClone(options.memoryPrivate.people);
          doc.lore = structuredClone(options.memoryPrivate.lore);
          doc.cards = structuredClone(options.memoryPrivate.cards);
          if (options.memoryPrivate.updatedAt !== undefined) {
            doc.updatedAt = options.memoryPrivate.updatedAt;
          }
        }
      }, ctx);
    }

    let conv: Conversation;
    if (kind === "root" || chatKey === null) {
      // root 路由（chatKey 未知）与建会话 / 启动对齐同一口径：fail-closed 剔除私聊专属 config，审查视图才与真实工具面一致
      conv = await fish.harness.root(ctx, { agent: { model: modelRef, tools: fish.sessionToolChangeFor(undefined) } });
    } else {
      const profile =
        options.groupProfileText !== undefined
          ? undefined
          : kind === "group" && options.groupProfile !== null
            ? (options.groupProfile ?? defaultGroupProfileFixture(chatKey, master ?? DEFAULT_MASTER_QQ))
            : undefined;
      conv = await fish.group(chatKey, profile, effectivePersona);
    }

    if (options.groupProfileText !== undefined) {
      await fish.harness.commit(async (tx) => {
        const doc = await tx.doc(GroupProfileDoc, conv.id);
        doc.text = options.groupProfileText ?? "";
      }, ctx);
    }

    if (options.watched && options.watched.length > 0) {
      await fish.harness.commit(async (tx) => {
        const doc = await tx.doc(WatchDoc, conv.id);
        doc.people = [...options.watched!];
      }, ctx);
    }

    if (stage === "compacted") {
      const handoff =
        options.handoffText ??
        "【交接摘要】上一页群里聊了周末聚餐和最近的新番，大家情绪轻松，无未决事项。";
      await conv.reset(handoff, ctx);
    }

    if (options.memorySnapshot !== undefined) {
      await fish.harness.commit(async (tx) => {
        const doc = await tx.doc(MemorySnapshotDoc, conv.id);
        if (options.memorySnapshot === null) {
          doc.text = "";
          doc.refreshedAt = Math.max(1, nowTs);
          doc.schema = MEMORY_SNAPSHOT_SCHEMA;
        } else {
          doc.schema = options.memorySnapshot.schema;
          doc.text = options.memorySnapshot.text;
          doc.refreshedAt = Math.max(1, nowTs);
        }
      }, ctx);
    }

    // 构造首轮 User Payload（严格复用真实 withContext / round-input 函数）
    const messages = fish.prompts.messages;
    const masterId = master ?? DEFAULT_MASTER_QQ;
    const watchedIds = new Set((options.watched ?? []).map((w) => w.userId));
    const masterOf = (uid: string | number) => master !== null && String(uid) === String(master);
    const watchedOf = (uid: string | number) => !masterOf(uid) && watchedIds.has(String(uid));

    let baseUserText: string;
    const effectiveChatKey = chatKey ?? DEFAULT_GROUP_CHAT_KEY;

    if (round === "custom") {
      baseUserText = options.customUserText ?? "你好";
    } else if (round === "private") {
      const anchor = {
        chatKey: effectiveChatKey,
        messageId: "9001",
        userId: masterId,
        nickname: "主人",
        text: "在吗，帮我看下今天有什么安排？",
        mentionsBot: true,
      };
      baseUserText = withContext(anchor, [], [], {
        messages,
        master: master ?? undefined,
      }).content;
    } else if (round === "shard") {
      const items: OpenMessage[] = [
        {
          messageId: "8001",
          userId: "100001",
          nickname: "张三",
          text: "周五晚上有人一起看新番吗？",
        },
        {
          messageId: "8002",
          userId: "100002",
          nickname: "李四",
          text: "可以啊，几点开始？",
          replyIds: ["8001"],
          quoted: {
            id: "8001",
            nickname: "张三",
            userId: "100001",
            text: "周五晚上有人一起看新番吗？",
            images: [],
          },
        },
      ];
      const listText = renderOpenMessageList(items, messages, masterOf, watchedOf, {
        referenceNow: nowTs,
        groupWindow: {
          persona: effectivePersona,
          status: formatGroupPresenceStatus({ skippedBeats: 0, consecutiveSpeaks: 0 }),
        },
      });
      const quotedText = renderOpenQuotedText(items, messages);
      baseUserText = [listText, quotedText].filter((s) => s.length > 0).join("\n\n");
    } else if (round === "browse") {
      baseUserText = renderBrowseOpportunity(messages);
    } else {
      // burst（默认群聊 @ 轮：含两条无关话题，便于直观观测多话题窗口格式）
      const anchor = {
        chatKey: effectiveChatKey,
        messageId: "7002",
        userId: "100001",
        nickname: "张三",
        text: "今天晚上吃什么好？",
        mentionsBot: true,
        replyIds: [] as string[],
        at: nowTs,
      };
      const burstMessages = [
        {
          messageId: "7001",
          userId: "100002",
          nickname: "李四",
          text: "刚通关黑神话，杨戬太帅了",
          mentionsBot: false,
          replyIds: [] as string[],
          at: nowTs - 3_000,
        },
        anchor,
      ];
      baseUserText = withContext(anchor, [], burstMessages, {
        messages,
        master: master ?? undefined,
        watched: watchedOf,
        now: nowTs,
        groupWindow: {
          persona: effectivePersona,
          status: formatGroupPresenceStatus({ skippedBeats: 0, consecutiveSpeaks: 0 }, { mentionsBot: true }),
        },
      }).content;
    }

    let memoryHint: string | undefined;
    if (options.withMemoryRecall) {
      memoryHint = await fish.recallMemoryHint(
        conv.id,
        {
          speakers: [
            { subject: "100001", name: "张三" },
            { subject: "100002", name: "李四" },
          ],
          text: baseUserText,
        },
        { bypassCooldown: true },
      );
    }

    let personaLoreHint: string | undefined;
    if (options.withPersonaLore) {
      let loreProbeTexts: string[] = [baseUserText];
      if (!options.customUserText) {
        const entries = effectivePersona === DEFAULT_PERSONA
          ? fish.prompts.personaLore
          : fish.prompts.personas[effectivePersona]?.lore;
        const firstKey = entries?.[0]?.keys[0];
        if (firstKey) loreProbeTexts = [firstKey.replaceAll("+", " ")];
      }
      personaLoreHint = await fish.recallPersonaLoreHint(conv.id, loreProbeTexts);
    }

    const timedUserText = prependRoundTimeHint(
      assembleRoundContent(baseUserText, { memoryHint, personaLoreHint }, messages),
      messages,
      nowTs,
    );
    const hintedUserText = appendConditionalRoundHints(timedUserText, { messages });
    const selfGatedUserText = kind === "group" && round === "shard"
      ? appendGroupSelfGateHint(hintedUserText, messages)
      : hintedUserText;
    const userText = kind === "group"
      ? applyGroupInjectionGuard(selfGatedUserText, {
          messages,
          persona: effectivePersona,
          nonce: "insp",
        })
      : selfGatedUserText;

    const submission = await conv.submit({ type: "input", content: userText }, ctx);
    await submission.wait(ctx);

    const raw = captured();
    if (!raw) {
      throw new Error("prompt-inspect 未捕获到任何 streamSimple 调用");
    }

    const convContext = await conv.context(ctx);
    const entryKinds = resolveEntryKinds(
      raw,
      (convContext?.entries ?? []) as readonly { kind?: string; model?: readonly unknown[] }[],
    );

    const rawMessages: RawMessageSummary[] = raw.map((msg, index) => {
      const contentStr = textFromContent((msg as { content?: unknown }).content);
      const sys = msg.role === "system" ? (msg as SystemMessage) : undefined;
      const sectionKeys = sys?.sections ? Object.keys(sys.sections) : [];
      const toolsAddedNames = sys?.toolsAdded ? sys.toolsAdded.map((t) => t.name) : [];
      const entryKind = entryKinds[index];
      return {
        index,
        role: msg.role,
        ...(entryKind ? { entryKind } : {}),
        contentChars: contentStr.length,
        sectionKeys,
        toolsAddedNames,
        preview: previewText(contentStr || sectionKeys.join(",")),
      };
    });

    const systemPrompt = getCurrentSystemPrompt(raw);
    const currentSys = getCurrentSystemMessage(raw);
    const totalChars = systemPrompt.length;
    const approxTokens = estimateApproxTokens(systemPrompt);

    const leadingText = currentSys ? textFromContent(currentSys.content) : "";
    const leadingChars = leadingText.length;

    const sections: CollapsedSectionInfo[] = [];
    if (currentSys?.sections) {
      for (const [key, val] of Object.entries(currentSys.sections)) {
        if (typeof val !== "string") continue;
        const tagged = systemPrompt.includes(`<${key}>`) && systemPrompt.includes(`</${key}>`);
        sections.push({
          key,
          chars: val.length,
          sharePct: pct(val.length, totalChars),
          tagged,
          text: val,
        });
      }
    }

    const sectionChars = (key: string): number => sections.find((s) => s.key === key)?.chars ?? 0;
    const ratioOf = (chars: number): RatioEntry => ({ chars, sharePct: pct(chars, totalChars) });

    const eagerToolsRaw: Tool[] = getCurrentTools(raw);
    const eager = eagerToolsRaw.map((tool) => {
      const descriptionChars = (tool.description ?? "").length;
      const schemaChars = JSON.stringify(tool.parameters ?? {}).length;
      return {
        name: tool.name,
        descriptionChars,
        schemaChars,
        totalChars: tool.name.length + descriptionChars + schemaChars,
      };
    });
    const eagerSet = new Set(eager.map((t) => t.name));
    const eagerTotalChars = eager.reduce((sum, t) => sum + t.totalChars, 0);

    const toolsRoot = fileURLToPath(new URL("../../tools/", import.meta.url));
    const manifestByName = loadToolManifests(toolsRoot, { memeTags: fish.prompts.memeTags });

    // 已启用但没进送模工具面、也不是本路由预期静态剔除集（私聊剔群聊专属、其余剔 config）的工具 = deferred 残留：全静态 eager 下必须为空
    const staticallyRemoved = kind === "private" ? GROUP_ONLY_TOOL_NAMES : PRIVATE_ONLY_TOOL_NAMES;
    const deferred = fish.toolNames
      .filter((name) => !eagerSet.has(name) && !staticallyRemoved.has(name))
      .map((name) => {
        const m = manifestByName.get(name);
        return {
          name,
          descriptionChars: m ? m.description.length : 0,
          isPrivateOnly: PRIVATE_ONLY_TOOL_NAMES.has(name),
        };
      });

    // 送模工具面里实际出现的私聊专属工具：群聊 / worker / root 必须为空，私聊允许；群聊专属工具则私聊必须为空
    const eagerNames = eagerToolsRaw.map((tool) => tool.name);
    const privateOnlyTools = eagerNames.filter((name) => PRIVATE_ONLY_TOOL_NAMES.has(name));
    const groupOnlyTools = eagerNames.filter((name) => GROUP_ONLY_TOOL_NAMES.has(name));

    const diagnostics = buildDiagnostics({
      kind,
      rawMessages,
      leadingContentChars: leadingChars,
      sections,
      privateOnlyTools,
      groupOnlyTools,
      deferredToolCount: deferred.length,
    });

    return {
      route: {
        chatKey,
        kind,
        persona,
        effectivePersona,
        engageMode,
        uncensored,
        stage,
        round,
        hasMaster: master !== null,
        modelRef,
      },
      rawMessages,
      collapsed: {
        systemPrompt,
        totalChars,
        approxTokens,
        leadingContent: {
          text: leadingText,
          chars: leadingChars,
          sharePct: pct(leadingChars, totalChars),
        },
        sections,
        ratios: {
          groupProfile: ratioOf(leadingChars + sectionChars("group_profile")),
          runtime: ratioOf(sectionChars("runtime")),
          persona: ratioOf(sectionChars("persona")),
          scene: ratioOf(sectionChars("scene")),
          conduct: ratioOf(sectionChars("conduct")),
          ops: ratioOf(sectionChars("ops")),
          people: ratioOf(sectionChars("people")),
          watched: ratioOf(sectionChars("watched")),
          memory: ratioOf(sectionChars("memory")),
        },
      },
      tools: {
        eager,
        deferred,
        eagerTotalChars,
        privateOnlyTools,
        groupOnlyTools,
        subagentInternalPackages: [...SUBAGENT_INTERNAL_TOOL_PACKAGES].sort(),
      },
      userMessage: {
        text: userText,
        chars: userText.length,
        round,
      },
      diagnostics,
    };
  } finally {
    if (fishRef) {
      await fishRef.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}
