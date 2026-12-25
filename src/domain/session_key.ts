export type SessionKind = "group" | "private";

export interface SessionKey {
  kind: SessionKind;
  id: string;
  persona?: string;
  baseKey: string;
  fullKey: string;
}

const QQ_ID_RE = /^[1-9][0-9]{0,23}$/;
const SESSION_KEY_RE = /^qq:(group|private):([^#:\s]+)(?:#([^#:\s/\\]+))?$/;

export function isValidQqId(id: string): boolean {
  return QQ_ID_RE.test(id);
}

export function isValidPersonaTag(persona: string): boolean {
  return persona.length > 0 && !/[#:\s/\\]/.test(persona);
}

export function parseSessionKey(raw: string): SessionKey | null {
  if (raw.length === 0) return null;
  const match = SESSION_KEY_RE.exec(raw);
  if (!match) return null;

  const rawKind = match[1];
  const id = match[2];
  const persona = match[3];
  if ((rawKind !== "group" && rawKind !== "private") || !id || !isValidQqId(id)) {
    return null;
  }

  const baseKey = `qq:${rawKind}:${id}`;
  if (persona === undefined) {
    return { kind: rawKind, id, baseKey, fullKey: baseKey };
  }
  if (!isValidPersonaTag(persona)) {
    return null;
  }
  return { kind: rawKind, id, persona, baseKey, fullKey: `${baseKey}#${persona}` };
}

export function formatSessionKey(kind: SessionKind, id: string, persona?: string): string {
  if (!isValidQqId(id)) {
    throw new Error(`Invalid QQ id: ${id}`);
  }
  const baseKey = `qq:${kind}:${id}`;
  if (persona === undefined || persona === "") {
    return baseKey;
  }
  if (!isValidPersonaTag(persona)) {
    throw new Error(`Invalid persona tag: ${persona}`);
  }
  return `${baseKey}#${persona}`;
}
