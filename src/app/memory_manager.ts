import * as cmdPol from "../domain/memory_command_policy.ts";
import * as memPol from "../domain/memory_policy.ts";
import * as memRen from "../domain/memory_render.ts";
import type { Clock, Logger } from "../domain/ports.ts";
import type * as ext from "../domain/ports_ext.ts";

export type MemoryCandidateInput = Pick<
  ext.MemoryPendingItem,
  "doc" | "action" | "subject" | "text"
> & {
  targetId?: string;
  keys?: readonly string[];
  quote?: string;
};
export interface MemoryTranscriptLine {
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  sender?: string;
}
export interface MemoryManagerDeps {
  store: ext.MemoryStorePort;
  clock: Clock;
  logger: Logger;
  extract?: (input: {
    persona: string;
    sessionKey: string;
    transcript: string;
    knownFactsText: string;
  }) => Promise<readonly MemoryCandidateInput[]>;
  publicize?: (
    items: readonly ext.MemoryPendingItem[],
  ) => Promise<readonly ext.MemoryPendingItem[] | null>;
  nextHex18?: () => string;
  nextFactId?: (doc: ext.MemoryDocKind) => string;
}
export interface MemoryCliEnv {
  persona?: string;
  chat?: string;
  writeStdout(line: string): void;
  writeStderr(line: string): void;
  nowMs?: () => number;
  publicize?: MemoryManagerDeps["publicize"];
  nextFactId?: MemoryManagerDeps["nextFactId"];
}

const docPrefix = (d: ext.MemoryDocKind) => (d === "people" ? "f" : d === "lore" ? "l" : "c");
const hex18 = (ms: number, n: number) =>
  `${ms.toString(16).padStart(12, "0")}${n.toString(16).padStart(6, "0")}`.slice(-18);
const matchId = (it: ext.MemoryPendingItem, id: string) =>
  memPol.parsePendingId(id)?.childIndex !== undefined
    ? it.id === id
    : it.id === id || it.parentId === id;
const digest = (b: readonly ext.MemoryPendingItem[]) => {
  const f = b[0];
  return !f ? "" : b.length === 1 ? `${f.subject}：${f.text}` : `${f.subject} 等 ${b.length} 项`;
};

export function sanitizeTranscriptForExtraction(lines: readonly MemoryTranscriptLine[]): string {
  const kept: string[] = [];
  for (const line of lines) {
    if (line.role === "system" || line.role === "tool") continue;
    const i = line.text.indexOf(memRen.DYNAMIC_RECALL_TITLE);
    const s = (i === -1 ? line.text : line.text.slice(0, i)).trim();
    if (s) kept.push(`${line.sender ?? line.role}: ${s}`);
  }
  return kept.join("\n");
}

function applyBatch(
  existing: readonly ext.MemoryFactEntry[],
  batch: readonly ext.MemoryPendingItem[],
  layer: ext.MemoryLayer,
  sessionKey: string | undefined,
  nowMs: number,
  nextId: (d: ext.MemoryDocKind) => string,
): ext.MemoryFactEntry[] {
  const facts = existing.map((f) => ({ ...f }));
  for (const it of batch) {
    if ((it.action === "EXPIRE" || it.action === "SUPERSEDE") && it.targetId) {
      const hit = facts.find((f) => f.id === it.targetId);
      if (hit) Object.assign(hit, { expired: true, updatedAtMs: nowMs });
      if (it.action === "EXPIRE") continue;
    }
    facts.push({
      id: nextId(it.doc),
      doc: it.doc,
      subject: it.subject,
      text: it.text,
      updatedAtMs: nowMs,
      layer,
      ...(it.keys !== undefined ? { keys: it.keys } : {}),
      ...(layer === "private" && sessionKey ? { sourceSessionKey: sessionKey } : {}),
    });
  }
  return facts;
}

export class MemoryManager {
  private readonly headerCache = new Map<string, string>();
  private readonly cooldowns = new Map<string, Map<string, number>>();
  private seq = 0;

