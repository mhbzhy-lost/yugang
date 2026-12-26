/**
 * L1 JS/TS comment and string literal stripper preserving exact line numbers.
 * Handles //, /*...*\/, '...', "...", nested `${...}` template strings,
 * and regex literals /.../ (including after ) / } and ++/-- boundaries).
 */

type Mode =
  | { kind: "code" }
  | { kind: "lineComment" }
  | { kind: "blockComment" }
  | { kind: "singleQuote" }
  | { kind: "doubleQuote" }
  | { kind: "regex"; inCharClass: boolean }
  | { kind: "template" };

const REGEX_PREV_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "typeof", "void",
  "delete", "new", "yield", "await", "else", "do",
]);

function canStartRegex(prevToken: string, prevChar: string): boolean {
  if (prevChar === "") return true;
  if (REGEX_PREV_KEYWORDS.has(prevToken)) return true;
  return "([{,;:=!?&|+-*%^~<>)}".includes(prevChar);
}

function isIdentChar(ch: string): boolean {
  return /[a-zA-Z0-9_$]/.test(ch);
}

export function stripJsCommentsAndStrings(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  let mode: Mode = { kind: "code" };
  const templateBraceStack: number[] = [];
  let prevChar = "";
  let prevPrevChar = "";
  let prevWord = "";

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    if (mode.kind === "code") {
      if (ch === "/" && next === "/") {
        out.push(" ", " "); i += 2; mode = { kind: "lineComment" }; continue;
      }
      if (ch === "/" && next === "*") {
        out.push(" ", " "); i += 2; mode = { kind: "blockComment" }; continue;
      }
      if (ch === "'") {
        out.push(" "); i += 1; mode = { kind: "singleQuote" }; prevPrevChar = prevChar; prevChar = "'"; prevWord = ""; continue;
      }
      if (ch === '"') {
        out.push(" "); i += 1; mode = { kind: "doubleQuote" }; prevPrevChar = prevChar; prevChar = '"'; prevWord = ""; continue;
      }
      if (ch === "`") {
        out.push(" "); i += 1; mode = { kind: "template" }; prevPrevChar = prevChar; prevChar = "`"; prevWord = ""; continue;
      }
      const isIncDec = (prevChar === "+" && prevPrevChar === "+") || (prevChar === "-" && prevPrevChar === "-");
      if (ch === "/" && !isIncDec && canStartRegex(prevWord, prevChar)) {
        out.push(" "); i += 1; mode = { kind: "regex", inCharClass: false }; prevPrevChar = prevChar; prevChar = "/"; prevWord = ""; continue;
      }

      if (ch === "{" && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1]! += 1;
      } else if (ch === "}" && templateBraceStack.length > 0) {
        const depth = templateBraceStack[templateBraceStack.length - 1]!;
        if (depth === 0) {
          templateBraceStack.pop();
          out.push(" "); i += 1; mode = { kind: "template" }; prevPrevChar = prevChar; prevChar = "}"; prevWord = ""; continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
      }

      out.push(ch);
      if (!/\s/.test(ch)) {
        prevPrevChar = prevChar;
        prevChar = ch;
        if (isIdentChar(ch)) {
          prevWord = i > 0 && isIdentChar(source[i - 1]!) ? prevWord + ch : ch;
        } else {
          prevWord = "";
        }
      }
      i += 1;
      continue;
    }

    if (mode.kind === "lineComment") {
      if (ch === "\n") { out.push("\n"); mode = { kind: "code" }; } else { out.push(" "); }
      i += 1; continue;
    }

    if (mode.kind === "blockComment") {
      if (ch === "*" && next === "/") { out.push(" ", " "); i += 2; mode = { kind: "code" }; }
      else { out.push(ch === "\n" ? "\n" : " "); i += 1; }
      continue;
    }

    if (mode.kind === "singleQuote" || mode.kind === "doubleQuote") {
      const quote = mode.kind === "singleQuote" ? "'" : '"';
      if (ch === "\\") {
        out.push(" ");
        if (i + 1 < len) { out.push(next === "\n" ? "\n" : " "); i += 2; } else { i += 1; }
        continue;
      }
      // Reset on unescaped newline so an unterminated quote cannot swallow subsequent code
      if (ch === "\n") { out.push("\n"); i += 1; mode = { kind: "code" }; continue; }
      if (ch === quote) { out.push(" "); i += 1; mode = { kind: "code" }; continue; }
      out.push(" "); i += 1; continue;
    }

    if (mode.kind === "regex") {
      if (ch === "\\") {
        out.push(" ");
        if (i + 1 < len) { out.push(next === "\n" ? "\n" : " "); i += 2; } else { i += 1; }
        continue;
      }
      if (ch === "[") { mode.inCharClass = true; out.push(" "); i += 1; continue; }
      if (ch === "]") { mode.inCharClass = false; out.push(" "); i += 1; continue; }
      if (ch === "/" && !mode.inCharClass) { out.push(" "); i += 1; mode = { kind: "code" }; prevPrevChar = prevChar; prevChar = ")"; prevWord = ""; continue; }
      if (ch === "\n") { out.push("\n"); mode = { kind: "code" }; i += 1; continue; }
      out.push(" "); i += 1; continue;
    }

    if (ch === "\\") {
      out.push(" ");
      if (i + 1 < len) { out.push(next === "\n" ? "\n" : " "); i += 2; } else { i += 1; }
      continue;
    }
    if (ch === "`") { out.push(" "); i += 1; mode = { kind: "code" }; continue; }
    if (ch === "$" && next === "{") {
      out.push(" ", " "); i += 2; templateBraceStack.push(0); mode = { kind: "code" }; prevPrevChar = prevChar; prevChar = "{"; prevWord = ""; continue;
    }
    out.push(ch === "\n" ? "\n" : " "); i += 1;
  }

  return out.join("");
}
