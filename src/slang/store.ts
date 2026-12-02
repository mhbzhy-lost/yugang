import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  SLANG_VECTOR_VIEWS,
  type SlangEntry,
  type SlangEntryInput,
  type SlangKind,
  type SlangMissInput,
  type SlangMissRecord,
  type SlangMissStatus,
  type SlangSourceKind,
  type SlangStats,
  type SlangVectorView,
  type SlangVolatility,
} from "./types.ts";
import { isBroadSlangTag } from "./broad-tags.ts";

const DAY_MS = 86_400_000;
const EPHEMERAL_TTL_DAYS = 30;
const SEASONAL_TTL_DAYS = 180;
const MISS_RETENTION_DAYS = 30;
const PENDING_MISS_CAP = 200;
const MAX_FTS_QUERY_TOKENS = 64;

const TOKEN_SEGMENT_RE = /[a-z0-9]+|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

export function normalizeTerm(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function tokenizeForFts(text: string): string {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens: string[] = [];
  for (const match of normalized.matchAll(TOKEN_SEGMENT_RE)) {
    const seg = match[0];
    if (seg.charCodeAt(0) < 0x80) {
      tokens.push(seg);
      continue;
    }
    const chars = Array.from(seg);
    if (chars.length === 1) {
      tokens.push(chars[0]!);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.push(`${chars[i]!}${chars[i + 1]!}`);
      }
    }
  }
  return tokens.join(" ");
}

export function buildSafeFtsQuery(terms: readonly string[]): string | undefined {
  const unique = new Set<string>();
  for (const term of terms) {
    const tokenized = tokenizeForFts(term);
    if (!tokenized) continue;
    for (const tok of tokenized.split(" ")) {
      if (!tok) continue;
      unique.add(tok);
      if (unique.size >= MAX_FTS_QUERY_TOKENS) break;
    }
    if (unique.size >= MAX_FTS_QUERY_TOKENS) break;
  }
  if (unique.size === 0) return undefined;
  return Array.from(unique, (tok) => `"${tok.replace(/"/g, "")}"`).join(" OR ");
}

function decodeFloat32Blob(raw: unknown, expectedDim?: number): Float32Array {
  if (!(raw instanceof Uint8Array)) {
    throw new Error("entry_vectors.vec is not Uint8Array");
  }
  if (raw.byteLength === 0 || raw.byteLength % 4 !== 0) {
    throw new Error(`Invalid Float32Array BLOB byteLength: ${raw.byteLength}`);
  }
  const len = raw.byteLength / 4;
  if (expectedDim !== undefined && len !== expectedDim) {
    throw new Error(`Vector dim mismatch: expected ${expectedDim}, got ${len}`);
  }
  if (raw.byteOffset % 4 === 0) {
    return new Float32Array(raw.buffer, raw.byteOffset, len);
  }
  const aligned = new Uint8Array(raw.byteLength);
  aligned.set(raw);
  return new Float32Array(aligned.buffer, 0, len);
}

function encodeFloat32Blob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

interface EntryRow {
  id: string;
  canonical_name: string;
  kind: string;
  aliases_json: string;
  entities_json: string;
  associations_json: string;
  meaning: string;
  usage_hint: string;
  volatility: string;
  first_seen: string | null;
  confidence: number;
  source_kind: string;
  archived: number;
  hit_count: number;
  last_hit_at: number | null;
  created_at: number;
  updated_at: number;
}

interface MissRow {
  id: number;
  entities_json: string;
  clues_json: string;
  query: string;
  search_queries_json: string;
  snippets_json: string;
  status: string;
  created_at: number;
  processed_at: number | null;
}

function parseStringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
}

