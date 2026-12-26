/**
 * L1 JS/TS comment and string literal stripper preserving exact line numbers.
 * Handles //, /*...*\/, '...', "...", nested `${...}` template strings,
 * and regex literals /.../ so downstream static scanners do not drift.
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
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function canStartRegex(prevToken: string, prevChar: string): boolean {
  if (prevChar === "") return true;
  if (REGEX_PREV_KEYWORDS.has(prevToken)) return true;
  return "([{,;:=!?&|+-*%^~<>".includes(prevChar);
}

function isIdentChar(ch: string): boolean {
  return /[a-zA-Z0-9_$]/.test(ch);
}

export function stripJsCommentsAndStrings(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  let mode: Mode = { kind: "code" };
  // Stack of brace depths for each active template interpolation `${ ... }`
  const templateBraceStack: number[] = [];
  let prevChar = "";
  let prevWord = "";

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    if (mode.kind === "code") {
      if (ch === "/" && next === "/") {
        out.push(" ", " ");
        i += 2;
        mode = { kind: "lineComment" };
        continue;
      }
      if (ch === "/" && next === "*") {
        out.push(" ", " ");
        i += 2;
        mode = { kind: "blockComment" };
        continue;
      }
      if (ch === "'") {
        out.push(" ");
        i += 1;
        mode = { kind: "singleQuote" };
        prevChar = "'";
        prevWord = "";
        continue;
      }
      if (ch === '"') {
        out.push(" ");
        i += 1;
        mode = { kind: "doubleQuote" };
        prevChar = '"';
        prevWord = "";
        continue;
      }
      if (ch === "`") {
        out.push(" ");
        i += 1;
        mode = { kind: "template" };
        prevChar = "`";
        prevWord = "";
        continue;
      }
      if (ch === "/" && canStartRegex(prevWord, prevChar)) {
        out.push(" ");
        i += 1;
        mode = { kind: "regex", inCharClass: false };
        prevChar = "/";
        prevWord = "";
        continue;
      }

      if (ch === "{" && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1]! += 1;
      } else if (ch === "}" && templateBraceStack.length > 0) {
        const depth = templateBraceStack[templateBraceStack.length - 1]!;
        if (depth === 0) {
          templateBraceStack.pop();
          out.push(" ");
          i += 1;
          mode = { kind: "template" };
          prevChar = "}";
          prevWord = "";
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
      }

      out.push(ch);
      if (!/\s/.test(ch)) {
        prevChar = ch;
        if (isIdentChar(ch)) {
          prevWord += ch;
          if (i > 0 && !isIdentChar(source[i - 1]!)) {
            prevWord = ch;
          }
        } else {
          prevWord = "";
        }
      }
      i += 1;
      continue;
    }

    if (mode.kind === "lineComment") {
      if (ch === "\n") {
        out.push("\n");
        mode = { kind: "code" };
      } else {
        out.push(" ");
      }
      i += 1;
      continue;
    }

    if (mode.kind === "blockComment") {
      if (ch === "*" && next === "/") {
        out.push(" ", " ");
        i += 2;
        mode = { kind: "code" };
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }

    if (mode.kind === "singleQuote" || mode.kind === "doubleQuote") {
      const quote = mode.kind === "singleQuote" ? "'" : '"';
      if (ch === "\\") {
        out.push(" ");
        if (i + 1 < len) {
          out.push(next === "\n" ? "\n" : " ");
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === quote) {
        out.push(" ");
        i += 1;
        mode = { kind: "code" };
        continue;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
      continue;
    }

    if (mode.kind === "regex") {
      if (ch === "\\") {
        out.push(" ");
        if (i + 1 < len) {
          out.push(next === "\n" ? "\n" : " ");
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === "[") {
        mode.inCharClass = true;
        out.push(" ");
        i += 1;
        continue;
      }
      if (ch === "]") {
        mode.inCharClass = false;
        out.push(" ");
        i += 1;
        continue;
      }
      if (ch === "/" && !mode.inCharClass) {
        out.push(" ");
        i += 1;
        mode = { kind: "code" };
        prevChar = ")";
        prevWord = "";
        continue;
      }
      if (ch === "\n") {
        out.push("\n");
        mode = { kind: "code" };
        i += 1;
        continue;
      }
      out.push(" ");
      i += 1;
      continue;
    }

    // Template literal mode
    if (ch === "\\") {
      out.push(" ");
      if (i + 1 < len) {
        out.push(next === "\n" ? "\n" : " ");
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      out.push(" ");
      i += 1;
      mode = { kind: "code" };
      continue;
    }
    if (ch === "$" && next === "{") {
      out.push(" ", " ");
      i += 2;
      templateBraceStack.push(0);
      mode = { kind: "code" };
      prevChar = "{";
      prevWord = "";
      continue;
    }
    out.push(ch === "\n" ? "\n" : " ");
    i += 1;
  }

  return out.join("");
}
