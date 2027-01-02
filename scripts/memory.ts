/**
 * 长期记忆的查看与审批脚本。给 .agents/skills/ops 里的 skill 用，也可以自己敲。
 *
 *   npm run memory                                  # 每人格：公共 doc + 各私有 doc 摘要
 *   npm run memory -- --persona 长征机              # 该人格公共 doc 详情（--json 原始 JSON）
 *   npm run memory -- --persona 长征机 --json
 *   npm run memory -- --chat qq:group:659976571     # 便捷入口：经 fish.chats 的
 *                                                    # personas 解析该会话当前人格再查
 *   npm run memory -- --pending [--json]            # 待审队列（逐批展开稳定子项）
 *   npm run memory -- --report [--days 3] [--json]  # 召回效果只读观测与离线近似回放报表（零写库）
 *   npm run memory -- --approve <父id|子项id> [公共|私有] # 批准全部剩余项或单个子项（缺省私有；写库）
 *                                                    # 公共先经 AI 脱敏（prompt/memory-publicize.md）
 *   npm run memory -- --reject <父id|全部>           # 拒绝一批剩余项或全部待审（写库）
 *   npm run memory -- --delete <id>                   # 真删除一条已入库记忆（f-* / l-* / c-*，写库）
 *   npm run memory -- --profiles [--persona <名>] [--chat <chatKey>] [--json]   # 只读：人物画像盘点
 *   npm run memory -- --memories [--persona <名>] [--chat <chatKey>] [--json]   # 只读：记忆条目盘点
 *   npm run memory -- --warm-vectors [--persona <名>]  # 只读 DB：离线补齐私有+公有库向量缓存
 *   npm run memory -- --delete-person <subject> --persona <名> (--chat <chatKey> | --public)   # 删整份画像（写库）
 *   npm run memory -- --clear-profile <subject> <style|catchphrases|names> [值] --persona <名> (--chat <chatKey> | --public)
 *   npm run memory -- --promote <id>                   # 私有条目 → 公有（AI 脱敏 + 原子搬迁，写库）
 *   npm run memory -- --promote-person <subject> --persona <名> --chat <chatKey>   # 私有画像 → 公有（写库）
 *   # 以上写操作在有活鱼时会被拒绝，必须加 --force 且写完重启鱼（见下）
 *
 * 记忆双层 + 审批闸：公共层 fish.memory（key=人格名，跨会话共享）、私有层
 * fish.memory.private（key=人格名@chatKey，仅来源会话）、待审库 fish.memory.pending
 * （压缩链路只入待审，未批准内容不进任何记忆 doc）。写通道只有两处：本脚本的
 * --approve/--reject/--delete 与主人私聊的 /记忆 指令；缺省轨道是私有（最小可见面）。
 * --delete 与私聊 /记忆 删除 同语义：在该人格公共层与全部私有层 doc 里按全局唯一
 * id 定位（`f-*` fact / `l-*` lore / `c-*` card），从数组真删除（区别于 supersede 的
 * invalidAt 失效），日志只带 id 与所在 doc。
 *
 * 查看走 node:sqlite 只读连接（不实例化鱼）；--approve/--reject/--delete 经 pi-durable 的
 * createSession 打开同一 fish.db 写 doc。**与线上鱼同库写入是危险操作**：pi-durable 的 id
 * 计数器是进程内存值，外部写完不回灌，线上进程下一次提交会撞号、会话被判损坏而整群静默
 * （2026-11-05 事故）。所以检测到活鱼时写操作直接拒绝，必须确认风险加 --force，且**写完后
 * 必须重启鱼**；更推荐主人在私聊用 /记忆 让线上进程自己写。数据目录与 scripts/ops.ts 一致：
 * YUGANG_HOME 可覆盖，缺省仓库内 var/。
 *
 * 公共批准与私聊 /记忆 同语义：apply 前先把 patch 文本字段交给便宜模型按
 * prompt/memory-publicize.md 做 AI 脱敏（模型与压缩抽取同源，脚本同用主模型，参照
 * scripts/compact-all.ts 先例 loadFishModels + createFishModels）；改写输出重过机械过滤并
 * 强制结构同构，失败 fail closed——该次批准以错误退出终止，不降级、不原样入库；
 * 脱敏只在内存 prepare，最终事务校验原始 patch fingerprint 后直接应用，不写回待审；
 * 日志只带 id 与结果状态，不打印内容。私有批准不经脱敏。
 */
import { DATA_HOME as HOME, MEMORY_VECTORS_PATH, PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, type Session } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { loadFishModels } from "../src/model/config.ts";
import { createFishModels } from "../src/model/models.ts";
import { dbHasTables, encodeIndexedText, openFishDbReadOnly, querySessionDocs } from "../src/records/fish-db-readonly.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { isPrivateChatKey } from "../src/channel/address.ts";
import { DEFAULT_PERSONA_KEY, memoryKeyOf, privateMemoryKeyOf } from "../src/memory/scope.ts";
import { buildMemoryReport, formatMemoryReport, MEMORY_REPORT_DEFAULT_DAYS, MEMORY_REPORT_MAX_DAYS } from "../src/memory/report.ts";
import { applyPatch, approvePending, rejectPending, clearPersonProfileField, deleteMemoryEntryById, deletePersonProfile, effectivePendingPatch, extractPrivatePromotionPatch, findPendingSelection, fingerprintPatch, hasMemoryEntry, isPatchEmpty, MemoryApprovalAbort, pendingItemHasReplacement, pendingItems, publicizePatch, removePromotedSource, summarizePatch, summarizePendingItem, formatAgeShort, signalsSuffix, type MemoryApprovalPreparation, type MemoryPerson, type MemoryState, type PendingMemoryState, type PersonProfileField, type PrivatePromotion, type PromoteSelector } from "../src/memory/index.ts";
import { readOrWarmMemoryVectors } from "../src/memory/vectors.ts";
import { createEmbeddingClient } from "../src/slang/embed.ts";
import { MemoryDoc, MemoryPendingDoc, MemoryPrivateDoc } from "../src/store.ts";


const DB_PATH = join(HOME, "fish.db");

export interface LiveFishGuardOptions {
  force?: boolean;
  isContainer?: boolean;
  detectHost?: () => string[];
  detectContainer?: () => string[];
  warn?: (msg: string) => void;
}

/**
 * 同库并发写入的硬护栏（2026-11-05 线上事故）：pi-durable 的 id 计数器是**进程内存值**，
 * 只在启动时从库读一次。外部脚本一写库，线上进程的计数器就过期，它下一次提交会撞号
 * （`ID xxx already belongs to document`），会话随即被判损坏、整群静默直到重启。
 * 所以：有活鱼时写操作必须显式 --force，且写完必须重启鱼；更推荐让线上进程自己写
 * （主人私聊的 /记忆 是同一套审批语义，不进模型）。
 */
