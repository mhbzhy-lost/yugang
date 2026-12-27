export const SYSTEM_REMINDER_OPEN = "<system-reminder>";
export const SYSTEM_REMINDER_CLOSE = "</system-reminder>";

export interface SystemReminderAttrs {
  readonly kind?: "round" | "style";
  readonly id?: string;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Wraps host control lines into a single `<system-reminder>` block (no blank lines inside). Empty input yields "". */
export function wrapSystemReminder(body: string | readonly string[], attrs?: SystemReminderAttrs): string {
  const rawLines = typeof body === "string" ? body.split(/\r?\n/) : body;
  const lines = rawLines
    .flatMap((item) => item.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  const attrParts: string[] = [];
  if (attrs?.kind) attrParts.push(`kind="${escapeAttr(attrs.kind)}"`);
  if (attrs?.id) attrParts.push(`id="${escapeAttr(attrs.id)}"`);
  const open = attrParts.length > 0 ? `<system-reminder ${attrParts.join(" ")}>` : SYSTEM_REMINDER_OPEN;
  return [open, ...lines, SYSTEM_REMINDER_CLOSE].join("\n");
}

/**
 * Appends one line to an existing host tail. Wraps with `header` (+ optional `footer`) when absent;
 * an empty header throws so a whole tail is never silently dropped.
 */
export function appendHostTailLine(
  existing: string | undefined,
  extraLine: string | undefined,
  header: string,
  footer?: string,
): string | undefined {
  if (!header || header.trim().length === 0) {
    throw new Error("appendHostTailLine: header must not be empty");
  }
  const cleanExtra = typeof extraLine === "string"
    ? extraLine.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0).join(" ")
    : "";
  if (!cleanExtra) return existing;
  const cleanHeader = header.trim();
  const cleanFooter = footer?.trim();
  const bodyLines: string[] = [];
  if (typeof existing === "string" && existing.trim().length > 0) {
    const lines = existing.trim().split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    let start = 0;
    let end = lines.length;
    if (lines[0] === cleanHeader) start = 1;
    if (cleanFooter && end > start && lines[end - 1] === cleanFooter) end -= 1;
    bodyLines.push(...lines.slice(start, end));
  }
  bodyLines.push(cleanExtra);
  return cleanFooter
    ? [cleanHeader, ...bodyLines, cleanFooter].join("\n")
    : [cleanHeader, ...bodyLines].join("\n");
}