  constructor(private readonly deps: MemoryManagerDeps) {}
  private cKey = (p: string, s: string) => `${p}\u0000${s}`;
  private genHex18() {
    if (this.deps.nextHex18) return this.deps.nextHex18();
    return hex18(this.deps.clock.nowMs(), ++this.seq);
  }
  private genFactId(d: ext.MemoryDocKind) {
    if (this.deps.nextFactId) return this.deps.nextFactId(d);
    return `${docPrefix(d)}-${this.deps.clock.nowMs().toString(16)}-${(++this.seq).toString(16)}`;
  }
  private async loadAllFacts(p: string, sk: string): Promise<ext.MemoryFactEntry[]> {
    const [pub, priv] = await Promise.all([
      this.deps.store.listFacts(p, "public"),
      this.deps.store.listFacts(p, "private", sk),
    ]);
    return [...pub, ...priv];
  }

  async extractAndEnqueue(p: string, sk: string, lines: readonly MemoryTranscriptLine[]) {
    const empty = { ok: true, enqueued: 0, evictedIds: [] as string[] };
    const fail = (error: string) => ({ ok: false, enqueued: 0, evictedIds: [] as string[], error });
    try {
      const transcript = this.deps.extract ? sanitizeTranscriptForExtraction(lines) : "";
      if (!this.deps.extract || !transcript) return empty;
      const [all, pending] = await Promise.all([
        this.loadAllFacts(p, sk),
        this.deps.store.listPending(p),
      ]);
      const knownFactsText = memPol.sliceCodePoints(
        all
          .filter((f) => !f.expired)
          .map((f) => `[${f.id}] ${f.doc}:${f.subject}=${f.text}`)
          .join("\n"),
        memPol.MEMORY_LIMITS.extractKnownInputMaxChars,
      );
      const cands = await this.deps.extract({
        persona: p,
        sessionKey: sk,
        transcript,
        knownFactsText,
      });
      if (!cands.length) return empty;
      const parentId = memPol.makePendingId(this.genHex18());
      const ids = memPol.allocatePendingChildIds(
        parentId,
        cands.length,
        pending.map((x) => x.id),
      );
      const now = this.deps.clock.nowMs();
      const incoming = cands.map((c, i) => {
        const d: ext.MemoryPendingItem = {
          id: ids[i] ?? `${parentId}#${String(i + 1).padStart(2, "0")}`,
          parentId,
          persona: p,
          sourceSessionKey: sk,
          doc: c.doc,
          action: c.action,
          subject: c.subject,
          text: c.text,
          fingerprint: "",
          createdAtMs: now,
          ...(c.targetId !== undefined ? { targetId: c.targetId } : {}),
          ...(c.keys !== undefined ? { keys: c.keys } : {}),
          ...(c.quote !== undefined ? { quote: c.quote } : {}),
        };
        return { ...d, fingerprint: memPol.computePendingFingerprint(d) };
      });
      const exp = memPol.validateExpireBatchLimit(incoming);
      if (!exp.ok) {
        const msg = `EXPIRE 超限或 quote 超长（expireCount=${exp.expireCount}）`;
        this.deps.logger.warn(`memory extract rejected: ${msg}`);
        return fail(msg);
      }
      const { items, evictedIds } = memPol.enqueuePendingItems(pending, incoming);
      await this.deps.store.savePending(p, items);
      return { ok: true, enqueued: incoming.length, evictedIds };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.error(`memory extract isolated failure: ${msg}`);
      return fail(msg);
    }
  }

  scheduleCompactExtraction(p: string, sk: string, lines: readonly MemoryTranscriptLine[]): void {
    void this.extractAndEnqueue(p, sk, lines).catch((e) => {
      this.deps.logger.error(`memory background extract failed: ${String(e)}`);
    });
  }

  async handleCommand(input: {
    text: string;
    isMaster: boolean;
    isGroup: boolean;
    persona: string;
  }): Promise<{ handled: boolean; reply?: string }> {
    const g = cmdPol.gateMemoryCommand(input);
    if (!g.handled) return { handled: false };
    if (g.action === "silent") return { handled: true };
    if (g.action === "reply") return { handled: true, reply: g.text };
    const { command: c } = g;
    const p = input.persona;
    if (c.kind === "usage") return { handled: true, reply: cmdPol.MEMORY_RECEIPTS.usage() };
    if (c.kind === "list") return { handled: true, reply: await this.formatList(p) };
    if (c.kind === "view") return { handled: true, reply: await this.formatView(p, c.parentId) };
    if (c.kind === "approve")
      return { handled: true, reply: (await this.approvePending(p, c.id, c.track)).reply };
    if (c.kind === "reject")
      return { handled: true, reply: (await this.rejectPending(p, c.target)).reply };
    return { handled: true, reply: (await this.deleteFact(p, c.id)).reply };
  }