export function detectHostLiveFish(): string[] {
  try {
    // 不得硬编码仓库路径：容器形态下 WORKDIR 不是 …/yugang，写死会让护栏静默失效。
    // 也不能只匹配字串 `src/index.ts`：那会误中类型检查进程
    // （`node …/tsc --noEmit … src/index.ts`）。这里要求它是 **node 的脚本参数**：
    // node 后只允许跟 --选项，紧接的第一个非选项参数必须以 src/index.ts 结尾。
    const out = execFileSync("pgrep", ["-fl", "node +(--[^ ]+ +)*[^ ]*src/index\\.ts"], { encoding: "utf8" });
    return out.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  } catch {
    return []; // pgrep 无匹配时退出码 1
  }
}

/**
 * 容器鱼检测（2026-11-14）：OrbStack 容器内的进程**不在宿主 ps 里**，pgrep 看不见。
 * 而容器形态下 `./var` 就是宿主 var，两边写的是同一个库——不补这一道，
 * 容器鱼在跑时宿主跑 --approve/--delete 会看到 0 条活鱼、不要 --force 就直写库，
 * 正好触发上面那个 id 计数器撞号事故。与 compact-all.ts / deploy.ts / up.ts 同款检测。
 */
export interface DetectContainerLiveFishDeps {
  dataHome?: string;
  repoRoot?: string;
  exists?: (path: string) => boolean;
  execDocker?: (bin: string, args: readonly string[]) => string;
}

function canonicalDataPath(target: string): string {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      return join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      return resolved;
    }
  }
}

export function detectContainerLiveFish(deps: DetectContainerLiveFishDeps = {}): string[] {
  const dataHome = deps.dataHome ?? HOME;
  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  // compose.yaml 固定挂载 <REPO_ROOT>/var:/data；YUGANG_HOME 指向外部隔离目录时与容器库物理不共享
  if (canonicalDataPath(dataHome) !== canonicalDataPath(join(repoRoot, "var"))) {
    return [];
  }
  const exists = deps.exists ?? existsSync;
  const execDocker =
    deps.execDocker ??
    ((bin: string, args: readonly string[]) =>
      execFileSync(bin, args, {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"],
      }));
  for (const bin of ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "docker"]) {
    if (bin.startsWith("/") && !exists(bin)) continue;
    try {
      const out = execDocker(bin, ["ps", "--filter", "name=yugang-fish", "--format", "{{.Names}}"]);
      return out.split("\n").map((s) => s.trim()).filter(Boolean).map((n) => `docker: ${n}（容器鱼）`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "EACCES") continue; // 未安装或不可执行，尝试下一个候选
      return []; // 已命中真实 docker CLI 但守护进程未启动或无响应，不再对同名 PATH 候选重复等待超时
    }
  }
  return [];
}

/** 记忆脚本写库活鱼护栏：检测到活鱼且未传 --force 时 fail-closed 抛错；容器态跳过 docker 检测。 */
export function assertNoLiveFishForMemoryWrite(opts: LiveFishGuardOptions = {}): void {
  const isContainer = opts.isContainer ?? process.env.YUGANG_CONTAINER === "1";
  const host = (opts.detectHost ?? detectHostLiveFish)();
  const container = isContainer ? [] : (opts.detectContainer ?? detectContainerLiveFish)();
  const live = [...host, ...container];
  if (live.length === 0) return;

  const warn = opts.warn ?? ((msg: string) => console.error(msg));
  if (opts.force) {
    warn("⚠ 已按 --force 写库：写完必须重启鱼（fish.sh deploy），否则它下一次提交会撞号。");
    return;
  }
  throw new Error(
    [
      `检测到 ${live.length} 个正在运行的鱼进程：`,
      ...live.map((line) => `  ${line}`),
      "",
      "外部写库会让它的 id 计数器过期，下一次提交撞号后该会话会被判定损坏、整群静默。",
      "推荐：主人在私聊发 /记忆 让线上进程自己写（同一套审批语义）。",
      "确实要用脚本：写完必须重启鱼，并加 --force 表示已知风险。",
    ].join("\n"),
  );
}

/** 只读查看：审批写操作之外的一切都走这条通道。 */
function readDb(): DatabaseSync {
  return openFishDbReadOnly(DB_PATH);
}

/**
 * session 级文档的当前值：复用共享只读层 `querySessionDocs`（最新 incarnation 的最新 base 版本；
 * pi-durable 的 kind / key_value 都是 JSON 编码的索引字符串，session 的 owner 是 0）。
 * 本脚本的 key 都是人格名 / chatKey，`NULL` 键（手工库形态）按空串处理。
 */
function sessionDocs(db: DatabaseSync, kind: string, family: number): { key: string; value: unknown }[] {
  return querySessionDocs(db, kind, family).map((doc) => ({ key: doc.key ?? "", value: doc.value }));
}

/** chatKey 形状（scheme:… 前缀）：用来识别旧 chatKey 级 memory key 与剥离映射键后缀。 */
const CHAT_KEY_RE = /^[a-z][a-z0-9]*:/i;
/** chatKey（可能带 #人格 后缀的映射键）→ 原始 chatKey。 */
const baseChatKeyOf = (mappingKey: string): string => {
  const hash = mappingKey.lastIndexOf("#");
  return hash > 0 ? mappingKey.slice(0, hash) : mappingKey;
};

