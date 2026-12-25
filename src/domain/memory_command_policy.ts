import type { MemoryDocKind, MemoryLayer } from "./ports_ext.ts";

export type MemoryCommand =
  | { kind: "list" }
  | { kind: "view"; parentId: string }
  | { kind: "approve"; id: string; track: MemoryLayer }
  | { kind: "reject"; target: string }
  | { kind: "delete"; id: string }
  | { kind: "usage" };

export type MemoryCommandGateResult =
  | { handled: false }
  | { handled: true; action: "silent" }
  | { handled: true; action: "reply"; text: string }
  | { handled: true; action: "execute"; command: MemoryCommand };

export const MEMORY_RECEIPTS = {
  groupRedirect: "记忆审批在私聊里做，单独发我 /记忆 就行",
  noPending: () => "现在没有待审的记忆",
  approved: (id: string, track: MemoryLayer, digest: string, remaining: number) =>
    `已批准 ${id} 并入${track === "public" ? "公共" : "私有"}记忆：${digest}；剩余 ${remaining} 项（0 即本批已审完）`,
  publicizeFailed: (id: string) =>
    `这条公共记忆的 AI 脱敏没有通过，没有入库：可以重发一次 /记忆 同意 ${id} 公共，或改批私有`,
  fingerprintChanged: (id: string) =>
    `这批待审在脱敏期间发生了变化，没有做任何改动：${id}；请重新查看后再批准`,
  rejectedOne: (id: string) => `已拒绝：${id}`,
  rejectedAll: (count: number) => `已拒绝全部 ${count} 条待审`,
  deleted: (id: string, doc: MemoryDocKind | string) => `已删除记忆 ${id}（${doc}）`,
  deleteMissing: (id: string) => `没有这条记忆：${id}`,
  usage: () =>
    "用法：/记忆 看待审；/记忆 查看 <父id>；/记忆 同意 <父id|子项id> [公共|私有]；/记忆 拒绝 <父id|全部>；/记忆 删除 <id>",
} as const;

export function parseMemoryCommand(input: string): MemoryCommand | null {
  const trimmed = input.trim();
  if (!/^\/记忆(?:\s+|$)/.test(trimmed)) {
    return null;
  }
  const rest = trimmed.slice("/记忆".length).trim();
  if (!rest) {
    return { kind: "list" };
  }
  const parts = rest.split(/\s+/);
  const sub = parts[0];
  const arg1 = parts[1];
  const arg2 = parts[2];

  if (sub === "查看" && arg1 && parts.length === 2) {
    return { kind: "view", parentId: arg1 };
  }
  if (sub === "同意" && arg1 && (parts.length === 2 || parts.length === 3)) {
    if (arg2 === undefined || arg2 === "私有") {
      return { kind: "approve", id: arg1, track: "private" };
    }
    if (arg2 === "公共") {
      return { kind: "approve", id: arg1, track: "public" };
    }
    return { kind: "usage" };
  }
  if (sub === "拒绝" && arg1 && parts.length === 2) {
    return { kind: "reject", target: arg1 };
  }
  if (sub === "删除" && arg1 && parts.length === 2) {
    return { kind: "delete", id: arg1 };
  }
  return { kind: "usage" };
}

export function gateMemoryCommand(input: {
  text: string;
  isMaster: boolean;
  isGroup: boolean;
}): MemoryCommandGateResult {
  const command = parseMemoryCommand(input.text);
  if (!command) {
    return { handled: false };
  }
  if (!input.isMaster) {
    return { handled: true, action: "silent" };
  }
  if (input.isGroup) {
    return { handled: true, action: "reply", text: MEMORY_RECEIPTS.groupRedirect };
  }
  return { handled: true, action: "execute", command };
}

export const DEFAULT_MEMORY_PERSONA = "默认";

export type MemoryCliReadAction =
  | { mode: "read"; report: true; days: number; json: boolean; persona: string }
  | {
      mode: "read";
      report: false;
      persona?: string;
      chat?: string;
      pending: boolean;
      json: boolean;
    };

export type MemoryCliWriteAction =
  | {
      mode: "write";
      op: "approve";
      id: string;
      track: MemoryLayer;
      persona: string;
      force: boolean;
      json: boolean;
    }
  | { mode: "write"; op: "reject"; target: string; persona: string; force: boolean; json: boolean }
  | { mode: "write"; op: "delete"; id: string; persona: string; force: boolean; json: boolean };

export type MemoryCliParseResult =
  | { ok: true; action: MemoryCliReadAction | MemoryCliWriteAction }
  | { ok: false; error: string };

function readRequiredFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
): { value: string } | { error: string } {
  const next = argv[index + 1];
  if (!next || next.startsWith("--")) {
    return { error: `参数 ${flag} 缺少取值` };
  }
  return { value: next };
}

