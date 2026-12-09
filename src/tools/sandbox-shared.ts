/**
 * sandbox_* 工具组共享辅助：会话匿名哈希派生、轮内同步原子占位与客户端解析。
 */
import { createHash } from "node:crypto";
import { LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { createSandboxClient, type SandboxClient } from "../sandbox/client.ts";
import type { ToolPackageDeps } from "./types.ts";

/** 每会话每轮允许成功调用 sandbox_exec 的最大次数。 */
export const SANDBOX_EXEC_MAX_PER_ROUND = 5;

/** 每会话每轮允许成功调用 sandbox_read/write/edit/grep 合计的最大次数。 */
export const SANDBOX_FS_MAX_PER_ROUND = 20;

/**
 * 宿主侧对 sandbox_import / sandbox_export 单文件大小的安全封顶（硬上限，防宿主 OOM）。
 * 与 src/sandbox/policy.ts 的 maxWorkspaceBytes 硬上限 64 MiB 对齐：单文件上限的事实源是 sidecar 的
 * `limits.maxImportBytes`（缺省 16 MiB，可配到 64 MiB），宿主不再重复硬编码一个更小的值。
 */
export const SANDBOX_MAX_TRANSFER_BYTES = 64 * 1024 * 1024;

type RoundSlotState = { round: unknown; inFlight: number; succeeded: number };

const EXEC_SLOTS_BY_DEPS = new WeakMap<ToolPackageDeps, Map<ConversationId, RoundSlotState>>();
const FS_SLOTS_BY_DEPS = new WeakMap<ToolPackageDeps, Map<ConversationId, RoundSlotState>>();

function slotTableFor(deps: ToolPackageDeps, kind: "exec" | "fs"): Map<ConversationId, RoundSlotState> {
  const host = kind === "exec" ? EXEC_SLOTS_BY_DEPS : FS_SLOTS_BY_DEPS;
  let table = host.get(deps);
  if (!table) {
    table = new Map<ConversationId, RoundSlotState>();
    host.set(deps, table);
  }
  return table;
}

/** 由 conversationId 派生匿名 32 位小写十六进制 sessionId，不向 sidecar 暴露原始群号/QQ 号。 */
export function sandboxSessionIdOf(conversationId: ConversationId | string): string {
  return createHash("sha256").update(String(conversationId)).digest("hex").slice(0, 32);
}

/** 优先使用注入的测试桩 sandboxClient；否则按 sandboxUrl 创建 HTTP 客户端；均缺失返回 undefined。 */
export function resolveSandboxClient(deps: ToolPackageDeps): SandboxClient | undefined {
  if (deps.sandboxClient) return deps.sandboxClient;
  const url = deps.sandboxUrl?.trim();
  if (!url) return undefined;
  return createSandboxClient({ baseUrl: url });
}

export interface AcquiredRoundSlot {
  readonly settle: (ok: boolean) => void;
}

/**
 * 轮内同步原子占位：与 search 工具同源，缺轮标识 fail closed；
 * 失败/取消调用 settle(false) 释放占位不占成功额度。
 */
export async function acquireSandboxRoundSlot(
  deps: ToolPackageDeps,
  kind: "exec" | "fs",
  api: { conversationId: ConversationId; snapshot: (doc: typeof LiveDoc, id: ConversationId, ctx: unknown) => Promise<{ run?: { inputs?: unknown[] } } | undefined> },
  context: unknown,
  messages: { roundMissing: string; limitReached: string },
): Promise<AcquiredRoundSlot> {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  const round = live?.run?.inputs?.[0];
  if (round === undefined || round === null) {
    throw new Error(messages.roundMissing);
  }

  const table = slotTableFor(deps, kind);
  const limit = kind === "exec" ? SANDBOX_EXEC_MAX_PER_ROUND : SANDBOX_FS_MAX_PER_ROUND;

  // 检查与占位之间无 await，保证并发工具调用原子生效
  let state = table.get(api.conversationId);
  if (state === undefined || !Object.is(state.round, round)) {
    state = { round, inFlight: 0, succeeded: 0 };
    table.set(api.conversationId, state);
  }
  if (state.inFlight + state.succeeded >= limit) {
    throw new Error(messages.limitReached);
  }
  state.inFlight += 1;
  const entry = state;
  let settled = false;

  return {
    settle(ok: boolean) {
      if (settled) return;
      settled = true;
      if (table.get(api.conversationId) !== entry) return;
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      if (ok) {
        entry.succeeded += 1;
      } else if (entry.inFlight === 0 && entry.succeeded === 0) {
        table.delete(api.conversationId);
      }
    },
  };
}
