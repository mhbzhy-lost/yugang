/**
 * 零依赖严格 JSONC 文案表解析器（prompt/messages/*.jsonc 的唯一语法合同）：
 *  - 支持 `//` 行注释、斜杠星块注释与尾逗号；字符串内的 `https://...`、块注释样文本、`\"` 绝不误剥；
 *  - 顶层必须是 JSON 对象：`"key": "text"` 直接成叶，或 1 层分组 `"section": { "key": "text" }` 自动展平；
 *    禁止 ≥2 层嵌套、数组、非字符串叶值与空文本值；
 *  - 词法级重名检测：同一文件内（同组 / 跨组 / 顶层）重复叶 key、重复分组名、叶 key 与分组名撞车一律抛错并报精确
 *    `path:line`——绝不依赖原生 JSON.parse 的静默覆盖；
 *  - 叶 key 与分组名只认 `^[a-z][a-z0-9_]*$`。
 * 不读文件、不认路径，纯函数；调用方（src/prompt/messages.ts）负责磁盘 IO 与跨文件重名。
 */
export interface JsoncMessageEntry {
  readonly key: string;
  readonly text: string;
  readonly line: number;
  readonly group?: string;
}

export interface JsoncMessageTable {
  readonly entries: readonly JsoncMessageEntry[];
  readonly table: Record<string, string>;
}

const KEY_RE = /^[a-z][a-z0-9_]*$/;
const ESCAPES: Readonly<Record<string, string>> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

type Token =
  | { readonly kind: "string"; readonly value: string; readonly line: number }
  | { readonly kind: "punct"; readonly value: string; readonly line: number }
  | { readonly kind: "other"; readonly value: string; readonly line: number }
  | { readonly kind: "eof"; readonly line: number };

class JsoncSyntaxError extends Error {}

class Scanner {
  private pos = 0;
  private line = 1;
  private readonly raw: string;
  private readonly path: string;

  constructor(raw: string, path: string) {
    this.raw = raw;
    this.path = path;
  }

  /** 跳过空白与两种注释；未闭合块注释直接报错。 */
  private skipTrivia(): void {
    const raw = this.raw;
    while (this.pos < raw.length) {
      const ch = raw[this.pos]!;
      if (ch === "\n") {
        this.line++;
        this.pos++;
      } else if (/\s/.test(ch)) {
        this.pos++;
      } else if (ch === "/" && raw[this.pos + 1] === "/") {
        this.pos += 2;
        while (this.pos < raw.length && raw[this.pos] !== "\n") this.pos++;
      } else if (ch === "/" && raw[this.pos + 1] === "*") {
        const startLine = this.line;
        this.pos += 2;
        let closed = false;
        while (this.pos < raw.length) {
          if (raw[this.pos] === "\n") this.line++;
          if (raw[this.pos] === "*" && raw[this.pos + 1] === "/") {
            this.pos += 2;
            closed = true;
            break;
          }
          this.pos++;
        }
        if (!closed) this.fail(startLine, "块注释 /* 没有闭合 */");
      } else {
        return;
      }
    }
  }

  private fail(line: number, detail: string): never {
    throw new JsoncSyntaxError(`${this.path}:${line} 不是合法的 JSONC 文案表：${detail}`);
  }

  /** 解码一个 JSON 字符串（调用时光标停在开引号上）；裸控制字符、非法转义、未闭合一律报错。 */
  private readString(line: number): string {
    this.pos++; // 开引号
    let out = "";
    while (this.pos < this.raw.length) {
      const ch = this.raw[this.pos++]!;
      if (ch === '"') return out;
      if (ch === "\n") this.line++;
      if (ch.charCodeAt(0) < 0x20) this.fail(line, "字符串含未转义的控制字符（换行请写 \\n）");
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const esc = this.raw[this.pos++];
      if (esc === undefined) this.fail(line, "字符串没有闭合");
      if (esc === "u") {
        const hex = this.raw.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail(line, "非法 unicode 转义 \\u" + hex);
        out += String.fromCharCode(Number.parseInt(hex, 16));
        this.pos += 4;
        continue;
      }
      const decoded = ESCAPES[esc];
      if (decoded === undefined) this.fail(line, `非法转义 \\${esc}`);
      out += decoded;
    }
    this.fail(line, "字符串没有闭合");
  }

  next(): Token {
    this.skipTrivia();
    if (this.pos >= this.raw.length) return { kind: "eof", line: this.line };
    const line = this.line;
    const ch = this.raw[this.pos]!;
    if (ch === '"') return { kind: "string", value: this.readString(line), line };
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      this.pos++;
      return { kind: "punct", value: ch, line };
    }
    // 其余一律视为单个「非法原子」（数字 / true / false / null / 裸 key），由解析器按位置报错。
    const atomMatch = /^[^\s",:{}[\]]+/.exec(this.raw.slice(this.pos));
    if (atomMatch === null) this.fail(line, "无法识别的字符");
    const atom = atomMatch[0]!;
    this.pos += atom.length;
    return { kind: "other", value: atom, line };
  }
}

