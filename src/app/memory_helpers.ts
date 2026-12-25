import * as memPol from "../domain/memory_policy.ts";
import * as memRen from "../domain/memory_render.ts";
import type * as ext from "../domain/ports_ext.ts";

export interface MemoryTranscriptLine {
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  sender?: string;
}

export const docPrefix = (d: ext.MemoryDocKind): string =>
  d === "people" ? "f" : d === "lore" ? "l" : "c";

export const hex18 = (ms: number, n: number): string =>
  `${ms.toString(16).padStart(12, "0")}${n.toString(16).padStart(6, "0")}`.slice(-18);

export const matchPendingId = (it: ext.MemoryPendingItem, id: string): boolean =>
  memPol.parsePendingId(id)?.childIndex !== undefined
    ? it.id === id
    : it.id === id || it.parentId === id;

export const digestPendingBatch = (b: readonly ext.MemoryPendingItem[]): string => {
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