  private async formatList(p: string): Promise<string> {
    const pending = await this.deps.store.listPending(p);
    if (!pending.length) return cmdPol.MEMORY_RECEIPTS.noPending();
    const known = await this.deps.store.listFacts(p, "public");
    const groups = new Map<string, ext.MemoryPendingItem[]>();
    for (const it of pending) {
      const k = it.parentId ?? it.id;
      groups.set(k, [...(groups.get(k) ?? []), it]);
    }
    return [
      "待审记忆：",
      ...[...groups].map(([pid, items]) => {
        const lbl = memPol.formatPendingSignalsLabel(memPol.computePendingSignals(items, known));
        return `- ${pid}（${items.length} 项）${lbl ? ` [${lbl}]` : ""}`;
      }),
    ].join("\n");
  }

  private async formatView(p: string, pid: string): Promise<string> {
    const m = (await this.deps.store.listPending(p)).filter((x) => matchId(x, pid));
    return m.length
      ? m.map((x) => `- ${x.id} [${x.action}/${x.doc}] ${x.subject}：${x.text}`).join("\n")
      : cmdPol.MEMORY_RECEIPTS.noPending();
  }

  async approvePending(p: string, id: string, track: ext.MemoryLayer) {
    const fail = (reply: string, remaining: number) => ({ ok: false, reply, remaining });
    const initAll = await this.deps.store.listPending(p);
    const initBatch = initAll.filter((x) => matchId(x, id));
    if (!initBatch.length) return fail(`没有这条待审记忆：${id}`, initAll.length);
    const fp = memPol.computePendingFingerprint(initBatch);
    let toApply: readonly ext.MemoryPendingItem[] = initBatch;
    if (track === "public") {
      const res = await (this.deps.publicize?.(initBatch).catch(() => null) ?? null);
      if (!res || res.length !== initBatch.length) {
        return fail(cmdPol.MEMORY_RECEIPTS.publicizeFailed(id), initAll.length);
      }
      toApply = res;
    }
    const curAll = await this.deps.store.listPending(p);
    const curBatch = curAll.filter((x) => matchId(x, id));
    if (!memPol.checkPendingOptimisticLock(fp, curBatch).ok) {
      return fail(cmdPol.MEMORY_RECEIPTS.fingerprintChanged(id), curAll.length);
    }
    const sk = track === "private" ? initBatch[0]?.sourceSessionKey : undefined;
    const facts = await this.deps.store.listFacts(p, track, sk);
    const chk = memPol.validatePendingBatchTargets(toApply, facts);
    if (!chk.ok) return fail(`批准已回滚：${chk.reason}（请检查对应层或换轨重试）`, curAll.length);
    const next = applyBatch(facts, toApply, track, sk, this.deps.clock.nowMs(), (d) =>
      this.genFactId(d),
    );
    const applied = new Set(curBatch.map((x) => x.id));
    const rest = curAll.filter((x) => !applied.has(x.id));
    await this.deps.store.saveFacts(p, track, next, sk);
    await this.deps.store.savePending(p, rest);
    const pid = initBatch[0]?.parentId;
    const rem = pid ? rest.filter((x) => x.parentId === pid).length : 0;
    return {
      ok: true,
      reply: cmdPol.MEMORY_RECEIPTS.approved(id, track, digest(toApply), rem),
      remaining: rem,
    };
  }

  async rejectPending(p: string, target: string) {
    const all = await this.deps.store.listPending(p);
    if (target === "全部") {
      await this.deps.store.savePending(p, []);
      return { ok: true, reply: cmdPol.MEMORY_RECEIPTS.rejectedAll(all.length) };
    }
    const rest = all.filter((x) => !matchId(x, target));
    if (rest.length === all.length) return { ok: false, reply: `没有这条待审记忆：${target}` };
    await this.deps.store.savePending(p, rest);
    return { ok: true, reply: cmdPol.MEMORY_RECEIPTS.rejectedOne(target) };
  }

