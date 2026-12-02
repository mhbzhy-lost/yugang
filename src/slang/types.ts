export type SlangKind = "slang" | "entity_trope" | "template" | "event";

export type SlangVolatility = "evergreen" | "seasonal" | "ephemeral";

export type SlangSourceKind = "seed" | "wiki" | "hotlist" | "web_feedback" | "manual";

export type SlangVectorView = "entity_alias" | "association" | "meaning";

export const SLANG_VECTOR_VIEWS: readonly SlangVectorView[] = [
  "entity_alias",
  "association",
  "meaning",
];

export interface SlangEntryInput {
  id: string;
  canonicalName: string;
  kind: SlangKind;
  aliases: string[];
  entities: string[];
  associations: string[];
  meaning: string;
  usageHint: string;
  volatility: SlangVolatility;
  firstSeen?: string | null;
  confidence: number;
  sourceKind: SlangSourceKind;
}

export interface SlangEntry extends SlangEntryInput {
  firstSeen: string | null;
  archived: boolean;
  hitCount: number;
  lastHitAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type SlangMissStatus = "pending" | "ingested" | "ignored";

export interface SlangMissInput {
  entities: string[];
  clues: string[];
  query: string;
  searchQueries: string[];
  snippets: string[];
}

export interface SlangMissRecord extends SlangMissInput {
  id: number;
  status: SlangMissStatus;
  createdAt: number;
  processedAt: number | null;
}

export interface SlangQueryInput {
  entities?: string[];
  clues?: string[];
  query?: string;
  limit?: number;
}

export type SlangMatchLevel = "high" | "medium" | "low" | "none";

export interface SlangHit {
  entry: SlangEntry;
  score: number;
  entityMatched: boolean;
  bridgeMatched: boolean;
  matchedAssociations: string[];
  sources: ("entity" | "association" | "fts" | "vector")[];
}

export interface SlangLookupResult {
  hits: SlangHit[];
  matchLevel: SlangMatchLevel;
  bridgeMatched: boolean;
  suggestedSearchQueries: string[];
  degraded: boolean;
  degradedReason?: string;
  /** 命中词条的 1 跳关联词条名（entry_edges，已排除命中自身，最多 5 个）。 */
  relatedEntries?: string[];
}

export interface SlangStats {
  totalEntries: number;
  activeEntries: number;
  archivedEntries: number;
  vectorizedEntries: number;
  vectorCount: number;
  pendingMisses: number;
  ingestedMisses: number;
  ignoredMisses: number;
  vectorsRev: number;
  edgeCount?: number;
  embeddingModel?: string;
  embeddingDim?: number;
  lastSyncAt?: number;
  topHits: {
    id: string;
    canonicalName: string;
    hitCount: number;
    lastHitAt: number | null;
  }[];
}
