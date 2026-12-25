const REGEX_PREV_KEYWORDS = new Set([
  "return", "case", "throw", "typeof", "void", "delete", "in", "instanceof", "new", "yield", "await", "of",
  "else", "do",
]);
const REGEX_PREV_CHARS = new Set([
  "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "^", "~",
]);

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (REGEX_PREV_CHARS.has(prevToken)) return true;
  return REGEX_PREV_KEYWORDS.has(prevToken);
}

export function stripCommentsAndStrings(source) {
  const n = source.length;
  const out = new Array(n);
  const templateBraceStack = [];
  let mode = "code";
  let prevToken = "";
  let i = 0;
  const emitBlank = (idx) => {
    out[idx] = source[idx] === "\n" ? "\n" : " ";
  };
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (mode === "line-comment") {
      emitBlank(i);
      if (ch === "\n") mode = "code";
      i += 1;
    } else if (mode === "block-comment") {
      emitBlank(i);
      if (ch === "*" && next === "/") {
        emitBlank(i + 1);
        i += 2;
        mode = "code";
      } else {
        i += 1;
      }
    } else if (mode === "single" || mode === "double") {
      const quote = mode === "single" ? "'" : '"';
      emitBlank(i);
      if (ch === "\\" && i + 1 < n) {
        emitBlank(i + 1);
        i += 2;
      } else if (ch === "\n") {
        mode = "code";
        i += 1;
      } else {
        if (ch === quote) {
          mode = "code";
          prevToken = "lit";
        }
        i += 1;
      }
    } else if (mode === "regex") {
      emitBlank(i);
      if (ch === "\\" && i + 1 < n) {
        emitBlank(i + 1);
        i += 2;
      } else if (ch === "\n") {
        mode = "code";
        i += 1;
      } else if (ch === "[") {
        mode = "regex-class";
        i += 1;
      } else if (ch === "/") {
        mode = "code";
        prevToken = "lit";
        i += 1;
      } else {
        i += 1;
      }
    } else if (mode === "regex-class") {
      emitBlank(i);
      if (ch === "\\" && i + 1 < n) {
        emitBlank(i + 1);
        i += 2;
      } else if (ch === "\n") {
        mode = "code";
        i += 1;
      } else {
        if (ch === "]") mode = "regex";
        i += 1;
      }
    } else if (mode === "template") {
      emitBlank(i);
      if (ch === "\\" && i + 1 < n) {
        emitBlank(i + 1);
        i += 2;
      } else if (ch === "$" && next === "{") {
        emitBlank(i + 1);
        templateBraceStack.push(1);
        mode = "code";
        prevToken = "{";
        i += 2;
      } else if (ch === "`") {
        mode = "code";
        prevToken = "lit";
        i += 1;
      } else {
        i += 1;
      }
    } else if (ch === "/" && next === "/") {
      emitBlank(i);
      emitBlank(i + 1);
      mode = "line-comment";
      i += 2;
    } else if (ch === "/" && next === "*") {
      emitBlank(i);
      emitBlank(i + 1);
      mode = "block-comment";
      i += 2;
    } else if (ch === "'") {
      emitBlank(i);
      mode = "single";
      i += 1;
    } else if (ch === '"') {
      emitBlank(i);
      mode = "double";
      i += 1;
    } else if (ch === "`") {
      emitBlank(i);
      mode = "template";
      i += 1;
    } else if (ch === "/" && canStartRegex(prevToken)) {
      emitBlank(i);
      mode = "regex";
      i += 1;
    } else if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out[i] = ch;
      out[i + 1] = next;
      prevToken = `${ch}${next}`;
      i += 2;
    } else {
      if (ch === "{" && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      } else if (ch === "}" && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] -= 1;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          emitBlank(i);
          mode = "template";
          i += 1;
          continue;
        }
      }
      out[i] = ch;
      if (/[a-zA-Z0-9_$]/.test(ch)) {
        let j = i;
        while (j < n && /[a-zA-Z0-9_$]/.test(source[j])) {
          out[j] = source[j];
          j += 1;
        }
        prevToken = source.slice(i, j);
        i = j;
        continue;
      }
      if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") prevToken = ch;
      i += 1;
    }
  }
  return out.join("");
}