function rowToEntry(row: EntryRow): SlangEntry {
  return {
    id: row.id,
    canonicalName: row.canonical_name,
    kind: row.kind as SlangKind,
    aliases: parseStringArray(row.aliases_json),
    entities: parseStringArray(row.entities_json),
    associations: parseStringArray(row.associations_json),
    meaning: row.meaning,
    usageHint: row.usage_hint,
    volatility: row.volatility as SlangVolatility,
    firstSeen: row.first_seen,
    confidence: row.confidence,
    sourceKind: row.source_kind as SlangSourceKind,
    archived: row.archived !== 0,
    hitCount: row.hit_count,
    lastHitAt: row.last_hit_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMiss(row: MissRow): SlangMissRecord {
  return {
    id: row.id,
    entities: parseStringArray(row.entities_json),
    clues: parseStringArray(row.clues_json),
    query: row.query,
    searchQueries: parseStringArray(row.search_queries_json),
    snippets: parseStringArray(row.snippets_json),
    status: row.status as SlangMissStatus,
    createdAt: row.created_at,
    processedAt: row.processed_at,
  };
}

function buildFtsText(entry: SlangEntryInput): string {
  return [
    entry.canonicalName,
    ...entry.aliases,
    ...entry.entities,
    ...entry.associations,
    entry.meaning,
    entry.usageHint,
  ].join(" ");
}

function hasTextChanged(prev: SlangEntry, next: SlangEntryInput): boolean {
  if (prev.canonicalName !== next.canonicalName) return true;
  if (prev.kind !== next.kind) return true;
  if (prev.meaning !== next.meaning) return true;
  if (prev.usageHint !== next.usageHint) return true;
  if (JSON.stringify(prev.aliases) !== JSON.stringify(next.aliases)) return true;
  if (JSON.stringify(prev.entities) !== JSON.stringify(next.entities)) return true;
  if (JSON.stringify(prev.associations) !== JSON.stringify(next.associations)) return true;
  return false;
}

export class SlangStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private closed = false;
  private cachedVectorsRev = -1;
  private vectorCache = new Map<string, Partial<Record<SlangVectorView, Float32Array>>>();
  private canonicalIndex = new Map<string, string>();
  private termIndex = new Map<string, Set<string>>();

  constructor(dbPath: string, options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
    if (dbPath !== ":memory:" && !dbPath.startsWith("file::memory:")) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      this.initSchema();
      this.reloadVectors();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close failure while propagating init error
      }
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        canonical_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        aliases_json TEXT NOT NULL,
        entities_json TEXT NOT NULL,
        associations_json TEXT NOT NULL,
        meaning TEXT NOT NULL,
        usage_hint TEXT NOT NULL,
        volatility TEXT NOT NULL,
        first_seen TEXT,
        confidence REAL NOT NULL,
        source_kind TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_hit_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entries_active_name ON entries(archived, canonical_name);

      CREATE TABLE IF NOT EXISTS entry_vectors (
        entry_id TEXT NOT NULL,
        view TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vec BLOB NOT NULL,
        PRIMARY KEY (entry_id, view)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        entry_id UNINDEXED,
        tokens
      );

      CREATE TABLE IF NOT EXISTS entry_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        saved_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entry_history_entry_id ON entry_history(entry_id, id DESC);

      CREATE TABLE IF NOT EXISTS entry_edges (
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (src_id, dst_id, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_entry_edges_src ON entry_edges(src_id, weight DESC, dst_id ASC);

      CREATE TABLE IF NOT EXISTS miss_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entities_json TEXT NOT NULL,
        clues_json TEXT NOT NULL,
        query TEXT NOT NULL,
        search_queries_json TEXT NOT NULL,
        snippets_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        processed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_miss_log_status_created ON miss_log(status, created_at, id);

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1');
      INSERT OR IGNORE INTO meta (key, value) VALUES ('vectors_rev', '0');
    `);
  }

  private withWriteTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private readVectorsRev(): number {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = 'vectors_rev'")
      .get() as { value: string } | undefined;
    if (!row) return 0;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private bumpVectorsRev(): number {
    const nextRev = this.readVectorsRev() + 1;
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('vectors_rev', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(String(nextRev));
    return nextRev;
  }

  private ensureCacheFresh(): void {
    const rev = this.readVectorsRev();
    if (rev !== this.cachedVectorsRev) {
      this.reloadVectors();
    }
  }

  private replaceFtsRow(entryId: string, entry: SlangEntryInput): void {
    this.db.prepare("DELETE FROM entries_fts WHERE entry_id = ?").run(entryId);
    const tokens = tokenizeForFts(buildFtsText(entry));
    if (tokens) {
      this.db.prepare("INSERT INTO entries_fts (entry_id, tokens) VALUES (?, ?)").run(entryId, tokens);
    }
  }

  private writeEntryVectors(
    entryId: string,
    vectors: Partial<Record<SlangVectorView, Float32Array>>,
  ): void {
    this.db.prepare("DELETE FROM entry_vectors WHERE entry_id = ?").run(entryId);
    const insertVec = this.db.prepare(
      "INSERT INTO entry_vectors (entry_id, view, dim, vec) VALUES (?, ?, ?, ?)",
    );
    for (const view of SLANG_VECTOR_VIEWS) {
      const vec = vectors[view];
      if (!vec || vec.length === 0) continue;
      insertVec.run(entryId, view, vec.length, encodeFloat32Blob(vec));
    }
  }

  upsertEntry(
    entry: SlangEntryInput,
    vectors?: Partial<Record<SlangVectorView, Float32Array>>,
    reason = "upsert",
  ): SlangEntry {
    const now = this.now();
    this.withWriteTx(() => {
      const existingRow = this.db
        .prepare("SELECT * FROM entries WHERE id = ?")
        .get(entry.id) as EntryRow | undefined;

      if (existingRow) {
        const prev = rowToEntry(existingRow);
        this.db
          .prepare(
            "INSERT INTO entry_history (entry_id, snapshot_json, reason, saved_at) VALUES (?, ?, ?, ?)",
          )
          .run(entry.id, JSON.stringify(prev), reason, now);

        const nextCreatedAt = prev.archived ? now : prev.createdAt;
        const nextLastHitAt = prev.archived ? null : prev.lastHitAt;

        this.db
          .prepare(
            `UPDATE entries SET
              canonical_name = ?,
              kind = ?,
              aliases_json = ?,
              entities_json = ?,
              associations_json = ?,
              meaning = ?,
              usage_hint = ?,
              volatility = ?,
              first_seen = ?,
              confidence = ?,
              source_kind = ?,
              archived = 0,
              last_hit_at = ?,
              created_at = ?,
              updated_at = ?
            WHERE id = ?`,
          )
          .run(
            entry.canonicalName,
            entry.kind,
            JSON.stringify(entry.aliases),
            JSON.stringify(entry.entities),
            JSON.stringify(entry.associations),
            entry.meaning,
            entry.usageHint,
            entry.volatility,
            entry.firstSeen ?? null,
            entry.confidence,
            entry.sourceKind,
            nextLastHitAt,
            nextCreatedAt,
            now,
            entry.id,
          );

        if (vectors !== undefined) {
          this.writeEntryVectors(entry.id, vectors);
        } else if (hasTextChanged(prev, entry)) {
          this.db.prepare("DELETE FROM entry_vectors WHERE entry_id = ?").run(entry.id);
        }
      } else {
        this.db
          .prepare(
            `INSERT INTO entries (
              id, canonical_name, kind, aliases_json, entities_json, associations_json,
              meaning, usage_hint, volatility, first_seen, confidence, source_kind,
              archived, hit_count, last_hit_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)`,
          )
          .run(
            entry.id,
            entry.canonicalName,
            entry.kind,
            JSON.stringify(entry.aliases),
            JSON.stringify(entry.entities),
            JSON.stringify(entry.associations),
            entry.meaning,
            entry.usageHint,
            entry.volatility,
            entry.firstSeen ?? null,
            entry.confidence,
            entry.sourceKind,
            now,
            now,
          );

        if (vectors !== undefined) {
          this.writeEntryVectors(entry.id, vectors);
        }
      }

      this.replaceFtsRow(entry.id, entry);
      this.bumpVectorsRev();
    });

    this.reloadVectors();
    return this.getEntry(entry.id)!;
  }

  getEntry(id: string): SlangEntry | undefined {
    const row = this.db.prepare("SELECT * FROM entries WHERE id = ?").get(id) as EntryRow | undefined;
    return row ? rowToEntry(row) : undefined;
  }

  private getActiveEntriesByIds(ids: readonly string[]): SlangEntry[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM entries WHERE archived = 0 AND id IN (${placeholders})`)
      .all(...(ids as SQLInputValue[])) as unknown as EntryRow[];
    const byId = new Map(rows.map((r) => [r.id, rowToEntry(r)]));
    const ordered: SlangEntry[] = [];
    for (const id of ids) {
      const entry = byId.get(id);
      if (entry) ordered.push(entry);
    }
    return ordered;
  }

  findByCanonicalName(name: string): SlangEntry | undefined {
    const norm = normalizeTerm(name);
    if (!norm) return undefined;
    this.ensureCacheFresh();
    const id = this.canonicalIndex.get(norm);
    if (!id) return undefined;
    const row = this.db
      .prepare("SELECT * FROM entries WHERE id = ? AND archived = 0")
      .get(id) as EntryRow | undefined;
    return row ? rowToEntry(row) : undefined;
  }

  findByEntityOrAlias(normalizedTerms: readonly string[]): SlangEntry[] {
    if (normalizedTerms.length === 0) return [];
    this.ensureCacheFresh();
    const matchedIds = new Set<string>();
    for (const rawTerm of normalizedTerms) {
      const norm = normalizeTerm(rawTerm);
      if (!norm) continue;
      const ids = this.termIndex.get(norm);
      if (!ids) continue;
      for (const id of ids) matchedIds.add(id);
    }
    return this.getActiveEntriesByIds(Array.from(matchedIds));
  }

  searchFts(terms: readonly string[], limit = 20): { entryId: string; rank: number }[] {
    if (limit <= 0) return [];
    const safeQuery = buildSafeFtsQuery(terms);
    if (!safeQuery) return [];
    const rows = this.db
      .prepare(
        `SELECT f.entry_id AS entry_id, bm25(entries_fts) AS rank
         FROM entries_fts f
         JOIN entries e ON e.id = f.entry_id
         WHERE entries_fts MATCH ? AND e.archived = 0
         ORDER BY rank ASC, f.entry_id ASC
         LIMIT ?`,
      )
      .all(safeQuery, limit) as unknown as { entry_id: string; rank: number }[];
    return rows.map((r) => ({ entryId: r.entry_id, rank: r.rank }));
  }

  searchVectors(
    queryVec: Float32Array,
    limit = 20,
    options?: { views?: readonly SlangVectorView[] },
  ): { entryId: string; score: number; bestView: SlangVectorView }[] {
    if (limit <= 0 || queryVec.length === 0) return [];
    this.ensureCacheFresh();
    const allowedViews =
      options?.views && options.views.length > 0 ? options.views : SLANG_VECTOR_VIEWS;

    const results: { entryId: string; score: number; bestView: SlangVectorView }[] = [];
    for (const [entryId, views] of this.vectorCache) {
      let bestScore = -Infinity;
      let bestView: SlangVectorView | undefined;
      for (const view of allowedViews) {
        const vec = views[view];
        if (!vec || vec.length !== queryVec.length) continue;
        const score = cosineSimilarity(queryVec, vec);
        if (score > bestScore) {
          bestScore = score;
          bestView = view;
        }
      }
      if (bestView !== undefined) {
        results.push({ entryId, score: bestScore, bestView });
      }
    }

    results.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.entryId.localeCompare(b.entryId)));
    return results.slice(0, limit);
  }

  scoreEntryView(
    entryId: string,
    view: SlangVectorView,
    queryVec: Float32Array,
  ): number | undefined {
    if (queryVec.length === 0) return undefined;
    this.ensureCacheFresh();
    const vec = this.vectorCache.get(entryId)?.[view];
    if (!vec || vec.length !== queryVec.length) return undefined;
    return cosineSimilarity(queryVec, vec);
  }

  /** 该活跃词条是否已有任意三视图向量（wiki 批量导入断点续传用）。 */
  hasVectors(entryId: string): boolean {
    this.ensureCacheFresh();
    const views = this.vectorCache.get(entryId);
    if (!views) return false;
    return SLANG_VECTOR_VIEWS.some((view) => (views[view]?.length ?? 0) > 0);
  }

  listActiveEntries(): SlangEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM entries WHERE archived = 0 ORDER BY updated_at DESC, id ASC")
      .all() as unknown as EntryRow[];
    return rows.map(rowToEntry);
  }

  /**
   * 重建轻量 1 跳关联词条边（entry_edges，kind = "related"，双向对称）：
   *   - 显式相关条目（meaning 内 `相关条目：A、B`）weight = 1.0；
   *   - entities 命中目标词面 weight = 0.85，associations 命中 weight = 0.7；
   *   - 目标锚点 = 归一化 canonicalName 精确命中优先，否则低歧义 alias（映射活跃词条数 <= 3）；
   *   - 泛化 tag 与长度 < 2 的词不建边，忽略自环，同一 (src, dst) 保留最大 weight。
   * 纯内存遍历活跃词条后在单次写事务中清空重建，不影响 entries / 向量 / 历史。
   */
  rebuildEdges(): { edges: number; entriesWithEdges: number } {
    const entries = this.listActiveEntries();
    const surfaceTargets = new Map<string, Set<string>>();
    const canonicalTargets = new Map<string, Set<string>>();
    const addTarget = (map: Map<string, Set<string>>, norm: string, id: string): void => {
      let set = map.get(norm);
      if (!set) {
        set = new Set<string>();
        map.set(norm, set);
      }
      set.add(id);
    };

    for (const entry of entries) {
      const canonNorm = normalizeTerm(entry.canonicalName);
      if (canonNorm) {
        addTarget(surfaceTargets, canonNorm, entry.id);
        addTarget(canonicalTargets, canonNorm, entry.id);
      }
      for (const alias of entry.aliases) {
        if (isBroadSlangTag(alias)) continue;
        const norm = normalizeTerm(alias);
        if (!norm || [...norm].length < 2) continue;
        addTarget(surfaceTargets, norm, entry.id);
      }
    }

    const emptyTargets: ReadonlySet<string> = new Set();
    const resolveTargets = (raw: string): ReadonlySet<string> => {
      const norm = normalizeTerm(raw);
      if (!norm) return emptyTargets;
      const exact = canonicalTargets.get(norm);
      if (exact && exact.size > 0) return exact;
      const surface = surfaceTargets.get(norm);
      if (surface && surface.size <= 3) return surface;
      return emptyTargets;
    };

    const edges = new Map<string, Map<string, number>>();
    const addEdge = (src: string, dst: string, weight: number): void => {
      if (src === dst) return;
      for (const [from, to] of [
        [src, dst],
        [dst, src],
      ] as const) {
        let dsts = edges.get(from);
        if (!dsts) {
          dsts = new Map<string, number>();
          edges.set(from, dsts);
        }
        if ((dsts.get(to) ?? -Infinity) < weight) dsts.set(to, weight);
      }
    };

    for (const entry of entries) {
      const explicit = /相关条目[：:]([^；;。\n]+)/.exec(entry.meaning);
      if (explicit) {
        for (const rawName of explicit[1]!.split(/[、，,\/]/)) {
          const name = rawName.trim();
          if (!name) continue;
          for (const dst of resolveTargets(name)) addEdge(entry.id, dst, 1.0);
        }
      }
      const structured: [readonly string[], number][] = [
        [entry.entities, 0.85],
        [entry.associations, 0.7],
      ];
      for (const [terms, weight] of structured) {
        for (const term of terms) {
          if (isBroadSlangTag(term)) continue;
          const norm = normalizeTerm(term);
          if (!norm || [...norm].length < 2) continue;
          for (const dst of resolveTargets(norm)) addEdge(entry.id, dst, weight);
        }
      }
    }

    return this.withWriteTx(() => {
      this.db.exec("DELETE FROM entry_edges");
      const insert = this.db.prepare(
        "INSERT INTO entry_edges (src_id, dst_id, kind, weight) VALUES (?, ?, 'related', ?)",
      );
      let edgeCount = 0;
      for (const [src, dsts] of edges) {
        for (const [dst, weight] of dsts) {
          insert.run(src, dst, weight);
          edgeCount += 1;
        }
      }
      return { edges: edgeCount, entriesWithEdges: edges.size };
    });
  }

  /** 从若干命中词条出发做 1 跳关联扩展：同一 dst 取最大 weight，按 weight/confidence/词面排序。 */
  getRelatedEntries(
    entryIds: readonly string[],
    options?: { limit?: number; excludeIds?: ReadonlySet<string> },
  ): { id: string; canonicalName: string; weight: number }[] {
    if (entryIds.length === 0) return [];
    const limit = options?.limit ?? 5;
    if (limit <= 0) return [];
    const exclude = options?.excludeIds ? Array.from(options.excludeIds) : [];
    const srcPlaceholders = entryIds.map(() => "?").join(", ");
    const excludeClause =
      exclude.length > 0 ? `AND edge.dst_id NOT IN (${exclude.map(() => "?").join(", ")})` : "";
    const rows = this.db
      .prepare(
        `SELECT edge.dst_id AS id, e.canonical_name AS canonical_name, MAX(edge.weight) AS weight
         FROM entry_edges edge
         JOIN entries e ON e.id = edge.dst_id
         WHERE edge.src_id IN (${srcPlaceholders}) AND e.archived = 0 ${excludeClause}
         GROUP BY edge.dst_id, e.canonical_name, e.confidence
         ORDER BY weight DESC, e.confidence DESC, e.canonical_name ASC
         LIMIT ?`,
      )
      .all(...(entryIds as SQLInputValue[]), ...(exclude as SQLInputValue[]), limit) as unknown as {
      id: string;
      canonical_name: string;
      weight: number;
    }[];
    return rows.map((r) => ({ id: r.id, canonicalName: r.canonical_name, weight: r.weight }));
  }

  /** 边数最多的活跃枢纽词条（--rebuild-edges 运维样例输出用）。 */
  topEdgeHubs(limit = 10): { id: string; canonicalName: string; edgeCount: number }[] {
    if (limit <= 0) return [];
    const rows = this.db
      .prepare(
        `SELECT edge.src_id AS id, e.canonical_name AS canonical_name, COUNT(*) AS edge_count
         FROM entry_edges edge
         JOIN entries e ON e.id = edge.src_id
         WHERE e.archived = 0
         GROUP BY edge.src_id, e.canonical_name
         ORDER BY edge_count DESC, e.canonical_name ASC
         LIMIT ?`,
      )
      .all(limit) as unknown as { id: string; canonical_name: string; edge_count: number }[];
    return rows.map((r) => ({ id: r.id, canonicalName: r.canonical_name, edgeCount: r.edge_count }));
  }

  recordHit(entryId: string, atMs?: number): void {
    const ts = atMs ?? this.now();
    this.db
      .prepare("UPDATE entries SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?")
      .run(ts, entryId);
  }

  archiveStale(nowMs?: number): { archivedIds: string[]; purgedMisses: number } {
    const now = nowMs ?? this.now();
    const ephemeralCutoff = now - EPHEMERAL_TTL_DAYS * DAY_MS;
    const seasonalCutoff = now - SEASONAL_TTL_DAYS * DAY_MS;
    const missPurgeCutoff = now - MISS_RETENTION_DAYS * DAY_MS;

    const result = this.withWriteTx(() => {
      const candidates = this.db
        .prepare(
          `SELECT id FROM entries
           WHERE archived = 0
             AND source_kind != 'seed'
             AND (
               (volatility = 'ephemeral' AND COALESCE(last_hit_at, created_at) < ?)
               OR (volatility = 'seasonal' AND COALESCE(last_hit_at, created_at) < ?)
             )
           ORDER BY id ASC`,
        )
        .all(ephemeralCutoff, seasonalCutoff) as unknown as { id: string }[];

      const archivedIds = candidates.map((c) => c.id);
      if (archivedIds.length > 0) {
        const placeholders = archivedIds.map(() => "?").join(", ");
        this.db
          .prepare(`UPDATE entries SET archived = 1, updated_at = ? WHERE id IN (${placeholders})`)
          .run(now, ...(archivedIds as SQLInputValue[]));
      }

      const purgeRes = this.db
        .prepare(
          "DELETE FROM miss_log WHERE status IN ('ingested', 'ignored') AND COALESCE(processed_at, created_at) < ?",
        )
        .run(missPurgeCutoff);

      this.bumpVectorsRev();
      return {
        archivedIds,
        purgedMisses: Number(purgeRes.changes),
      };
    });

    this.reloadVectors();
    return result;
  }

  rollbackEntry(
    entryId: string,
    vectors?: Partial<Record<SlangVectorView, Float32Array>>,
  ): SlangEntry | undefined {
    const now = this.now();
    const rolled = this.withWriteTx(() => {
      const historyRow = this.db
        .prepare("SELECT id, snapshot_json FROM entry_history WHERE entry_id = ? ORDER BY id DESC LIMIT 1")
        .get(entryId) as { id: number; snapshot_json: string } | undefined;

      if (!historyRow) return false;

      const prev = JSON.parse(historyRow.snapshot_json) as SlangEntry;
      this.db.prepare("DELETE FROM entry_history WHERE id = ?").run(historyRow.id);

      this.db
        .prepare(
          `UPDATE entries SET
            canonical_name = ?,
            kind = ?,
            aliases_json = ?,
            entities_json = ?,
            associations_json = ?,
            meaning = ?,
            usage_hint = ?,
            volatility = ?,
            first_seen = ?,
            confidence = ?,
            source_kind = ?,
            archived = ?,
            hit_count = ?,
            last_hit_at = ?,
            created_at = ?,
            updated_at = ?
          WHERE id = ?`,
        )
        .run(
          prev.canonicalName,
          prev.kind,
          JSON.stringify(prev.aliases),
          JSON.stringify(prev.entities),
          JSON.stringify(prev.associations),
          prev.meaning,
          prev.usageHint,
          prev.volatility,
          prev.firstSeen ?? null,
          prev.confidence,
          prev.sourceKind,
          prev.archived ? 1 : 0,
          prev.hitCount,
          prev.lastHitAt ?? null,
          prev.createdAt,
          now,
          entryId,
        );

      this.replaceFtsRow(entryId, prev);
      if (vectors !== undefined) {
        this.writeEntryVectors(entryId, vectors);
      } else {
        this.db.prepare("DELETE FROM entry_vectors WHERE entry_id = ?").run(entryId);
      }

      this.bumpVectorsRev();
      return true;
    });

    if (!rolled) return undefined;
    this.reloadVectors();
    return this.getEntry(entryId);
  }

  appendMissLog(record: SlangMissInput): number {
    const now = this.now();
    return this.withWriteTx(() => {
      const insertRes = this.db
        .prepare(
          `INSERT INTO miss_log (
            entities_json, clues_json, query, search_queries_json, snippets_json,
            status, created_at, processed_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)`,
        )
        .run(
          JSON.stringify(record.entities),
          JSON.stringify(record.clues),
          record.query,
          JSON.stringify(record.searchQueries),
          JSON.stringify(record.snippets),
          now,
        );

      this.db
        .prepare(
          `DELETE FROM miss_log
           WHERE status = 'pending'
             AND id NOT IN (
               SELECT id FROM miss_log
               WHERE status = 'pending'
               ORDER BY created_at DESC, id DESC
               LIMIT ?
             )`,
        )
        .run(PENDING_MISS_CAP);

      return Number(insertRes.lastInsertRowid);
    });
  }

  listPendingMisses(limit: number): SlangMissRecord[] {
    if (limit <= 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM miss_log
         WHERE status = 'pending'
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as MissRow[];
    rows.reverse();
    return rows.map(rowToMiss);
  }

  markMissStatus(id: number, status: Exclude<SlangMissStatus, "pending">, processedAt?: number): void {
    const ts = processedAt ?? this.now();
    this.db
      .prepare("UPDATE miss_log SET status = ?, processed_at = ? WHERE id = ?")
      .run(status, ts, id);
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : undefined;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  stats(): SlangStats {
    const entryCounts = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN archived = 0 THEN 1 ELSE 0 END), 0) AS active,
           COALESCE(SUM(CASE WHEN archived != 0 THEN 1 ELSE 0 END), 0) AS archived
         FROM entries`,
      )
      .get() as { total: number; active: number; archived: number };

    const vectorCounts = this.db
      .prepare(
        `SELECT
           COUNT(DISTINCT v.entry_id) AS vectorized_entries,
           COUNT(*) AS vector_count
         FROM entry_vectors v
         JOIN entries e ON e.id = v.entry_id
         WHERE e.archived = 0`,
      )
      .get() as { vectorized_entries: number; vector_count: number };

    const missRows = this.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM miss_log GROUP BY status")
      .all() as unknown as { status: string; cnt: number }[];
    const missCounts: Record<string, number> = {};
    for (const r of missRows) missCounts[r.status] = r.cnt;

    const topHitRows = this.db
      .prepare(
        `SELECT id, canonical_name, hit_count, last_hit_at
         FROM entries
         WHERE archived = 0 AND hit_count > 0
         ORDER BY hit_count DESC, last_hit_at DESC, id ASC
         LIMIT 10`,
      )
      .all() as unknown as {
      id: string;
      canonical_name: string;
      hit_count: number;
      last_hit_at: number | null;
    }[];

    const edgeCountRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM entry_edges")
      .get() as { cnt: number };

    const embeddingModel = this.getMeta("embedding_model");
    const embeddingDimRaw = this.getMeta("embedding_dim");
    const lastSyncAtRaw = this.getMeta("last_sync_at");
    const embeddingDim = embeddingDimRaw !== undefined ? Number(embeddingDimRaw) : undefined;
    const lastSyncAt = lastSyncAtRaw !== undefined ? Number(lastSyncAtRaw) : undefined;

    return {
      totalEntries: entryCounts.total,
      activeEntries: entryCounts.active,
      archivedEntries: entryCounts.archived,
      vectorizedEntries: vectorCounts.vectorized_entries,
      vectorCount: vectorCounts.vector_count,
      pendingMisses: missCounts.pending ?? 0,
      ingestedMisses: missCounts.ingested ?? 0,
      ignoredMisses: missCounts.ignored ?? 0,
      vectorsRev: this.readVectorsRev(),
      edgeCount: edgeCountRow.cnt,
      ...(embeddingModel !== undefined ? { embeddingModel } : {}),
      ...(embeddingDim !== undefined && Number.isFinite(embeddingDim) ? { embeddingDim } : {}),
      ...(lastSyncAt !== undefined && Number.isFinite(lastSyncAt) ? { lastSyncAt } : {}),
      topHits: topHitRows.map((r) => ({
        id: r.id,
        canonicalName: r.canonical_name,
        hitCount: r.hit_count,
        lastHitAt: r.last_hit_at,
      })),
    };
  }

  reloadVectors(): void {
    const rev = this.readVectorsRev();
    const nextVectors = new Map<string, Partial<Record<SlangVectorView, Float32Array>>>();
    const nextCanonical = new Map<string, string>();
    const nextTerms = new Map<string, Set<string>>();

    const activeRows = this.db
      .prepare(
        `SELECT id, canonical_name, aliases_json, entities_json
         FROM entries
         WHERE archived = 0
         ORDER BY CASE WHEN source_kind = 'seed' THEN 0 ELSE 1 END, updated_at DESC, id ASC`,
      )
      .all() as unknown as {
      id: string;
      canonical_name: string;
      aliases_json: string;
      entities_json: string;
    }[];

    const indexTerm = (raw: string, entryId: string): void => {
      const norm = normalizeTerm(raw);
      if (!norm) return;
      let set = nextTerms.get(norm);
      if (!set) {
        set = new Set<string>();
        nextTerms.set(norm, set);
      }
      set.add(entryId);
    };

    for (const row of activeRows) {
      const canonNorm = normalizeTerm(row.canonical_name);
      if (canonNorm && !nextCanonical.has(canonNorm)) {
        nextCanonical.set(canonNorm, row.id);
      }
      indexTerm(row.canonical_name, row.id);
      for (const alias of parseStringArray(row.aliases_json)) indexTerm(alias, row.id);
      for (const entity of parseStringArray(row.entities_json)) indexTerm(entity, row.id);
    }

    const vectorRows = this.db
      .prepare(
        `SELECT v.entry_id, v.view, v.dim, v.vec
         FROM entry_vectors v
         JOIN entries e ON e.id = v.entry_id
         WHERE e.archived = 0`,
      )
      .all() as unknown as {
      entry_id: string;
      view: string;
      dim: number;
      vec: unknown;
    }[];

    for (const row of vectorRows) {
      if (!SLANG_VECTOR_VIEWS.includes(row.view as SlangVectorView)) continue;
      const view = row.view as SlangVectorView;
      const decoded = decodeFloat32Blob(row.vec, row.dim);
      let entryVectors = nextVectors.get(row.entry_id);
      if (!entryVectors) {
        entryVectors = {};
        nextVectors.set(row.entry_id, entryVectors);
      }
      entryVectors[view] = decoded;
    }

    this.vectorCache = nextVectors;
    this.canonicalIndex = nextCanonical;
    this.termIndex = nextTerms;
    this.cachedVectorsRev = rev;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
