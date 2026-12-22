/**
 * 出站发送链（emit）与表情回应（react）：
 * 统一经 AdapterRegistry 路由到所属平台适配器，维护幂等记账、原话簿落盘与 ChannelSendFailure 约定。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Fish, FishOptions } from "../harness.ts";
import type { AdapterRegistry } from "../channel/registry.ts";
import { createSendFailure, isChannelSendFailure } from "../channel/types.ts";
import { DEFAULT_LIMITS, resolveOutboundTarget, validateFile } from "../egress/policy.ts";
import { outboundOriginOf, type createChatlog } from "../records/chatlog.ts";
import type { createSentStore } from "./runtime-helpers.ts";

export interface EmitDeps {
  sentStore: ReturnType<typeof createSentStore>;
  chatKeys: Map<string, string>;
  registry: AdapterRegistry;
  mediaRoot: string;
  sandboxRoot?: string;
  chatlog: ReturnType<typeof createChatlog>;
}

export function createEmit(deps: EmitDeps): FishOptions["emit"] {
  const { sentStore, chatKeys, registry, mediaRoot, sandboxRoot, chatlog } = deps;

  return async (conversationId, payload) => {
    // 幂等键去重：崩溃重放、重启确认重复入队都会撞上同一个 key，只真发一次
    if (sentStore.has(payload.key)) return;
    const chatKey = chatKeys.get(String(conversationId));
    if (!chatKey) return;
    const adapter = registry.forChatKey(chatKey);
    if (!adapter) throw createSendFailure(`会话 ${chatKey} 没有对应的平台适配器`, { notSent: true });

    const sentIds: string[] = [];
    // 出站原话簿 v2：文本消息 id 与图片 id 分开保存——sendText 返回的 textSentIds 与 payload.items 逐条对应，
    // 后面 sendImage 的 imageId 绝不混进来按索引错位读取。
    let textSentIds: readonly string[] = [];
    const bail = (error: unknown): never => {
      // 整条 payload 的成功条 = 本函数已记的 + 适配器在这次调用里报的；只记成功条
      if (sentIds.length > 0 && error instanceof Error) {
        const failure = isChannelSendFailure(error) ? error : createSendFailure(error.message);
        failure.sentIds = [...sentIds, ...(failure.sentIds ?? [])];
        if (failure.notSent === true) delete failure.notSent;
        if (failure !== error) throw failure;
      }
      throw error;
    };

    const quoteId = payload.quoteId !== undefined && String(payload.quoteId).length > 0 ? String(payload.quoteId) : undefined;
    const quote = (payload.quote || payload.quoteForce === true) ? quoteId : undefined;
    const mentions = payload.mentions && payload.mentions.length > 0 ? payload.mentions : undefined;
    const options = { ...(quote !== undefined ? { quote } : {}), ...(mentions ? { mentions } : {}) };
    // 多板块固定间隔只属于文本条（新闻播报拆成的多条）：随 sendText 透传；图片 / 语音不是多板块文本，不碰
    const textOptions = { ...options, ...(payload.itemIntervalMs !== undefined ? { itemIntervalMs: payload.itemIntervalMs } : {}) };

    if (payload.items.length > 0) {
      try {
        textSentIds = await adapter.sendText(chatKey, payload.items, textOptions);
        sentIds.push(...textSentIds);
      } catch (error) {
        bail(error);
      }
    }
    if (payload.media) {
      const target = resolveOutboundTarget({
        ...(sandboxRoot !== undefined ? { sandboxRoot } : {}),
        mediaRoot,
        chatKey,
        relPath: payload.media,
      });
      if (!target.ok) {
        bail(createSendFailure(`图片未通过出口校验：${target.reason}`, sentIds.length === 0 ? { notSent: true } : {}));
      } else {
        try {
          const imageId = await adapter.sendImage(chatKey, target.real, payload.items.length === 0 ? options : {});
          if (imageId !== undefined) sentIds.push(imageId);
        } catch (error) {
          bail(error);
        }
      }
    }
    if (payload.voice) {
      const sendVoice = adapter.sendVoice;
      if (!sendVoice || !adapter.capabilities.voice) {
        bail(createSendFailure(`${adapter.platform} 不支持发送语音`, sentIds.length === 0 ? { notSent: true } : {}));
      }
      const target = resolveOutboundTarget({
        ...(sandboxRoot !== undefined ? { sandboxRoot } : {}),
        mediaRoot,
        chatKey,
        relPath: payload.voice,
      });
      if (!target.ok) {
        bail(createSendFailure(`语音未通过出口校验：${target.reason}`, sentIds.length === 0 ? { notSent: true } : {}));
      } else {
        try {
          await sendVoice!(chatKey, new Uint8Array(readFileSync(target.real)));
        } catch (error) {
          bail(error);
        }
      }
    }
    // 文件成品（/eh 导出的 zip 等）：适配器必须声明 file 能力且实现 sendFile；越界 / 非白名单类型 / 超限一律 notSent（防御纵深，哪怕入队方已校验过）
    if (payload.file) {
      const sendFile = adapter.sendFile;
      if (!sendFile || !adapter.capabilities.file) {
        bail(createSendFailure(`${adapter.platform} 不支持发送文件`, sentIds.length === 0 ? { notSent: true } : {}));
      }
      const target = resolveOutboundTarget({
        ...(sandboxRoot !== undefined ? { sandboxRoot } : {}),
        mediaRoot,
        chatKey,
        relPath: payload.file,
      });
      if (!target.ok) {
        bail(createSendFailure(`文件未通过出口校验：${target.reason}`, sentIds.length === 0 ? { notSent: true } : {}));
      } else {
        const rejected = validateFile(payload.file, { mediaRoot: target.root, maxMediaBytes: DEFAULT_LIMITS.maxMediaBytes });
        if (rejected) {
          bail(createSendFailure(`文件未通过出口校验：${rejected.code}`, sentIds.length === 0 ? { notSent: true } : {}));
        }
        try {
          await sendFile!(chatKey, target.real, payload.fileName);
        } catch (error) {
          bail(error);
        }
      }
    }

    // 记账必须在真的发完之后，紧接着发送就记，不等下面的日志。
    // 记账落盘失败绝不能向 drain 抛出（2026-12-17 全仓审查 F-3b338c4764fb）：消息此刻已经真的发出去了，
    // 抛出去会被 drain 当成「发送状态不确定」——队首保留 sending 堵 30s 后再被当成中断丢弃，后面的消息全部延迟。
    // 记账只是幂等去重的辅助，失败最多让极端重放场景下同一个 key 多发一次，只告警。
    try {
      sentStore.mark(payload.key);
    } catch (error) {
      console.warn(
        `[鱼缸] 出站记账失败（消息已发出，不影响本次发送）key=${payload.key}:`,
        error instanceof Error ? error.message : error,
      );
    }

    // 原话簿 v2：第 i 条文本只映射 textSentIds[i]；quote 与 mentions 只挂第 0 条（QQ 协议只给首条附引用与 @）；
    // 纯图无文本（items 为空）维持现有行为，不拼伪文本行。
    for (const [index, text] of payload.items.entries()) {
      const msgId = textSentIds[index];
      chatlog.append({
        at: payload.at,
        chat: chatKey,
        from: "fish",
        text,
        kind: "out",
        origin: outboundOriginOf(payload.key),
        ...(msgId !== undefined ? { msgId } : {}),
        ...(index === 0 && quote !== undefined ? { quotedMsgId: quote } : {}),
        ...(index === 0 && mentions ? { mentions: [...mentions] } : {}),
      });
    }
    return sentIds;
  };
}

export interface ReactDeps {
  getFish: () => Pick<Fish, "prompts">;
  chatKeys: Map<string, string>;
  registry: AdapterRegistry;
}

export function createReact(deps: ReactDeps): NonNullable<FishOptions["react"]> {
  const { getFish, chatKeys, registry } = deps;

  return async (conversationId, emoji, messageId) => {
    if (messageId === undefined) {
      throw new Error(getFish().prompts.messages["react_no_target"] ?? "no target message");
    }
    const chatKey = chatKeys.get(String(conversationId));
    const adapter = chatKey === undefined ? undefined : registry.forChatKey(chatKey);
    if (!adapter?.react) throw new Error(getFish().prompts.messages["platform_unsupported_react"] ?? "platform_unsupported_react");
    await adapter.react(chatKey!, String(messageId), emoji);
  };
}
