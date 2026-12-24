/**
 * 主人管理命令（闸前机械通道，不进模型）：/查询可用人格、/切换人格、/开看图、/关看图、/压缩、/new（仅私聊）
 * 与未知 `/xxx`。回执文本 / 人设图 / 开场白以结构化结果返回给统一路由器（src/commands/index.ts），
 * 由其经 fish.enqueue 发出（回执强引用带图；开场白无图无引用、幂等键前缀 opener）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { configure, type Conversation, type ConversationId } from "@earendil-works/pi-durable";
import type { Fish } from "../harness.ts";
import { baseChatKey, isPrivateChatKey } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { ChatsDoc } from "../store.ts";
import { renderTemplate } from "../prompt/index.ts";
import type { CompactResult } from "../compact.ts";

export interface AdminCommandDeps {
  /** 懒取值：fish 要到 bootRuntime 才赋值，装配期不能解引用。 */
  getFish: () => Fish;
  ctx: Context;
  /** 人设图所在根目录（personas/<人格>.png，相对引用，无 media/ 层）。 */
  mediaRoot: string;
  setLookDisabled: (disabled: boolean) => void;
  /** 可选：开关当前会话的 10s 聊图极速模式（已归一化为 baseChatKey）。 */
  setChatDrawEnabled?: (chatKey: string, enabled: boolean) => void;
  /** 会话在途或正在换页：/压缩 以 busy_reply 拒绝，避免并发压坏活跃页。 */
  conversationBusy: (convId: ConversationId) => boolean;
  /** 强制换页当前会话（无视阈值）；换页内部已按会话串行排班。 */
  compactWithGuard: (conv: Conversation, force: boolean, chatKey: string) => Promise<CompactResult>;
  /** 可选：`/切换人格` 落盘后刷新宿主内存里的活跃人格特别关注名单。 */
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

/**
 * 好友白名单私聊允许的自控命令子集：仅 `/new`、`/查询可用人格`、`/切换人格 <名>` 与简写 `/人格` / `/人格 <名>`。
 * 绝不处理 `/压缩`、`/开看图`、`/关看图` 等运维命令，也不输出 `cmd_unknown`（未命中返回 null 交路由器静默）。
 */
export function isFriendPrivateSelfCommand(text: string): boolean {
  const trimmed = text.trim();
  if (/^\/new$/i.test(trimmed)) return true;
  if (trimmed === "/查询可用人格" || trimmed === "/人格") return true;
  if (/^\/(?:切换人格|人格)\s+\S+/.test(trimmed)) return true;
  return false;
}

async function runPersonaOrNewCommand(
  deps: Pick<AdminCommandDeps, "getFish" | "ctx" | "mediaRoot" | "conversationBusy" | "onPersonaSwitched" | "onConversationReset">,
  conv: Conversation,
  msg: ChannelMessage,
): Promise<AdminCommandResult | null> {
  const fish = deps.getFish();
  const list = fish.personas.join("、");
  const trimmed = msg.text.trim();

  if (trimmed === "/查询可用人格" || trimmed === "/人格") {
    return { text: renderTemplate(fish.prompts.messages["cmd_personas"] ?? "", { list }) };
  }
  if (/^\/new$/i.test(trimmed)) {
    // /new 仅允许在私聊中开启全新空白上下文（无剖面、无历史尾巴、工具面按会话口径重写）；群聊拒绝
    if (!isPrivateChatKey(msg.chatKey)) {
      return { text: fish.prompts.messages["cmd_new_private_only"] ?? "" };
    }
    if (deps.conversationBusy(conv.id)) {
      return { text: String(fish.prompts.messages["busy_reply"] ?? "[busy]") };
    }
    await conv.reset(undefined, deps.ctx);
    // 与建会话 / 启动对齐同一口径（sessionToolChangeFor）：主人私聊 13 工具 / 好友私聊 8 工具；modelTools 清空旧库残留
    await fish.harness.commit(async (tx) => {
      await configure(tx, conv.id, { tools: fish.sessionToolChangeFor(msg.chatKey), modelTools: null });
    }, deps.ctx);
    // 新会话不继承旧会话的沙盒工作区：宿主联动销毁（异常仅告警，绝不中断已落库的重置回执）
    try {
      await deps.onConversationReset?.(conv.id);
    } catch (err) {
      console.warn("[fish] onConversationReset failed", String(conv.id), err instanceof Error ? err.message : err);
    }
    return { text: fish.prompts.messages["cmd_new_ok"] ?? "" };
  }
  const target = /^\/(?:切换人格|人格)\s+(\S+)/.exec(trimmed);
  if (target) {
    const persona = target[1];
    if (fish.personas.includes(persona)) {
      // 切换只写状态：后续 conversationFor 按映射键换会话，不新建/不删除会话
      await fish.harness.commit(async (tx) => {
        const doc = await tx.doc(ChatsDoc);
        doc.personas ??= {};
        doc.personas[msg.chatKey] = persona;
      }, deps.ctx);
      // 同步刷新宿主特别关注名单（异常仅告警，绝不中断已落库的切换回执）
      try {
        await deps.onPersonaSwitched?.(msg.chatKey, persona);
      } catch (err) {
        console.warn(
          "[fish] onPersonaSwitched failed",
          msg.chatKey,
          persona,
          err instanceof Error ? err.message : err,
        );
      }
      // 人设图存在才带；默认人格不配图。开场白由路由器在回执之后补发。
      const opener = fish.openers[persona];
      return {
        text: renderTemplate(fish.prompts.messages["cmd_switched"] ?? "", { persona }),
        ...(existsSync(join(deps.mediaRoot, "personas", `${persona}.png`)) ? { media: `personas/${persona}.png` } : {}),
        ...(opener ? { opener } : {}),
      };
    }
    return { text: renderTemplate(fish.prompts.messages["cmd_bad_persona"] ?? "", { persona, list }) };
  }
  return null;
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
  if (msg.text === "/关看图") {
    deps.setLookDisabled(true);
    return { text: fish.prompts.messages["cmd_look_off"] ?? "" };
  }
  if (msg.text === "/开看图") {
    deps.setLookDisabled(false);
    return { text: fish.prompts.messages["cmd_look_on"] ?? "" };
  }
  if (msg.text === "/开聊图") {
    deps.setChatDrawEnabled?.(baseChatKey(msg.chatKey), true);
    return { text: fish.prompts.messages["cmd_chat_draw_on"] ?? "" };
  }
  if (msg.text === "/关聊图") {
    deps.setChatDrawEnabled?.(baseChatKey(msg.chatKey), false);
    return { text: fish.prompts.messages["cmd_chat_draw_off"] ?? "" };
  }
  if (msg.text === "/压缩") {
    // 强制换页当前会话（无视阈值）：混入的重内容（图块等）立即清掉。
    // 会话在途或正在换页时以 busy_reply 拒绝，避免并发压坏活跃页。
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
