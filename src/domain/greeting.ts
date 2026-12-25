import type { ClockPort } from "./ports.js";

export function normalizeName(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : "World";
}

export function formatGreeting(rawName: string, clock: ClockPort): string {
  const name = normalizeName(rawName);
  return `Hello, ${name}! (${clock.nowIso()})`;
}
