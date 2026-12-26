/**
 * 主人管理命令（闸前机械通道，不进模型）：/人格（支持序号/无空格/模糊切换）、/压缩、/new（仅私聊）
 * 与未知 `/xxx`。回执文本 / 人设图 / 开场白以结构化结果返回给统一路由器（src/commands/index.ts），
 * 由其经 fish.enqueue 发出（回执强引用带图；开场白无图无引用、幂等键前缀 opener）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { configure, type Conversation, type ConversationId } from "@earendil-works/pi-durable";
import type { Fish } from "../harness.ts";
import { isPrivateChatKey } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { ChatsDoc } from "../store.ts";
import { renderTemplate, type PromptSet } from "../prompt/index.ts";
import type { CompactResult } from "../compact.ts";
import { formatNumberedPersonaList, resolvePersonaQuery } from "./persona-match.ts";

export interface AdminCommandDeps {
  /** 懒取值：fish 要到 bootRuntime 才赋值，装配期不能解引用。 */
  getFish: () => Fish;
  ctx: Context;
  /** 人设图所在根目录（personas/<人格>.png，相对引用，无 media/ 层）。 */
  mediaRoot: string;
  /** 保留可选桩位兼容旧装配调用，/开看图 与 /关看图 已移除。 */
  setLookDisabled?: (disabled: boolean) => void;
  /** 可选：切换当前会话的 10s 聊图极速模式（已归一化为 baseChatKey），返回切换后的状态。 */
  toggleChatDraw?: (chatKey: string) => boolean;
  /** 会话在途或正在换页：/压缩 以 busy_reply 拒绝，避免并发压坏活跃页。 */
  conversationBusy: (convId: ConversationId) => boolean;
  /** 强制换页当前会话（无视阈值）；换页内部已按会话串行排班。 */
  compactWithGuard: (conv: Conversation, force: boolean, chatKey: string) => Promise<CompactResult>;
  /** 可选：`/人格` 落盘后刷新宿主内存里的活跃人格特别关注名单。 */
  onPersonaSwitched?: (chatKey: string, persona: string) => Promise<void>;
  /**
   * 可选：`/new` 重置会话并重写工具面之后的联动钩子——宿主借此销毁该会话绑定的工作区
   * （当前为主鱼会话沙盒 `conv:<id>`，装配见 src/app/runtime.ts）。抛错只告警，绝不影响回执。
   */
  onConversationReset?: (convId: ConversationId) => Promise<void> | void;
}

export interface AdminCommandResult {
  text: string;
  /** 切换到的人格有人设图时带上（相对 mediaRoot）。 */
  media?: string;
  /** 人格书 frontmatter 里的开场白：路由器在回执之后机械补发，不进模型。 */
  opener?: string;
}

const PERSONA_CMD_RE = /^\/(?:切换人格|人格)(?:\s*([\s\S]*))?$/;

function personaNamesOf(prompts: PromptSet): string[] {
  return ["默认", ...Object.keys(prompts.personas ?? {}).sort((a, b) => a.localeCompare(b))];
}

/**
 * 好友白名单私聊允许的自控命令子集：仅 `/new`、`/人格` 与 `/人格 <序号/关键词>`（含无空格写法）。
 * 绝不处理 `/压缩` 等运维命令，也不输出 `cmd_unknown`。
 */
export function isFriendPrivateSelfCommand(text: string): boolean {
  const trimmed = text.trim();
  if (/^\/new$/i.test(trimmed)) return true;
  if (trimmed === "/人格" || /^\/(?:切换人格|人格)(?:\s+.+|\S+)$/.test(trimmed)) return true;
  return false;
}

/** 同步纯函数版（供单测直接核验 `/人格` 解析与已移除旧命令拦截）。 */
export function handleAdminCommand(
  msg: ChannelMessage,
  deps: {
    prompts: PromptSet;
    personaOf: (chatKey: string) => string;
    setPersona: (chatKey: string, persona: string) => void;
    personasDir?: string;
  },
): AdminCommandResult | null {
  const trimmed = msg.text.trim();
  const personas = personaNamesOf(deps.prompts);
  const m = PERSONA_CMD_RE.exec(trimmed);
  if (m) {
    const query = (m[1] ?? "").trim();
    if (!query) {
      return { text: `可用人格（回复 /人格 <序号或名称> 切换）：\n${formatNumberedPersonaList(personas)}` };
    }
    const matched = resolvePersonaQuery(query, personas);
    if (matched.kind === "match") {
      deps.setPersona(msg.chatKey, matched.persona);
      const opener = deps.prompts.personas?.[matched.persona]?.opener;
      return {
        text: `已切换到人格：${matched.persona}`,
        ...(opener ? { opener } : {}),
      };
    }
    if (matched.kind === "ambiguous") {
      return { text: `匹配到多个候选：${matched.candidates.join("、")}，请给更精确的名称或序号。` };
    }
    return { text: `未找到人格「${query}」，可用：\n${formatNumberedPersonaList(personas)}` };
  }
  return { text: `未知命令：${trimmed.split(/\s+/)[0]}` };
}

