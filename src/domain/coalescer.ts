import type { NormalizedMessage } from "./message_normalize.ts";

export const COALESCE_WINDOW_MS = 15_000;

export interface CoalescePushInput {
  chatKey: string;
  senderId: string;
  sessionKey: string;
  persona: string;
  message: NormalizedMessage;
  nowMs: number;
  replyToOther?: boolean;
}

export interface CoalesceWindow {
  key: string;
  chatKey: string;
  senderId: string;
  sessionKey: string;
  persona: string;
  messages: NormalizedMessage[];
  anchorMessage: NormalizedMessage;
  anchorMessageId?: string | undefined;
  mandatory: boolean;
  shouldQuote: boolean;
  startedAtMs: number;
  lastMessageAtMs: number;
  expiresAtMs: number;
}

export interface CoalescedBatch {
  key: string;
  chatKey: string;
  senderId: string;
  sessionKey: string;
  persona: string;
  messages: readonly NormalizedMessage[];
  anchorMessage: NormalizedMessage;
  anchorMessageId?: string | undefined;
  mandatory: boolean;
  shouldQuote: boolean;
  startedAtMs: number;
  lastMessageAtMs: number;
  expiresAtMs: number;
}

export function makeCoalesceKey(chatKey: string, senderId: string): string {
  return `${chatKey}\0${senderId}`;
}

export class CoalescerState {
  private readonly windows = new Map<string, CoalesceWindow>();
  private readonly windowMs: number;

  constructor(windowMs = COALESCE_WINDOW_MS) {
    this.windowMs = windowMs;
  }

  hasActiveWindow(chatKey: string, senderId: string): boolean {
    return this.windows.has(makeCoalesceKey(chatKey, senderId));
  }

  hasAnyActiveWindow(chatKey: string): boolean {
    for (const win of this.windows.values()) {
      if (win.chatKey === chatKey) return true;
    }
    return false;
  }

  getWindow(chatKey: string, senderId: string): CoalesceWindow | null {
    return this.windows.get(makeCoalesceKey(chatKey, senderId)) ?? null;
  }

  activeCount(): number {
    return this.windows.size;
  }

  push(input: CoalescePushInput): CoalesceWindow {
    const key = makeCoalesceKey(input.chatKey, input.senderId);
    const expiresAtMs = input.nowMs + this.windowMs;
    const isReply = Boolean(input.replyToOther) || input.message.hasReply;
    const existing = this.windows.get(key);

    if (existing !== undefined) {
      existing.messages.push(input.message);
      existing.anchorMessage = input.message;
      existing.anchorMessageId = input.message.messageId;
      existing.mandatory = existing.mandatory || input.message.mentioned;
      existing.shouldQuote = existing.shouldQuote || isReply;
      existing.lastMessageAtMs = input.nowMs;
      existing.expiresAtMs = expiresAtMs;
      return existing;
    }

    const created: CoalesceWindow = {
      key,
      chatKey: input.chatKey,
      senderId: input.senderId,
      sessionKey: input.sessionKey,
      persona: input.persona,
      messages: [input.message],
      anchorMessage: input.message,
      mandatory: input.message.mentioned,
      shouldQuote: isReply,
      startedAtMs: input.nowMs,
      lastMessageAtMs: input.nowMs,
      expiresAtMs,
    };
    if (input.message.messageId !== undefined) {
      created.anchorMessageId = input.message.messageId;
    }
    this.windows.set(key, created);
    return created;
  }

  collectReady(nowMs: number): CoalescedBatch[] {
    const readyKeys: string[] = [];
    for (const [key, win] of this.windows.entries()) {
      if (win.expiresAtMs <= nowMs) {
        readyKeys.push(key);
      }
    }
    if (readyKeys.length === 0) return [];

    const batches: CoalescedBatch[] = [];
    for (const key of readyKeys) {
      const win = this.windows.get(key);
      if (win === undefined) continue;
      this.windows.delete(key);
      const batch: CoalescedBatch = {
        key: win.key,
        chatKey: win.chatKey,
        senderId: win.senderId,
        sessionKey: win.sessionKey,
        persona: win.persona,
        messages: [...win.messages],
        anchorMessage: win.anchorMessage,
        mandatory: win.mandatory,
        shouldQuote: win.shouldQuote,
        startedAtMs: win.startedAtMs,
        lastMessageAtMs: win.lastMessageAtMs,
        expiresAtMs: win.expiresAtMs,
      };
      if (win.anchorMessageId !== undefined) {
        batch.anchorMessageId = win.anchorMessageId;
      }
      batches.push(batch);
    }

    batches.sort((a, b) => a.expiresAtMs - b.expiresAtMs);
    return batches;
  }

  nextDeadlineMs(): number | null {
    let min: number | null = null;
    for (const win of this.windows.values()) {
      if (min === null || win.expiresAtMs < min) {
        min = win.expiresAtMs;
      }
    }
    return min;
  }

  clearChat(chatKey: string): void {
    for (const [key, win] of this.windows.entries()) {
      if (win.chatKey === chatKey) {
        this.windows.delete(key);
      }
    }
  }
}