/** 解析 JSONC 文案表；`path` 只用于报错定位（缺省 `<jsonc>`）。 */
export function parseJsoncMessageTable(raw: string, path = "<jsonc>"): JsoncMessageTable {
  const scanner = new Scanner(raw, path);
  const entries: JsoncMessageEntry[] = [];
  const table: Record<string, string> = {};
  const leafOrigin = new Map<string, number>();

  const fail = (line: number, detail: string): never => {
    throw new JsoncSyntaxError(`${path}:${line} 不是合法的 JSONC 文案表：${detail}`);
  };
  const expect = (kind: "string" | "punct", what: string): Extract<Token, { kind: "string" | "punct" }> => {
    const token = scanner.next();
    if (token.kind === "string" || token.kind === "punct") {
      if (token.kind === kind) return token;
    }
    return fail(token.line, `期望${what}，实际是 ${describe(token)}`);
  };
  const expectPunct = (value: string, what: string): number => {
    const token = expect("punct", what);
    if (token.value !== value) fail(token.line, `期望${what}，实际是 ${token.value}`);
    return token.line;
  };
  const readKey = (line: number, rawKey: string, where: string): string => {
    if (!KEY_RE.test(rawKey)) fail(line, `${where} "${rawKey}" 非法：只认 ^[a-z][a-z0-9_]*$`);
    return rawKey;
  };
  const addLeaf = (key: string, text: string, line: number, group: string | undefined): void => {
    if (text.trim().length === 0) fail(line, `文案 key "${key}" 的文本值为空`);
    const first = leafOrigin.get(key);
    if (first !== undefined) {
      fail(line, `重复的文案 key：${key}（首次出现在 ${path}:${first}${group ? `，当前在分组 "${group}"` : ""}）`);
    }
    leafOrigin.set(key, line);
    entries.push(group === undefined ? { key, text, line } : { key, text, line, group });
    table[key] = text;
  };

  /** 对象体的公共骨架：返回 true 表示已消费闭合 `}`。每轮由调用方读取 key 与值。 */
  const objectLoop = (body: (keyToken: Extract<Token, { kind: "string" }>) => void): void => {
    for (;;) {
      const peek = scanner.next();
      if (peek.kind === "punct" && peek.value === "}") return;
      if (peek.kind === "string") {
        body(peek);
        const sep = scanner.next();
        if (sep.kind === "punct" && sep.value === ",") continue;
        if (sep.kind === "punct" && sep.value === "}") return;
        fail(sep.line, `期望 "," 或 "}"，实际是 ${describe(sep)}`);
      }
      fail(peek.line, `期望带引号的 key 或 "}"，实际是 ${describe(peek)}`);
    }
  };

  expectPunct("{", "顶层 JSON 对象（文案表必须是 { ... }）");
  const groupNames = new Map<string, number>();
  objectLoop((keyToken) => {
    const name = readKey(keyToken.line, keyToken.value, "顶层 key");
    const colon = scanner.next();
    if (colon.kind !== "punct" || colon.value !== ":") fail(colon.line, `期望 ":"，实际是 ${describe(colon)}`);
    const value = scanner.next();
    if (value.kind === "string") {
      const groupLine = groupNames.get(name);
      if (groupLine !== undefined) fail(value.line, `顶层 key "${name}" 与 ${path}:${groupLine} 的分组名撞车`);
      addLeaf(name, value.value, keyToken.line, undefined);
      return;
    }
    if (value.kind === "punct" && value.value === "{") {
      const first = groupNames.get(name);
      if (first !== undefined) fail(keyToken.line, `重复的分组：${name}（首次出现在 ${path}:${first}）`);
      groupNames.set(name, keyToken.line);
      if (leafOrigin.has(name)) fail(keyToken.line, `重复的顶层 key：分组名 "${name}" 与 ${path}:${leafOrigin.get(name)} 的文案 key 撞车`);
      let count = 0;
      objectLoop((leafToken) => {
        count++;
        const key = readKey(leafToken.line, leafToken.value, `分组 "${name}" 内的 key`);
        const leafColon = scanner.next();
        if (leafColon.kind !== "punct" || leafColon.value !== ":") fail(leafColon.line, `期望 ":"，实际是 ${describe(leafColon)}`);
        const leaf = scanner.next();
        if (leaf.kind === "punct" && leaf.value === "{") fail(leaf.line, `禁止 ≥2 层嵌套（"${key}" 的值必须是字符串）`);
        if (leaf.kind === "string") addLeaf(key, leaf.value, leafToken.line, name);
        else fail(leaf.line, `文案 key "${key}" 的值必须是字符串，实际是 ${describe(leaf)}`);
      });
      if (count === 0) fail(keyToken.line, `分组 "${name}" 是空的`);
      return;
    }
    if (value.kind === "punct" && value.value === "[") fail(value.line, "不允许数组：文案表的值只能是字符串");
    fail(value.line, `顶层 "${name}" 的值必须是字符串或 1 层分组对象，实际是 ${describe(value)}`);
  });
  const extra = scanner.next();
  if (extra.kind !== "eof") fail(extra.line, `顶层对象之后出现多余内容：${describe(extra)}`);

  return { entries, table };
}

function describe(token: Token): string {
  switch (token.kind) {
    case "eof":
      return "文件结尾（对象或字符串没有闭合）";
    case "string":
      return `"${token.value}"`;
    case "punct":
      return `"${token.value}"`;
    default:
      return token.value;
  }
}
