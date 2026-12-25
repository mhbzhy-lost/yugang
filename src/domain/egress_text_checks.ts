const URL_CANDIDATE_RE = /https?:\/\/[^\s<>"'\u3000，。！？；：、‘’“”「」『』《》【】（）()[\]]+/gi;
const TRAILING_URL_PUNCT_RE = /[.,;:!?，。！？；：、'"’”》」』】)）~～…]+$/;
const WHITESPACE_RE = /\s/;
const DEDUP_STRIP_RE = /[\s，。！？、,.!?~～…]+/g;
const PAIRED_DELIM_RE = /["'“”‘’「」『』《》〈〉【】（）()[\]{}〔〕〖〗«»‹›]/;
const UNICODE_PUNCT_RE = /\p{P}/u;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;
const ASCII_LETTER_RE = /[A-Za-z]/;
const DIGIT_RE = /[0-9]/;
const LIST_PREFIX_RE = /^(?:[-*•·]|\d+[.)、])/;

const MARKDOWN_RULES: readonly { readonly re: RegExp; readonly what: string }[] = [
  { re: /```/, what: "代码块" },
  { re: /^#{1,6}(?:\s|$)/m, what: "标题" },
  { re: /^[ \t]*>\s?/m, what: "引用块" },
  { re: /^[ \t]*\|.*\|[ \t]*$/m, what: "表格" },
  { re: /^[ \t]*[-*+]\s+/m, what: "无序列表" },
  { re: /^[ \t]*\d+[.)]\s+/m, what: "有序列表" },
  { re: /\*\*[^*\n]+\*\*/, what: "加粗" },
];

const SECRET_OR_PATH_RULES: readonly { readonly re: RegExp; readonly message: string }[] = [
  { re: /\bsk-[A-Za-z0-9_-]{8,}/, message: "里面有疑似 API key" },
  { re: /(?:\/Users\/|\/home\/)/, message: "里面有本机绝对路径" },
  { re: /~\//, message: "里面有本机路径" },
  { re: /Bearer\s+[A-Za-z0-9._\-+/=]{10,}/i, message: "里面有鉴权头" },
  { re: /\bey[A-Za-z0-9._-]{10,}/, message: "里面有疑似 token" },
];

function trimTrailingUrlPunct(raw: string): string {
  return raw.replace(TRAILING_URL_PUNCT_RE, "");
}

function isIntraTokenPunct(text: string, idx: number, ch: string): boolean {
  const prev = idx > 0 ? (text[idx - 1] ?? "") : "";
  const next = idx + 1 < text.length ? (text[idx + 1] ?? "") : "";

  if ((ch === "." || ch === "," || ch === ":" || ch === "/") && DIGIT_RE.test(prev)) {
    return DIGIT_RE.test(next);
  }
  if ((ch === "%" || ch === "％") && DIGIT_RE.test(prev)) {
    return true;
  }
  if (ch === "-" && ASCII_ALNUM_RE.test(prev) && ASCII_ALNUM_RE.test(next)) {
    return true;
  }
  if ((ch === "'" || ch === "’") && ASCII_LETTER_RE.test(prev) && ASCII_LETTER_RE.test(next)) {
    return true;
  }
  return false;
}

function matchUrlEnd(text: string, start: number): number {
  const slice = text.slice(start);
  const m = /^https?:\/\/[^\s<>"'\u3000，。！？；：、‘’“”「」『』《》【】（）()[\]]+/i.exec(slice);
  if (!m) {
    return -1;
  }
  const cleaned = trimTrailingUrlPunct(m[0]);
  return cleaned.length > 0 ? start + cleaned.length : -1;
}

export function countSegments(text: string): number {
  let count = 0;
  let inSegment = false;
  let i = 0;

  while (i < text.length) {
    if (text[i] === "h" || text[i] === "H") {
      const urlEnd = matchUrlEnd(text, i);
      if (urlEnd > i) {
        if (!inSegment) {
          count += 1;
          inSegment = true;
        }
        i = urlEnd;
        continue;
      }
    }

    const ch = text[i] ?? "";
    if (WHITESPACE_RE.test(ch) || ch === "~" || ch === "～") {
      inSegment = false;
      i += 1;
      continue;
    }

    if (PAIRED_DELIM_RE.test(ch)) {
      i += 1;
      continue;
    }

    if (UNICODE_PUNCT_RE.test(ch)) {
      if (isIntraTokenPunct(text, i, ch)) {
        if (!inSegment) {
          count += 1;
          inSegment = true;
        }
      } else {
        inSegment = false;
      }
      i += 1;
      continue;
    }

    if (!inSegment) {
      count += 1;
      inSegment = true;
    }
    i += 1;
  }

  return count;
}

export function detectForbiddenMarkdown(text: string): string | null {
  for (const rule of MARKDOWN_RULES) {
    if (rule.re.test(text)) {
      return `不要用 ${rule.what}`;
    }
  }
  return null;
}

export function detectSecretOrPath(text: string): string | null {
  for (const rule of SECRET_OR_PATH_RULES) {
    if (rule.re.test(text)) {
      return rule.message;
    }
  }
  return null;
}

export function normalizeForDedup(text: string): string {
  return text.replace(DEDUP_STRIP_RE, "").toLowerCase();
}

export function stripUrls(text: string): string {
  return text.replace(URL_CANDIDATE_RE, (raw) => {
    const cleaned = trimTrailingUrlPunct(raw);
    return raw.slice(cleaned.length);
  });
}

export function longestCommonSubstringLen(a: string, b: string): number {
  const charsA = Array.from(stripUrls(a));
  const charsB = Array.from(stripUrls(b));
  const lenA = charsA.length;
  const lenB = charsB.length;
  if (lenA === 0 || lenB === 0) {
    return 0;
  }

  let prev = new Int32Array(lenB + 1);
  let curr = new Int32Array(lenB + 1);
  let best = 0;

  for (let i = 1; i <= lenA; i += 1) {
    const ca = charsA[i - 1];
    curr.fill(0);
    for (let j = 1; j <= lenB; j += 1) {
      if (ca === charsB[j - 1]) {
        const val = (prev[j - 1] ?? 0) + 1;
        curr[j] = val;
        if (val > best) {
          best = val;
        }
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return best;
}

export function extractNormalizedUrls(text: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const match of text.matchAll(URL_CANDIDATE_RE)) {
    const raw = trimTrailingUrlPunct(match[0]);
    if (raw.length === 0) {
      continue;
    }
    const normalized = raw.replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase());
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }

  return result;
}

export function splitGroupBubble(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const codePointLen = Array.from(trimmed).length;
  if (codePointLen > 120) {
    return [trimmed];
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2 || lines.length > 3) {
    return [trimmed];
  }
  if (lines.some((line) => LIST_PREFIX_RE.test(line))) {
    return [trimmed];
  }
  return lines;
}