  async deleteFact(p: string, id: string) {
    const res = await this.deps.store.deleteFactById(p, id);
    return res.deleted
      ? { ok: true, reply: cmdPol.MEMORY_RECEIPTS.deleted(id, res.doc ?? "unknown") }
      : { ok: false, reply: cmdPol.MEMORY_RECEIPTS.deleteMissing(id) };
  }

  async refreshHeaderSnapshot(p: string, sk: string): Promise<string> {
    const snap = memRen.renderMemoryHeaderSnapshot(await this.loadAllFacts(p, sk));
    this.headerCache.set(this.cKey(p, sk), snap);
    return snap;
  }

  async getHeaderSnapshot(p: string, sk: string): Promise<string> {
    return this.headerCache.get(this.cKey(p, sk)) ?? this.refreshHeaderSnapshot(p, sk);
  }

  async recallDynamicMemory(p: string, sk: string, query: string, sender: string, round: number) {
    const all = await this.loadAllFacts(p, sk);
    const key = this.cKey(p, sk);
    let cd = this.cooldowns.get(key);
    if (!cd) {
      cd = new Map();
      this.cooldowns.set(key, cd);
    }
    const res = memRen.renderDynamicMemoryRecall(
      all.filter((f) => f.doc === "lore"),
      all.filter((f) => f.doc === "cards"),
      query,
      sender,
      round,
      cd,
    );
    for (const id of res.recalledIds) cd.set(id, round);
    return res;
  }
}

export async function runMemoryCli(
  store: ext.MemoryStorePort,
  env: MemoryCliEnv,
  argv: readonly string[],
) {
  const parsed = cmdPol.parseMemoryCliArgs(argv);
  if (!parsed.ok) {
    env.writeStderr(parsed.error);
    return 1;
  }
  const a = parsed.action;
  const p = (a.mode === "read" && !a.report ? a.persona : undefined) ?? env.persona ?? "default";
  const emit = (s: string) => {
    env.writeStdout(s);
    return 0;
  };
  if (a.mode === "write") {
    const live = store.isOnlineProcessActive ? await store.isOnlineProcessActive() : false;
    const guard = cmdPol.checkMemoryCliWriteGuard(live, a.force);
    if (!guard.ok) {
      env.writeStderr(guard.error);
      return 1;
    }
    if (guard.warnRestart)
      env.writeStderr("警告：已使用 --force 强制写入，写后请重启线上进程以生效");
    const mgr = new MemoryManager({
      store,
      clock: {
        nowMs: env.nowMs ?? Date.now,
        localHour: () => 0,
        formatLocal: (m) => new Date(m).toISOString(),
      },
      logger: { info: () => {}, warn: (m) => env.writeStderr(m), error: (m) => env.writeStderr(m) },
      ...(env.publicize !== undefined ? { publicize: env.publicize } : {}),
      ...(env.nextFactId !== undefined ? { nextFactId: env.nextFactId } : {}),
    });
    const res =
      a.op === "approve"
        ? await mgr.approvePending(p, a.id, a.track)
        : a.op === "reject"
          ? await mgr.rejectPending(p, a.target)
          : await mgr.deleteFact(p, a.id);
    emit(a.json ? JSON.stringify(res) : res.reply);
    return res.ok ? 0 : 1;
  }
  if (a.report) {
    const [pub, pend] = await Promise.all([store.listFacts(p, "public"), store.listPending(p)]);
    const body = { persona: p, days: a.days, publicFacts: pub.length, pending: pend.length };
    return emit(
      a.json
        ? JSON.stringify(body)
        : `记忆报告(${p}, ${a.days}天)：公共 ${pub.length} 条，待审 ${pend.length} 条`,
    );
  }
  if (a.pending) {
    const pend = await store.listPending(p);
    const lines = pend.map((x) => `${x.id} [${x.action}] ${x.subject}：${x.text}`).join("\n");
    return emit(a.json ? JSON.stringify(pend) : lines || cmdPol.MEMORY_RECEIPTS.noPending());
  }
  const chat = a.chat ?? env.chat;
  const facts = chat
    ? await store.listFacts(p, "private", chat)
    : await store.listFacts(p, "public");
  return emit(
    a.json
      ? JSON.stringify(facts)
      : facts.map((f) => `${f.id} [${f.doc}] ${f.subject}：${f.text}`).join("\n"),
  );
}
