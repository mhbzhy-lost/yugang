const CONTROL_TAG_RE = /<(\/?)(system[\w-]*|beat|brief|social|self_recent|recent_history|recall|pacing_hint|validation_error|persona|conduct|protocol|style_reference|watched|memory|capabilities|memes)(?=[\s/>])[^<>]*>/gi;

/** Neutralizes forged host and speaker control tags inside untrusted chat text (kept out of the model's control plane). */
export function neutralizeControlTags(text: string): string {
  return text.replace(CONTROL_TAG_RE, (_m, slash: string, tag: string) => `＜${slash}${tag}＞`);
}

export function clipText(text: string, maxChars: number): string {
  const clean = text.trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Strict `{{var}}` filler: a missing variable is a programming error and throws. */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => {
    if (!(key in vars)) throw new Error(`context template variable missing: ${key}`);
    return String(vars[key]);
  });
}