export function handleFriendPrivateCommand(
  msg: ChannelMessage,
  deps: {
    prompts: PromptSet;
    personaOf: (chatKey: string) => string;
    setPersona: (chatKey: string, persona: string) => void;
    personasDir?: string;
  },
): AdminCommandResult | null {
  if (!isFriendPrivateSelfCommand(msg.text)) return null;
  return handleAdminCommand(msg, deps);
}

async function runPersonaOrNewCommand(
  deps: Pick<AdminCommandDeps, "getFish" | "ctx" | "mediaRoot" | "conversationBusy" | "onPersonaSwitched" | "onConversationReset">,
  conv: Conversation,
  msg: ChannelMessage,
): Promise<AdminCommandResult | null> {
  const fish = deps.getFish();
  const personas = fish.personas;
  const trimmed = msg.text.trim();

  if (/^\/new$/i.test(trimmed)) {
    if (!isPrivateChatKey(msg.chatKey)) {
      return { text: fish.prompts.messages["cmd_new_private_only"] ?? "" };
    }
    if (deps.conversationBusy(conv.id)) {
      return { text: String(fish.prompts.messages["busy_reply"] ?? "[busy]") };
    }
    await conv.reset(undefined, deps.ctx);
    await fish.harness.commit(async (tx) => {
      await configure(tx, conv.id, { tools: fish.sessionToolChangeFor(msg.chatKey), modelTools: null });
    }, deps.ctx);
    try {
      await deps.onConversationReset?.(conv.id);
    } catch (err) {
      console.warn("[fish] onConversationReset failed", String(conv.id), err instanceof Error ? err.message : err);
    }
    return { text: fish.prompts.messages["cmd_new_ok"] ?? "" };
  }

  const m = PERSONA_CMD_RE.exec(trimmed);
  if (!m) return null;
  const query = (m[1] ?? "").trim();
  const numbered = formatNumberedPersonaList(personas);
  if (!query) {
    return { text: `可用人格（回复 /人格 <序号或名称> 切换）：\n${numbered}` };
  }
  const matched = resolvePersonaQuery(query, personas);
  if (matched.kind === "ambiguous") {
    return { text: `匹配到多个候选：${matched.candidates.join("、")}，请给更精确的名称或序号。` };
  }
  if (matched.kind === "none") {
    return { text: renderTemplate(fish.prompts.messages["cmd_bad_persona"] ?? "未找到人格 {{persona}}：\n{{list}}", { persona: query, list: numbered }) };
  }
  const persona = matched.persona;
  await fish.harness.commit(async (tx) => {
    const doc = (await tx.doc(ChatsDoc as never)) as { personas?: Record<string, string> };
    doc.personas ??= {};
    doc.personas[msg.chatKey] = persona;
  }, deps.ctx);
  try {
    await deps.onPersonaSwitched?.(msg.chatKey, persona);
  } catch (err) {
    console.warn("[fish] onPersonaSwitched failed", msg.chatKey, persona, err instanceof Error ? err.message : err);
  }
  const opener = fish.openers[persona];
  return {
    text: renderTemplate(fish.prompts.messages["cmd_switched"] ?? "已切换到 {{persona}}", { persona }),
    ...(existsSync(join(deps.mediaRoot, "personas", `${persona}.png`)) ? { media: `personas/${persona}.png` } : {}),
    ...(opener ? { opener } : {}),
  };
}

/** 好友白名单私聊受限入口：只处理 `/new` 与人格查切，绝不触达其他管理命令。 */
export async function runFriendPrivateCommand(
  deps: Pick<AdminCommandDeps, "getFish" | "ctx" | "mediaRoot" | "conversationBusy" | "onPersonaSwitched" | "onConversationReset">,
  conv: Conversation,
  msg: ChannelMessage,
): Promise<AdminCommandResult | null> {
  if (!isPrivateChatKey(msg.chatKey) || !isFriendPrivateSelfCommand(msg.text)) return null;
  return runPersonaOrNewCommand(deps, conv, msg);
}

export async function runAdminCommand(deps: AdminCommandDeps, conv: Conversation, msg: ChannelMessage): Promise<AdminCommandResult> {
  const fish = deps.getFish();
  const selfResult = await runPersonaOrNewCommand(deps, conv, msg);
  if (selfResult !== null) return selfResult;
  if (msg.text === "/压缩") {
    if (deps.conversationBusy(conv.id)) {
      return { text: String(fish.prompts.messages["busy_reply"] ?? "[busy]") };
    }
    const result = await deps.compactWithGuard(conv, true, msg.chatKey);
    return {
      text: result.compacted
        ? renderTemplate(fish.prompts.messages["cmd_compacted"] ?? "", { entries: String(result.entries), chars: String(result.chars), tokens: String(result.tokens ?? "-") })
        : (fish.prompts.messages["cmd_compact_skip"] ?? ""),
    };
  }
  return { text: renderTemplate(fish.prompts.messages["cmd_unknown"] ?? "", { cmd: msg.text.split(/\s+/)[0] }) };
}