export function parseMemoryCliArgs(argv: readonly string[]): MemoryCliParseResult {
  let persona: string | undefined;
  let chat: string | undefined;
  let pending = false;
  let report = false;
  let days: number | undefined;
  let json = false;
  let force = false;
  let approveId: string | undefined;
  let approveTrack: MemoryLayer = "private";
  let rejectTarget: string | undefined;
  let deleteId: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token) continue;
    switch (token) {
      case "--persona": {
        const res = readRequiredFlagValue(argv, i, token);
        if ("error" in res) return { ok: false, error: res.error };
        persona = res.value;
        i += 1;
        break;
      }
      case "--chat": {
        const res = readRequiredFlagValue(argv, i, token);
        if ("error" in res) return { ok: false, error: res.error };
        chat = res.value;
        i += 1;
        break;
      }
      case "--pending":
        pending = true;
        break;
      case "--report":
        report = true;
        break;
      case "--days": {
        const res = readRequiredFlagValue(argv, i, token);
        if ("error" in res) return { ok: false, error: res.error };
        const parsed = Number(res.value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 30) {
          return { ok: false, error: "--days 必须是 1 到 30 之间的整数" };
        }
        days = parsed;
        i += 1;
        break;
      }
      case "--json":
        json = true;
        break;
      case "--force":
        force = true;
        break;
      case "--approve": {
        const res = readRequiredFlagValue(argv, i, token);
        if ("error" in res) return { ok: false, error: res.error };
        approveId = res.value;
        i += 1;
        const maybeTrack = argv[i + 1];
        if (maybeTrack === "公共" || maybeTrack === "私有") {
          approveTrack = maybeTrack === "公共" ? "public" : "private";
          i += 1;
        }
        break;
      }
      case "--reject": {
        const res = readRequiredFlagValue(argv, i, token);
        if ("error" in res) return { ok: false, error: res.error };
        rejectTarget = res.value;
        i += 1;
        break;
      }
      case "--delete": {
        const res = readRequiredFlagValue(argv, i, token);
        if ("error" in res) return { ok: false, error: res.error };
        deleteId = res.value;
        i += 1;
        break;
      }
      default:
        return { ok: false, error: `未知参数：${token}` };
    }
  }

  const writeOps = [
    approveId !== undefined ? "--approve" : null,
    rejectTarget !== undefined ? "--reject" : null,
    deleteId !== undefined ? "--delete" : null,
  ].filter((x): x is string => x !== null);

  const hasReadFlags = chat !== undefined || pending || report || days !== undefined;

  if (writeOps.length > 1) {
    return { ok: false, error: `写操作互斥，一次只能执行一个：${writeOps.join("、")}` };
  }
  if (writeOps.length > 0 && hasReadFlags) {
    return { ok: false, error: "写操作与只读参数不能混用" };
  }
  if (report && (chat !== undefined || pending || force)) {
    return {
      ok: false,
      error: "--report 不能与其他参数组合（仅支持 --days、--persona 与 --json）",
    };
  }
  if (persona !== undefined && chat !== undefined) {
    return { ok: false, error: "--persona 与 --chat 互斥，请二选一" };
  }
  if (days !== undefined && !report) {
    return { ok: false, error: "--days 只能与 --report 一起使用" };
  }

  const effectivePersona = persona ?? DEFAULT_MEMORY_PERSONA;
  const baseWrite = { persona: effectivePersona, force, json };
  if (approveId !== undefined)
    return {
      ok: true,
      action: { mode: "write", op: "approve", id: approveId, track: approveTrack, ...baseWrite },
    };
  if (rejectTarget !== undefined)
    return {
      ok: true,
      action: { mode: "write", op: "reject", target: rejectTarget, ...baseWrite },
    };
  if (deleteId !== undefined)
    return { ok: true, action: { mode: "write", op: "delete", id: deleteId, ...baseWrite } };

  if (force) {
    return { ok: false, error: "--force 仅用于写操作（--approve / --reject / --delete）" };
  }
  if (report) {
    return {
      ok: true,
      action: { mode: "read", report: true, days: days ?? 7, json, persona: effectivePersona },
    };
  }

  const readAction: MemoryCliReadAction = {
    mode: "read",
    report: false,
    pending,
    json,
    ...(persona !== undefined ? { persona } : {}),
    ...(chat !== undefined ? { chat } : {}),
  };
  return { ok: true, action: readAction };
}

export function checkMemoryCliWriteGuard(
  liveProcessDetected: boolean,
  force: boolean,
): { ok: true; warnRestart?: boolean } | { ok: false; error: string } {
  if (liveProcessDetected && !force) {
    return {
      ok: false,
      error: "检测到活鱼进程正在运行，已拒绝写入；如需强制写入请加 --force，写后须重启进程生效",
    };
  }
  if (liveProcessDetected && force) {
    return { ok: true, warnRestart: true };
  }
  return { ok: true };
}