async function main(): Promise<void> {
  const parsed = parseMemoryCliArgsOrExit(process.argv.slice(2));
  const { mode, json } = parsed;
  if (!existsSync(DB_PATH)) {
    console.error(`找不到 ${DB_PATH}（数据目录可用 YUGANG_HOME 覆盖；压缩发生过才会有记忆）`);
    process.exit(1);
  }

  if (mode === "report") {
    const prompts = loadPrompts(PROMPT_ROOT);
    const report = await buildMemoryReport({
      fishDbPath: DB_PATH,
      vectorsPath: MEMORY_VECTORS_PATH,
      messages: prompts.messages,
      days: parsed.days ?? MEMORY_REPORT_DEFAULT_DAYS,
    });
    console.log(json ? JSON.stringify(report, null, 2) : formatMemoryReport(report));
    process.exit(0);
  }

  // 只读：向量缓存预热（只写向量缓存文件，不写 fish.db，不撞活鱼）
  if (mode === "warm-vectors") {
    await runWarmVectors(parsed);
    return;
  }
  if (mode === "profiles") {
    runProfilesView(parsed);
    return;
  }
  if (mode === "memories") {
    runMemoriesView(parsed);
    return;
  }

  if (isWriteMode(mode)) {
    try {
      assertNoLiveFishForMemoryWrite({ force: parsed.force });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
  }

  if (mode === "delete") {
    await runDelete(parsed.id as string);
    return;
  }
  if (mode === "delete-person") {
    await runDeletePerson(parsed);
    return;
  }
  if (mode === "clear-profile") {
    await runClearProfile(parsed);
    return;
  }
  if (mode === "promote" || mode === "promote-person") {
    await runPromote(parsed);
    return;
  }
  if (mode === "approve" || mode === "reject") {
    await runApproval({
      rawApproveId: mode === "approve" ? (parsed.id as string) : undefined,
      rawRejectId: mode === "reject" ? (parsed.id as string) : undefined,
      approveTrack: parsed.track ?? "私有",
    });
    return;
  }

  const rawPersona = parsed.persona;
  const rawChat = parsed.chat;
  const pending = mode === "pending";
  if (mode === "view" && json && rawPersona === undefined && rawChat === undefined) {
    console.error("--json 需要配合 --persona <名> / --chat <chatKey> / --pending / --report");
    process.exit(1);
  }
  // ---------------------------------------------------------------- 只读查看
  const db = readDb();
    try {
      // 会话映射：chats 的键是映射键（chatKey 或 chatKey#人格，同群多人格会有多个），
      // personas 的键是原始 chatKey → 当前人格名。记忆 key 与两者都无关，这里只用于
      // 「该人格当前在哪些会话活跃」的展示与 --chat 解析。
      const chatsDoc = sessionDocs(db, "fish.chats", 0).map((doc) => doc.value as { chats?: Record<string, number>; personas?: Record<string, string> }).at(0);
      const personas: Record<string, string> = chatsDoc?.personas ?? {};
      const personaOfChat = (chatKey: string): string => personas[chatKey] ?? DEFAULT_PERSONA_KEY;

      // 人格 → 当前活跃的会话（原始 chatKey，按字母序）
      const chatsByPersona = new Map<string, string[]>();
      for (const mappingKey of Object.keys(chatsDoc?.chats ?? {})) {
        const base = baseChatKeyOf(mappingKey);
        const persona = personaOfChat(base);
        const list = chatsByPersona.get(persona) ?? [];
        if (!list.includes(base)) list.push(base);
        chatsByPersona.set(persona, list);
      }
      for (const list of chatsByPersona.values()) list.sort();

      const publicMemories = sessionDocs(db, "fish.memory", 1).map((doc) => ({
        persona: doc.key,
        state: doc.value as MemoryState,
      }));
      // 私有层 doc：key = 人格名@chatKey（从最后一个 @ 拆；人格名含 @ 会拆错，起人格名时避开）
      const privateMemories = sessionDocs(db, "fish.memory.private", 1).map((doc) => {
        const at = doc.key.lastIndexOf("@");
        return { persona: doc.key.slice(0, at), chatKey: doc.key.slice(at + 1), key: doc.key, state: doc.value as MemoryState };
      });

      // EXPIRE 待审展示用的 factId → 原文表（公共层 + 全部私有层，只读）
      const factTextById = new Map<string, string>();
      for (const memory of [...publicMemories, ...privateMemories]) {
        for (const person of Object.values(memory.state.people)) {
          for (const fact of person.facts) if (!factTextById.has(fact.id)) factTextById.set(fact.id, fact.text);
        }
      }

      // 旧版按 chatKey 隔离的 fish.memory（session family 的 key 是 chatKey 形状）与更早的
      // 会话级（conversation scope）fish.memory：明确报迁移/冲突，本脚本不静默选择任何一份
      const legacyKeys = publicMemories.filter((m) => CHAT_KEY_RE.test(m.persona));
      // 空 SQLite 库（从未被 pi-durable 初始化）没有 documents 表：与 sessionDocs 的缺表降级同语义，按 0 条处理，不抛 no such table
      const legacyConversation = dbHasTables(db, ["documents"])
        ? (db
            .prepare(`SELECT COUNT(*) AS n FROM documents WHERE kind = ? AND scope_kind = 'conversation' AND retired_at IS NULL`)
            .get(encodeIndexedText("fish.memory")) as { n: number })
        : { n: 0 };
      if (legacyKeys.length > 0 || legacyConversation.n > 0) {
        const parts = [
          ...(legacyKeys.length > 0 ? [`${legacyKeys.length} 个 chatKey 级 fish.memory（${legacyKeys.map((m) => m.persona).slice(0, 3).join("、")}${legacyKeys.length > 3 ? " 等" : ""}）`] : []),
          ...(legacyConversation.n > 0 ? [`${legacyConversation.n} 个会话级 fish.memory`] : []),
        ];
        console.error(`发现旧版${parts.join("、")}，与当前按人格隔离的语义不兼容，本脚本不读取；如需合并请按 ops 文档停机备份后人工迁移`);
      }

      const formatTime = (t: number | undefined) => (t === undefined ? "-" : new Date(t).toISOString());
      const summaryLine = (persona: string, state: MemoryState) => {
        const chats = chatsByPersona.get(persona) ?? [];
        const chatNote = chats.length > 0 ? `  会话：${chats.join("、")}` : "  会话：（当前没有活跃会话）";
        return `${persona}  people=${Object.keys(state.people).length} lore=${state.lore.length} cards=${state.cards.length} lastExtractAt=${formatTime(state.lastExtractAt)}${chatNote}`;
      };

      if (pending) {
        // 待审队列（fish.memory.pending）：全人格单视图，最旧在前；--json 时输出原始 doc
        const docs = sessionDocs(db, "fish.memory.pending", 1)
          .map((doc) => ({ persona: doc.key, state: doc.value as PendingMemoryState }))
          .filter((doc) => doc.state.entries.length > 0);
        if (json) {
          console.log(JSON.stringify(docs.map((doc) => ({ persona: doc.persona, ...doc.state })), null, 2));
        } else if (docs.length === 0) {
          console.log("还没有任何待审记忆（发生过一次有内容的成功压缩才会进待审）");
        } else {
          console.log(`待审队列（上限 MEMORY_PENDING_CAP，当前观察期不设限）：`);
          for (const { persona, state } of docs) {
            const entries = [...state.entries]
              .filter((entry) => !isPatchEmpty(effectivePendingPatch(entry)))
              .sort((a, b) => a.at - b.at);
            if (entries.length === 0) continue;
            console.log(`${persona}  ${entries.length} 条  最早 ${formatAgeShort(Date.now() - entries[0].at)}前`);
            for (const entry of entries) {
              // 建议轨道只看来源：私聊来的最小可见面默认私有，群聊来的公共也合理（最终由主人定）；
              // signal 标签（T11）是机械重算的计数：已知人物/事实冲突
              const suggest = isPrivateChatKey(entry.originChatKey ?? "") ? "私有" : "公共或私有";
              const items = pendingItems(entry);
              console.log(`  [${entry.id}] ${entry.originChatKey || "（无来源）"} · ${formatAgeShort(Date.now() - entry.at)}前 · 剩余 ${items.length} 项 · ${summarizePatch(effectivePendingPatch(entry))}${signalsSuffix(entry.signals)} · 建议 ${suggest}`);
              for (const item of items) {
                console.log(`    [${item.id}] ${summarizePendingItem(item)}`);
                for (const note of item.patch.supersede ?? []) {
                  const label = pendingItemHasReplacement(item) ? "将随本项失效" : "仅失效、无替代";
                  for (const id of note.ids) console.log(`       ${label}：${id} ${factTextById.get(id) ?? "-"}`);
                }
                // 淘汰子项必须带原事实与依据原话：主人靠这两样判断语义相关性
                for (const note of item.patch.expire ?? []) {
                  console.log(`       淘汰：${note.id} ${factTextById.get(note.id) ?? "-"}（依据「${note.quote}」）`);
                }
              }
            }
          }
        }
      } else if (rawPersona === undefined && rawChat === undefined) {
        if (publicMemories.length === 0 && privateMemories.length === 0) {
          console.log("还没有任何人格的记忆（待审被批准后才会写入记忆 doc）");
        }
        for (const { persona, state } of publicMemories) {
          console.log(summaryLine(persona, state));
          for (const priv of privateMemories.filter((item) => item.persona === persona)) {
            console.log(`  私有 ${priv.chatKey}  people=${Object.keys(priv.state.people).length} lore=${priv.state.lore.length} cards=${priv.state.cards.length}`);
          }
        }
        const knownPersonas = new Set(publicMemories.map((m) => m.persona));
        for (const priv of privateMemories) {
          if (!knownPersonas.has(priv.persona)) {
            console.log(`${priv.persona}（只有私有层）`);
            console.log(`  私有 ${priv.chatKey}  people=${Object.keys(priv.state.people).length} lore=${priv.state.lore.length} cards=${priv.state.cards.length}`);
          }
        }
      } else {
        // --persona 直接是 memory doc key（人格名）；--chat 先剥 #人格 后缀，再经
        // fish.chats 的 personas 解析该会话当前人格（缺省「默认」）
        const chatKey = rawChat === undefined ? undefined : baseChatKeyOf(rawChat);
        const persona = rawPersona !== undefined ? memoryKeyOf(rawPersona) : personaOfChat(chatKey as string);
        if (rawChat !== undefined) console.log(`${chatKey} 当前人格：${persona}`);
        const entry = publicMemories.find((m) => m.persona === persona);
        const privs = privateMemories.filter((item) => item.persona === persona);
        if (!entry && privs.length === 0) {
          console.log(`人格「${persona}」没有记忆（待审被批准后才会写入）`);
          const chats = chatsByPersona.get(persona) ?? [];
          if (chats.length > 0) console.log(`该人格当前活跃会话：${chats.join("、")}`);
        } else if (json) {
          console.log(JSON.stringify({ memoryKey: persona, ...(entry?.state ?? { version: 1, people: {}, lore: [], cards: [] } as MemoryState), private: privs.map((priv) => ({ key: priv.key, ...priv.state })) }, null, 2));
        } else {
          if (entry) {
            console.log(summaryLine(persona, entry.state));
            for (const person of Object.values(entry.state.people)) {
              console.log(`  ${person.subject}  ${person.names.join("/") || "（无别名）"}`);
              for (const fact of person.facts) {
                const status = fact.invalidAt === undefined
                  ? "有效"
                  : `失效@${formatTime(fact.invalidAt)}${fact.supersededBy ? ` → ${fact.supersededBy}` : ""}`;
                const from = fact.fromChat ? `，来自 ${fact.fromChat}` : "";
                console.log(`    [${fact.id}] ${fact.text}（来源 ${fact.source}${fact.by ? `，转述人 ${fact.by}` : ""}${from}，${status}，命中 ${fact.hits}）`);
              }
              if (person.style) console.log(`    风格：${person.style}`);
              if (person.catchphrases.length > 0) console.log(`    口头禅：${person.catchphrases.join(" / ")}`);
            }
            for (const lore of entry.state.lore) {
              console.log(`  说法 [${lore.kind}] ${lore.keys.join("/")} → ${lore.text}（命中 ${lore.hits}）`);
            }
            for (const card of entry.state.cards) {
              const subjects = card.subjects.length > 0 ? `；subjects: ${card.subjects.join("/")}` : "";
              console.log(`  卡片 [${card.importance}] ${card.text}（keys: ${card.keys.join("/")}${subjects}）`);
            }
          } else {
            console.log(`${persona}  （公共层还没有内容）`);
          }
          for (const priv of privs) {
            console.log(`  私有 ${priv.chatKey}  people=${Object.keys(priv.state.people).length} lore=${priv.state.lore.length} cards=${priv.state.cards.length}`);
            for (const lore of priv.state.lore) {
              console.log(`    说法 [${lore.kind}] ${lore.keys.join("/")} → ${lore.text}（命中 ${lore.hits}）`);
            }
            for (const card of priv.state.cards) {
              console.log(`    卡片 [${card.importance}] ${card.text}（keys: ${card.keys.join("/")}）`);
            }
          }
        }
      }
    } finally {
      // 只读连接无论正常结束还是中途抛错都必须关闭（空库 / 旧库形态同样走这里）
      db.close();
    }
}

// ---------------------------------------------------------------- 写通道（--approve / --reject）

/**
 * 审批写操作：经 pi-durable 的 createSession 在同一 fish.db 上 commit doc。
 * id 先用只读连接在全人格待审 doc 里定位（含人格书已删的残留 doc），随后在 commit 内
 * 重读该 doc 再按 id 找条目（写侧原子），条目被并发批掉时按 not found 处理。
 */
async function runApproval(params: {
  rawApproveId: string | undefined;
  rawRejectId: string | undefined;
  approveTrack: "公共" | "私有";
}): Promise<void> {
  const { rawApproveId, rawRejectId, approveTrack } = params;
  const db = readDb();
  let persona: string | undefined;
  let pendingSelection: NonNullable<ReturnType<typeof findPendingSelection>> | undefined;
  try {
    const docs = sessionDocs(db, "fish.memory.pending", 1) as { key: string; value: PendingMemoryState }[];
    const id = rawApproveId ?? rawRejectId;
    if (rawRejectId === "全部") {
      persona = docs.find((doc) => doc.value.entries.length > 0)?.key;
    } else if (rawApproveId !== undefined) {
      const hostDoc = docs.find((doc) => findPendingSelection(doc.value.entries, id) !== undefined);
      persona = hostDoc?.key;
      pendingSelection = hostDoc ? findPendingSelection(hostDoc.value.entries, id) : undefined;
    } else {
      persona = docs.find((doc) => doc.value.entries.some((entry) => entry.id === id))?.key;
    }
  } finally {
    db.close();
  }

  // 公共批准先做 AI 脱敏（与私聊 /记忆 同意 <id> 公共 同语义）：改写输出重过机械过滤、
  // 强制结构同构才放行；模型或输出不合格一律 fail closed——不降级、不原样入库。
  // 模型与压缩抽取同源（memoryModel 链；脚本同用主模型，参照 compact-all 先例）。
  // 日志只带 id 与结果状态。放在开写会话之前：失败时不碰 fish.db。
  let preparation: MemoryApprovalPreparation | undefined;
  if (rawApproveId !== undefined && approveTrack === "公共" && pendingSelection) {
    const prompts = loadPrompts(PROMPT_ROOT);
    const original = pendingSelection.patch;
    const result = await publicizePatch(original, {
      template: prompts.memoryPublicize,
      complete: createPublicizeCompleter(),
    });
    if (result.status === "failed") {
      console.error(`[鱼缸] 记忆公共化脱敏 ${rawApproveId} failed：${result.reason}（fail closed，未写库；可重试或改批私有）`);
      process.exitCode = 1;
      return;
    }
    preparation = { selector: rawApproveId, expectedFingerprint: fingerprintPatch(original), approvedPatch: result.patch };
    console.log(`[鱼缸] 记忆公共化脱敏 ${rawApproveId} ok`);
  }

  const storage = await openNodeSqliteStorage(DB_PATH);
  const session: Session = createSession(storage);
  const context = BACKGROUND_CONTEXT;
  try {
    if (rawApproveId !== undefined) {
      let target: ReturnType<typeof approvePending> | { status: "no_origin" };
      try {
        target = persona === undefined
          ? { status: "missing" as const }
          : await session.commit(async (tx) => {
              const pendingDoc = await tx.doc(MemoryPendingDoc, persona, persona);
              const selection = findPendingSelection(pendingDoc.entries, rawApproveId);
              if (!selection) throw new MemoryApprovalAbort("missing");
              const originChatKey = selection.entry.originChatKey;
              if (approveTrack === "私有" && !originChatKey) return { status: "no_origin" as const };
              const targetKey = approveTrack === "私有" ? privateMemoryKeyOf(persona, originChatKey) : persona;
              const targetDoc = await tx.doc(approveTrack === "私有" ? MemoryPrivateDoc : MemoryDoc, targetKey, targetKey);
              // 公共化不写回 pending；最终事务重新解析并核对 fingerprint、失效目标后再 apply。
              const approval = approvePending(pendingDoc, rawApproveId, targetDoc, Date.now(), preparation);
              if (approval.status !== "ok") throw new MemoryApprovalAbort(approval.status);
              return approval;
            }, context);
      } catch (error) {
        if (error instanceof MemoryApprovalAbort) target = { status: error.status };
        else throw error;
      }
      if (target.status === "missing") {
        console.error(`没有这条待审：${rawApproveId}`);
        process.exitCode = 1;
      } else if (target.status === "no_origin") {
        console.error(`这条没有来源会话，落不了私有，显式加「公共」再试：${rawApproveId}`);
        process.exitCode = 1;
      } else if (target.status === "changed") {
        console.error(`待审在脱敏期间已变化，未写库，请重新查看后批准：${rawApproveId}`);
        process.exitCode = 1;
      } else if (target.status === "expire_mismatch" || target.status === "supersede_mismatch") {
        console.error(`失效目标不在${approveTrack}层或已失效，未写库并保留待审：${rawApproveId}`);
        process.exitCode = 1;
      } else {
        const where = approveTrack === "私有" ? `私有 ${privateMemoryKeyOf(persona!, target.originChatKey)}` : `公共 ${persona}`;
        console.log(`已批准 ${rawApproveId} 并入${approveTrack}记忆（${where}）：${target.digest}；剩余 ${target.remaining} 项`);
      }
      return;
    }

    // --reject <id|全部>：单条按 id 全局定位，全部扫掉每个人格的待审 doc
    const rejectId = rawRejectId === "全部" ? "all" : rawRejectId!;
    let removed = 0;
    const db2 = readDb();
    let personas: string[];
    try {
      personas = rejectId === "all"
        ? sessionDocs(db2, "fish.memory.pending", 1).map((doc) => doc.key)
        : [persona!].filter(Boolean);
    } finally {
      db2.close();
    }
    for (const key of personas) {
      removed += await session.commit(async (tx) => {
        const pendingDoc = await tx.doc(MemoryPendingDoc, key, key);
        return rejectPending(pendingDoc, rejectId);
      }, context);
    }
    if (removed === 0) {
      console.error(`没有这条待审：${rejectId}`);
      process.exitCode = 1;
    } else {
      console.log(`已拒绝 ${removed} 条待审`);
    }
  } finally {
    await session.close(context);
  }
}

/**
 * 真删除一条已入库记忆（--delete，`f-*` fact / `l-*` lore / `c-*` card）：与私聊 /记忆 删除
 * 同语义。先用只读连接在全部公共层与私有层 doc 里按全局唯一 id 定位（含人格书已删的残留 doc），再经
 * pi-durable 在同一 fish.db 上 commit 删除；日志只带 id 与所在 doc，不打印内容。
 */
async function runDelete(id: string): Promise<void> {
  const db = readDb();
  let target: { token: typeof MemoryDoc | typeof MemoryPrivateDoc; key: string } | undefined;
  try {
    for (const doc of sessionDocs(db, "fish.memory", 1) as { key: string; value: MemoryState }[]) {
      if (hasMemoryEntry(doc.value, id)) {
        target = { token: MemoryDoc, key: doc.key };
        break;
      }
    }
    if (!target) {
      for (const doc of sessionDocs(db, "fish.memory.private", 1) as { key: string; value: MemoryState }[]) {
        if (hasMemoryEntry(doc.value, id)) {
          target = { token: MemoryPrivateDoc, key: doc.key };
          break;
        }
      }
    }
  } finally {
    db.close();
  }

  if (!target) {
    console.error(`没有这条记忆：${id}`);
    process.exit(1);
  }
  const storage = await openNodeSqliteStorage(DB_PATH);
  const session: Session = createSession(storage);
  const context = BACKGROUND_CONTEXT;
  try {
    const removed = await session.commit(async (tx) => {
      const doc = await tx.doc(target!.token, target!.key, target!.key);
      return deleteMemoryEntryById(doc, id);
    }, context);
    if (removed) console.log(`[鱼缸] 记忆删除 ${id} ${target.key}`);
    else {
      console.error(`没有这条记忆：${id}`);
      process.exitCode = 1;
    }
  } finally {
    await session.close(context);
  }
}

// ---------------------------------------------------------------- 参数解析（纯函数，单测直接覆盖）

/** CLI 模式：只读视图（view / profiles / memories / pending / report / warm-vectors）与写库模式。 */
export type MemoryCliMode =
  | "view"
  | "profiles"
  | "memories"
  | "pending"
  | "report"
  | "warm-vectors"
  | "delete"
  | "delete-person"
  | "clear-profile"
  | "promote"
  | "promote-person"
  | "approve"
  | "reject";

export interface MemoryCliArgs {
  mode: MemoryCliMode;
  json: boolean;
  force: boolean;
  /** 作用域：true = 公共层（--public），false = 私有层（--chat）。 */
  public: boolean;
  persona?: string;
  chat?: string;
  days?: number;
  subject?: string;
  id?: string;
  field?: PersonProfileField;
  value?: string;
  track?: "公共" | "私有";
}

const MODE_FLAGS: Readonly<Record<string, MemoryCliMode>> = {
  "--profiles": "profiles",
  "--memories": "memories",
  "--pending": "pending",
  "--report": "report",
  "--warm-vectors": "warm-vectors",
  "--delete": "delete",
  "--delete-person": "delete-person",
  "--clear-profile": "clear-profile",
  "--promote": "promote",
  "--promote-person": "promote-person",
  "--approve": "approve",
  "--reject": "reject",
};

const WRITE_MODES: readonly MemoryCliMode[] = [
  "delete",
  "delete-person",
  "clear-profile",
  "promote",
  "promote-person",
  "approve",
  "reject",
];

const PROFILE_FIELDS: readonly PersonProfileField[] = ["names", "style", "catchphrases"];

/** 是否写库模式（写库必须先过活鱼护栏）。 */
function isWriteMode(mode: MemoryCliMode): boolean {
  return WRITE_MODES.includes(mode);
}

/**
 * 记忆 CLI 的参数矩阵（纯函数、零 I/O）：模式互斥、作用域必填、只读模式禁 --force，
 * 任何非法组合直接抛错（fail-closed），由 main 转成退出码 1。
 */
export function parseMemoryCliArgs(argv: readonly string[]): MemoryCliArgs {
  const args = [...argv];
  let json = false;
  let force = false;
  let publicFlag = false;
  let persona: string | undefined;
  let chat: string | undefined;
  let days: number | undefined;
  let subject: string | undefined;
  let id: string | undefined;
  let field: PersonProfileField | undefined;
  let value: string | undefined;
  let track: "公共" | "私有" | undefined;
  const modes: { flag: string; mode: MemoryCliMode }[] = [];

  const takeValue = (flag: string, index: number): string => {
    const token = args[index];
    if (token === undefined || token.startsWith("--")) throw new Error(`${flag} 需要取值`);
    return token;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--public") {
      publicFlag = true;
      continue;
    }
    if (arg === "--persona") {
      persona = takeValue(arg, ++i);
      continue;
    }
    if (arg === "--chat") {
      chat = takeValue(arg, ++i);
      continue;
    }
    if (arg === "--days") {
      const raw = takeValue(arg, ++i);
      const parsedDays = Number(raw);
      if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > MEMORY_REPORT_MAX_DAYS) {
        throw new Error(`--days 必须为 1–${MEMORY_REPORT_MAX_DAYS} 的整数，收到：${raw}`);
      }
      days = parsedDays;
      continue;
    }
    const mode = MODE_FLAGS[arg];
    if (mode === undefined) throw new Error(`未知参数：${arg}`);
    modes.push({ flag: arg, mode });
    if (mode === "delete" || mode === "promote" || mode === "approve" || mode === "reject") {
      id = takeValue(arg, ++i);
      if (mode === "approve") {
        const next = args[i + 1];
        if (next === "公共" || next === "私有") {
          track = next;
          i += 1;
        }
      }
      continue;
    }
    if (mode === "delete-person" || mode === "promote-person") {
      subject = takeValue(arg, ++i);
      continue;
    }
    if (mode === "clear-profile") {
      subject = takeValue(arg, ++i);
      const rawField = takeValue(arg, ++i);
      if (!PROFILE_FIELDS.includes(rawField as PersonProfileField)) {
        throw new Error(`--clear-profile 的字段必须是 style | catchphrases | names 之一，收到：${rawField}`);
      }
      field = rawField as PersonProfileField;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        value = next;
        i += 1;
      }
      continue;
    }
  }

  if (modes.length > 1) {
    throw new Error(`一次只能指定一个模式，收到：${modes.map((entry) => entry.flag).join("、")}`);
  }
  const mode: MemoryCliMode = modes[0]?.mode ?? "view";
  const flagOf = modes[0]?.flag ?? "";
  const write = isWriteMode(mode);

  if (days !== undefined && mode !== "report") throw new Error("--days 仅能配合 --report 使用");
  if (!write && force) throw new Error("--force 仅用于写库模式（当前是只读模式）");
  if (mode === "report" && (persona !== undefined || chat !== undefined || publicFlag)) {
    throw new Error("--report 是独立的只读报表模式，不与 --persona / --chat / --public 组合");
  }
  if (mode === "pending" && (persona !== undefined || chat !== undefined || publicFlag)) {
    throw new Error("--pending 不与 --persona / --chat / --public 组合");
  }
  if (mode === "view" && persona !== undefined && chat !== undefined) {
    throw new Error("--persona 与 --chat 二选一");
  }

  const scoped = mode === "delete-person" || mode === "clear-profile";
  if (scoped) {
    if (persona === undefined) throw new Error(`${flagOf} 必须显式指定 --persona <名>`);
    if (chat !== undefined && publicFlag) {
      throw new Error(`${flagOf} 的作用域二选一：--chat <chatKey> 与 --public 不能同时给`);
    }
    if (chat === undefined && !publicFlag) {
      throw new Error(`${flagOf} 必须指定作用域：--chat <chatKey>（私有层）或 --public（公共层）`);
    }
  } else if (mode === "promote-person") {
    if (persona === undefined) throw new Error("--promote-person 必须显式指定 --persona <名>");
    if (chat === undefined || publicFlag) {
      throw new Error("--promote-person 只能从私有层晋升，必须指定 --chat <chatKey>（不支持 --public）");
    }
  } else if (write) {
    if (persona !== undefined || chat !== undefined || publicFlag) {
      throw new Error(`${flagOf} 是独立的写操作，不与 --persona / --chat / --public 组合`);
    }
  } else if (publicFlag) {
    throw new Error("--public 仅用于 --delete-person / --clear-profile");
  }

  return {
    mode,
    json,
    force,
    public: scoped && publicFlag,
    ...(persona !== undefined ? { persona } : {}),
    ...(chat !== undefined ? { chat } : {}),
    ...(days !== undefined ? { days } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(track !== undefined ? { track } : {}),
  };
}

/** main 入口用：解析失败直接退出码 1（不打印堆栈）。 */
function parseMemoryCliArgsOrExit(argv: readonly string[]): MemoryCliArgs {
  try {
    return parseMemoryCliArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

// ---------------------------------------------------------------- 巡检 / 画像删除 / 晋升 / 向量预热

/** 公共化脱敏的单轮模型调用（懒加载模型配置；与压缩抽取同源用主模型）。 */
export interface PublicizeCompleterDeps {
  /** 仅供单测注入：读取主模型配置（缺省走 loadFishModels）。 */
  load?: () => ReturnType<typeof loadFishModels>["main"];
  /** 仅供单测注入：装配 Models 实例（缺省走 createFishModels）。 */
  create?: (config: ReturnType<typeof loadFishModels>["main"]) => Models;
}

/**
 * 公共化脱敏的单轮模型调用：必须把 publicizePatch 传下来的总超时信号（180 秒）透传给
 * streamSimple，否则模型调用可能无限挂起（F-b32e06b4f007）。
 */
export function createPublicizeCompleter(
  deps: PublicizeCompleterDeps = {},
): (prompt: string, signal?: AbortSignal) => Promise<string> {
  let mainConfig: ReturnType<typeof loadFishModels>["main"] | undefined;
  let modelInstance: Models | undefined;
  return async (prompt: string, signal?: AbortSignal): Promise<string> => {
    mainConfig ??= (deps.load ?? (() => loadFishModels().main))();
    modelInstance ??= (deps.create ?? createFishModels)(mainConfig);
    const model = modelInstance.getModel(mainConfig.providerId, mainConfig.modelId);
    if (!model) throw new Error(`model_not_found:${mainConfig.providerId}/${mainConfig.modelId}`);
    const message = await modelInstance
      .streamSimple(model, { messages: [{ role: "user", content: prompt }] }, signal ? { signal } : undefined)
      .result();
    return message.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
  };
}

/** 把 applyPatch 的新 state 写回 doc draft（people / lore / cards，丢弃废弃 feedback）。 */
function writeMemoryDraft(draft: MemoryState, next: MemoryState): void {
  draft.people = next.people;
  draft.lore = next.lore;
  draft.cards = next.cards;
  delete (draft as { feedback?: unknown }).feedback;
}

function peopleOf(state: MemoryState): MemoryPerson[] {
  return Object.values(state.people ?? {});
}

interface MemoryDocEntry {
  layer: "public" | "private";
  key: string;
  persona: string;
  chatKey?: string;
  state: MemoryState;
}

/** 只读连接读出公共层与私有层记忆 doc：公共层只按人格过滤，私有层按人格 + chatKey 过滤。 */
function collectMemoryDocs(db: DatabaseSync, filter: { persona?: string; chat?: string }): MemoryDocEntry[] {
  const docs: MemoryDocEntry[] = [];
  for (const doc of sessionDocs(db, "fish.memory", 1) as { key: string; value: MemoryState }[]) {
    if (filter.persona !== undefined && doc.key !== filter.persona) continue;
    docs.push({ layer: "public", key: doc.key, persona: doc.key, state: doc.value });
  }
  for (const doc of sessionDocs(db, "fish.memory.private", 1) as { key: string; value: MemoryState }[]) {
    const mark = doc.key.lastIndexOf("@");
    const persona = mark > 0 ? doc.key.slice(0, mark) : doc.key;
    const chatKey = mark > 0 ? doc.key.slice(mark + 1) : undefined;
    if (filter.persona !== undefined && persona !== filter.persona) continue;
    if (filter.chat !== undefined && chatKey !== filter.chat) continue;
    docs.push({ layer: "private", key: doc.key, persona, ...(chatKey !== undefined ? { chatKey } : {}), state: doc.value });
  }
  return docs;
}

/** 只读：人物画像盘点（--profiles）。 */
function runProfilesView(parsed: MemoryCliArgs): void {
  const db = readDb();
  try {
    const docs = collectMemoryDocs(db, { persona: parsed.persona, chat: parsed.chat });
    if (parsed.json) {
      console.log(
        JSON.stringify(
          docs.map((doc) => ({
            layer: doc.layer,
            key: doc.key,
            persona: doc.persona,
            ...(doc.chatKey !== undefined ? { chatKey: doc.chatKey } : {}),
            people: peopleOf(doc.state),
          })),
          null,
          2,
        ),
      );
      return;
    }
    if (docs.length === 0) {
      console.log("没有匹配的记忆 doc");
      return;
    }
    for (const doc of docs) {
      console.log(`[${doc.layer}] ${doc.key}（人物 ${peopleOf(doc.state).length}）`);
      for (const person of peopleOf(doc.state)) {
        const names = (person.names ?? []).length;
        const catchphrases = (person.catchphrases ?? []).length;
        const style = person.style === undefined ? "无" : "有";
        console.log(`  ${person.subject} names=${names} style=${style} catchphrases=${catchphrases} facts=${person.facts.length}`);
      }
    }
  } finally {
    db.close();
  }
}

/** 只读：记忆条目盘点（--memories）。 */
function runMemoriesView(parsed: MemoryCliArgs): void {
  const db = readDb();
  try {
    const docs = collectMemoryDocs(db, { persona: parsed.persona, chat: parsed.chat });
    if (parsed.json) {
      console.log(
        JSON.stringify(
          docs.map((doc) => ({
            layer: doc.layer,
            key: doc.key,
            persona: doc.persona,
            ...(doc.chatKey !== undefined ? { chatKey: doc.chatKey } : {}),
            facts: peopleOf(doc.state).flatMap((person) => person.facts),
            lore: doc.state.lore ?? [],
            cards: doc.state.cards ?? [],
          })),
          null,
          2,
        ),
      );
      return;
    }
    if (docs.length === 0) {
      console.log("没有匹配的记忆 doc");
      return;
    }
    for (const doc of docs) {
      const facts = peopleOf(doc.state).flatMap((person) => person.facts);
      console.log(`[${doc.layer}] ${doc.key}（facts ${facts.length} / lore ${(doc.state.lore ?? []).length} / cards ${(doc.state.cards ?? []).length}）`);
      for (const fact of facts) console.log(`  ${fact.id} ${fact.subject}`);
      for (const lore of doc.state.lore ?? []) console.log(`  ${lore.id} lore`);
      for (const card of doc.state.cards ?? []) console.log(`  ${card.id} card`);
    }
  } finally {
    db.close();
  }
}

/** 写事务内校验：私有源自脱敏前抽取后不得变化（源缺失或指纹不一致即整体回滚）。 */
export function assertPromotionSourceUnchanged(
  privDoc: MemoryState,
  selector: PromoteSelector,
  expectedFingerprint: string,
): void {
  const current = extractPrivatePromotionPatch(privDoc, selector);
  if (current === undefined || fingerprintPatch(current.patch) !== expectedFingerprint) {
    throw new PromoteAbort("source_changed");
  }
}

/** 读只读 DB 选出待预热的记忆 doc：--warm-vectors 必须尊重 --chat 作用域（F-29dddfa36e20）。 */
export function selectWarmVectorDocs(db: DatabaseSync, parsed: MemoryCliArgs): MemoryDocEntry[] {
  return collectMemoryDocs(db, { persona: parsed.persona, ...(parsed.chat !== undefined ? { chat: parsed.chat } : {}) });
}

/** 只读 DB + 写向量缓存：离线补齐私有与公有库向量（--warm-vectors）。 */
async function runWarmVectors(parsed: MemoryCliArgs): Promise<void> {
  const selection = (() => {
    try {
      return loadFishModels();
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  })();
  const embedding = selection.embedding;
  if (!embedding?.apiKey.trim()) {
    console.error("未配置 models.embedding，无法预热记忆向量");
    process.exit(1);
  }
  const embedder = createEmbeddingClient(embedding);
  const db = readDb();
  let docs: MemoryDocEntry[] = [];
  try {
    docs = selectWarmVectorDocs(db, parsed);
  } finally {
    db.close();
  }
  let warmed = 0;
  for (const doc of docs) {
    try {
      await readOrWarmMemoryVectors({ cachePath: MEMORY_VECTORS_PATH, state: doc.state, embedder, awaitWarm: true, timeoutMs: 120_000 });
      warmed += 1;
    } catch (err) {
      console.error(`[鱼缸] 记忆向量预热 ${doc.key} failed：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`[鱼缸] 记忆向量预热 ${warmed}/${docs.length} 个 doc（缓存 ${MEMORY_VECTORS_PATH}）`);
}

/** 晋升提交后立即预热公有库向量（fail-open：预热失败不影响已提交的搬迁）。 */
async function warmPublicVectors(state: MemoryState | undefined): Promise<void> {
  if (state === undefined) return;
  if ((state.lore ?? []).length === 0 && (state.cards ?? []).length === 0) return;
  try {
    const embedding = loadFishModels().embedding;
    if (!embedding?.apiKey.trim()) return;
    const embedder = createEmbeddingClient(embedding);
    await readOrWarmMemoryVectors({ cachePath: MEMORY_VECTORS_PATH, state, embedder, awaitWarm: true, timeoutMs: 120_000 });
  } catch {
    // fail-open：向量预热失败只影响召回新鲜度，不回滚已提交的晋升
  }
}

/** 写库：删除整份人物画像（--delete-person，作用域必填）。日志只带 subject 与 doc key。 */
async function runDeletePerson(parsed: MemoryCliArgs): Promise<void> {
  const subject = parsed.subject as string;
  const key = parsed.public ? memoryKeyOf(parsed.persona as string) : privateMemoryKeyOf(parsed.persona as string, parsed.chat as string);
  const token = parsed.public ? MemoryDoc : MemoryPrivateDoc;
  const storage = await openNodeSqliteStorage(DB_PATH);
  const session: Session = createSession(storage);
  try {
    const removed = await session.commit(async (tx) => {
      const doc = await tx.doc(token, key, key);
      return deletePersonProfile(doc, subject);
    }, BACKGROUND_CONTEXT);
    if (!removed) {
      console.error(`没有这个人物画像：${subject} ${key}`);
      process.exitCode = 1;
      return;
    }
    console.log(`[鱼缸] 记忆画像删除 ${subject} ${key}`);
  } finally {
    await session.close(BACKGROUND_CONTEXT);
  }
}

/** 写库：清理人物画像的单个字段（--clear-profile，作用域必填）。日志只带 subject / 字段 / doc key。 */
async function runClearProfile(parsed: MemoryCliArgs): Promise<void> {
  const subject = parsed.subject as string;
  const field = parsed.field as PersonProfileField;
  const key = parsed.public ? memoryKeyOf(parsed.persona as string) : privateMemoryKeyOf(parsed.persona as string, parsed.chat as string);
  const token = parsed.public ? MemoryDoc : MemoryPrivateDoc;
  const storage = await openNodeSqliteStorage(DB_PATH);
  const session: Session = createSession(storage);
  try {
    const changed = await session.commit(async (tx) => {
      const doc = await tx.doc(token, key, key);
      return clearPersonProfileField(doc, subject, field, parsed.value);
    }, BACKGROUND_CONTEXT);
    if (!changed) {
      console.error(`没有可清理的画像字段：${subject} ${field} ${key}`);
      process.exitCode = 1;
      return;
    }
    console.log(`[鱼缸] 记忆画像字段清理 ${subject} ${field} ${key}`);
  } finally {
    await session.close(BACKGROUND_CONTEXT);
  }
}

/** 晋升事务内的中止信号：私有源在脱敏期间已变化时整体回滚（零半搬迁）。 */
class PromoteAbort extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * 私有 → 公有的原子晋升（--promote <id> / --promote-person <subject>）：
 *   1. 只读定位私有 doc 并抽出 patch（保留原始 at）；
 *   2. fail-closed AI 脱敏（publicizePatch，失败绝不写库）；
 *   3. 同一事务内写公有 doc（applyPatch）并从私有源移除（removePromotedSource）——避免 AI 改写后
 *      在 mergeMemoryStates 里双份渲染；
 *   4. 提交后立即预热公有库向量（fail-open）。日志只带 label / doc key，不打印正文。
 */
async function runPromote(parsed: MemoryCliArgs): Promise<void> {
  const selector: PromoteSelector = parsed.mode === "promote-person"
    ? { kind: "person", subject: parsed.subject as string }
    : { kind: "entry", id: parsed.id as string };
  const wantedKey = parsed.mode === "promote-person"
    ? privateMemoryKeyOf(parsed.persona as string, parsed.chat as string)
    : undefined;

  const db = readDb();
  let found: { key: string; promotion: PrivatePromotion } | undefined;
  try {
    for (const doc of sessionDocs(db, "fish.memory.private", 1) as { key: string; value: MemoryState }[]) {
      if (wantedKey !== undefined && doc.key !== wantedKey) continue;
      const candidate = extractPrivatePromotionPatch(doc.value, selector);
      if (candidate === undefined) continue;
      found = { key: doc.key, promotion: candidate };
      break;
    }
  } finally {
    db.close();
  }
  const privKey = found?.key;
  const promotion = found?.promotion;
  if (privKey === undefined || promotion === undefined) {
    const label = parsed.mode === "promote-person" ? `person:${parsed.subject}` : String(parsed.id);
    console.error(`没有可晋升的私有记忆：${label}`);
    process.exitCode = 1;
    return;
  }
  const persona = privKey.slice(0, Math.max(privKey.lastIndexOf("@"), 0));

  const prompts = loadPrompts(PROMPT_ROOT);
  // 脱敏前先固定源指纹：事务内重抽不一致就整笔回滚（TOCTOU，F-55475b108ca1 / F-613c19d37d72）
  const expectedFingerprint = fingerprintPatch(promotion.patch);
  const result = await publicizePatch(promotion.patch, {
    template: prompts.memoryPublicize,
    complete: createPublicizeCompleter(),
  });
  if (result.status === "failed") {
    console.error(`[鱼缸] 记忆晋升脱敏 ${promotion.label} failed：${result.reason}（fail closed，未写库）`);
    process.exitCode = 1;
    return;
  }

  let nextPublic: MemoryState | undefined;
  const storage = await openNodeSqliteStorage(DB_PATH);
  const session: Session = createSession(storage);
  try {
    await session.commit(async (tx) => {
      const privDoc = await tx.doc(MemoryPrivateDoc, privKey, privKey);
      assertPromotionSourceUnchanged(privDoc, selector, expectedFingerprint);
      const pubDoc = await tx.doc(MemoryDoc, persona, persona);
      const next = applyPatch(pubDoc, result.patch, Date.now());
      writeMemoryDraft(pubDoc, next);
      if (!removePromotedSource(privDoc, selector)) throw new PromoteAbort("source_missing");
      nextPublic = next;
    }, BACKGROUND_CONTEXT);
  } catch (error) {
    if (error instanceof PromoteAbort) {
      console.error(`私有源在脱敏期间已变化，未写库：${promotion.label}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await session.close(BACKGROUND_CONTEXT);
  }

  await warmPublicVectors(nextPublic);
  console.log(`[鱼缸] 记忆晋升 ${promotion.label} → 公共 ${persona}（源 ${privKey} 已移除）`);
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  await main();
}
