/**
 * Markdown（GFM 子集）→ 代码卡片静态 HTML（无网渲染 sidecar `yugang-renderer` 专用，零第三方依赖）。
 *
 * `/coding` 直通助手的最终回答以 GFM Markdown 交由本模板渲染为 680 CSS px 宽、2× DPR 的 PNG 卡片。
 *
 * 安全契约（`/coding` 实施计划 Review Focus #1）：
 *   • 只接受强 Schema 校验的结构化 payload（`validateMarkdownPayload`），**绝不接受原始 HTML/JS**：
 *     Markdown 原文一律按纯文本解析，所有输出文本严格 `escapeHtml`（& < > " '），零 `<script>`、零内联事件、零 `<iframe>`；
 *   • 图片只允许 `images[key]`（key 为规范化相对路径）或合法 `data:image/(png|jpeg|webp|gif);base64,...`（SVG 一律拒绝）内嵌，
 *     其余外链图 / 禁区路径（`browser/`、`meme-inbox/`）/ 越界路径（`..`、绝对路径）一律降级为纯文本标注，**零网络请求**；
 *   • 链接仅作转义文本展示（本模板不输出任何 `<a>`）：`javascript:` / `data:` / `vbscript:` 等危险协议与相对地址均无 href 可言；
 *   • 代码高亮采用单遍组合正则 tokenizer：每段先 `escapeHtml` 再包 `<span class="tok-...">`，高亮器自身不引入任何 HTML 注入面；
 *   • 内置严格 CSP：`default-src 'none'; img-src data:; style-src 'unsafe-inline'`，样式内零 `url()` / `@import`。
 *
 * 零第三方依赖：仅 Node 26 内置。
 */

import { CSP_DIRECTIVES, DATA_URL_RE, THEMES, escapeHtml } from "./template.mjs";

export { DATA_URL_RE };
export const CSP_HEADER = CSP_DIRECTIVES.join("; ");

/** 逻辑宽 680 CSS px（2× DPR 由 CDP 侧负责）。 */
export const MARKDOWN_RENDER_WIDTH_CSS = 680;
/** 代码卡片封顶高度（与 QQ 消息截图的 8000 独立，长推导 / 长代码卡片可到 10000）。 */
export const MARKDOWN_MAX_RENDER_HEIGHT = 10_000;
/** Markdown 正文字符上限。 */
export const MARKDOWN_MAX_CHARS = 120_000;
/** 内嵌图最多张数（与宿主 `extractInlineSandboxImages` 的 8 张上限一致）。 */
export const MARKDOWN_MAX_IMAGES = 8;
/** 单张内嵌图 dataUrl 字符上限（≈ 6 MiB 原始字节，留 base64 膨胀余量）。 */
export const MARKDOWN_MAX_IMAGE_DATAURL_CHARS = 8_500_000;
export const MARKDOWN_TITLE_MAX_CHARS = 80;
export const MARKDOWN_SUBTITLE_MAX_CHARS = 120;
export const MARKDOWN_FOOTER_MAX_CHARS = 120;

/** 宿主侧永不可导出的沙盒禁区前缀：渲染端同样拒绝，纵深防御。 */
const BLOCKED_IMAGE_PREFIXES = Object.freeze(["browser/", "meme-inbox/"]);
const MAX_RECURSION_DEPTH = 8;

/** payload 校验错误：服务端映射为 400（区别于 5xx），`isPayloadError` 标记供调用方判定。 */
export class PayloadValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "PayloadValidationError";
    this.isPayloadError = true;
  }
}

/** PayloadValidationError 的判定辅助（兼容任何带 `isPayloadError === true` 标记的错误）。 */
export function isPayloadError(err) {
  return err instanceof PayloadValidationError || (err !== null && typeof err === "object" && err.isPayloadError === true);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value, field, max) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new PayloadValidationError(`${field} 必须是字符串`);
  if (value.length > max) throw new PayloadValidationError(`${field} 超长（>${max}）`);
  return value;
}

/**
 * 把图片引用 / `images` key 归一化为安全相对路径：去 `./`、折叠重复斜杠、去尾斜杠；
 * 越界（任一 `..` 段）、绝对路径、反斜杠、带 scheme、控制字符、禁区前缀一律返回 null。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeImageKey(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  if (raw.includes("\\")) return null;
  if (raw.startsWith("/")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  const parts = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  if (parts.length === 0) return null;
  const key = parts.join("/");
  for (const prefix of BLOCKED_IMAGE_PREFIXES) {
    if (key === prefix || key.startsWith(prefix)) return null;
  }
  return key;
}

function normalizeImages(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw new PayloadValidationError("images 必须是对象");
  const entries = Object.entries(raw);
  if (entries.length > MARKDOWN_MAX_IMAGES) throw new PayloadValidationError(`images 最多 ${MARKDOWN_MAX_IMAGES} 项`);
  /** 用 defineProperty 写入：`__proto__` 之类的 key 也只落为普通自有属性，绝不改原型链。 */
  const out = {};
  for (const [rawKey, value] of entries) {
    const key = normalizeImageKey(rawKey);
    if (!key) throw new PayloadValidationError(`images key 非法（须为规范化相对路径，不得越界或进入禁区）：${String(rawKey).slice(0, 80)}`);
    if (typeof value !== "string" || !DATA_URL_RE.test(value)) {
      throw new PayloadValidationError(`images[${key}] 必须是 data:image/(png|jpeg|webp|gif);base64, 形态的 dataUrl`);
    }
    if (value.length > MARKDOWN_MAX_IMAGE_DATAURL_CHARS) throw new PayloadValidationError(`images[${key}] 超长（>${MARKDOWN_MAX_IMAGE_DATAURL_CHARS}）`);
    if (Object.prototype.hasOwnProperty.call(out, key)) throw new PayloadValidationError(`images key 归一后重复：${key}`);
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * 强校验并归一化 payload。任何非法字段抛 `PayloadValidationError`（服务端映射为 400）。
 * @param {unknown} input
 * @returns {{ markdown: string, title?: string, subtitle?: string, footer?: string, theme: "light" | "dark", images: Record<string, string> }}
 */
export function validateMarkdownPayload(input) {
  if (!isPlainObject(input)) throw new PayloadValidationError("payload 必须是 JSON 对象");
  const markdown = input["markdown"];
  if (typeof markdown !== "string") throw new PayloadValidationError("markdown 必须是字符串");
  if (markdown.trim().length === 0) throw new PayloadValidationError("markdown 不能为空");
  if (markdown.length > MARKDOWN_MAX_CHARS) throw new PayloadValidationError(`markdown 超长（>${MARKDOWN_MAX_CHARS}）`);
  const title = optionalString(input["title"], "title", MARKDOWN_TITLE_MAX_CHARS);
  const subtitle = optionalString(input["subtitle"], "subtitle", MARKDOWN_SUBTITLE_MAX_CHARS);
  const footer = optionalString(input["footer"], "footer", MARKDOWN_FOOTER_MAX_CHARS);
  const rawTheme = input["theme"];
  const theme = rawTheme === undefined || rawTheme === null ? "dark" : rawTheme;
  if (typeof theme !== "string" || !THEMES.includes(theme)) throw new PayloadValidationError("theme 仅支持 light | dark");
  const images = normalizeImages(input["images"]);
  return { markdown, title, subtitle, footer, theme, images };
}

/* ───────────── 代码高亮（单遍组合正则 tokenizer） ───────────── */

const KEYWORDS = Object.freeze([
  // 通用 / C 系
  "auto", "break", "case", "catch", "class", "const", "continue", "default", "delete", "do", "else", "enum", "extern", "false", "for", "friend",
  "goto", "if", "inline", "namespace", "new", "null", "override", "private", "protected", "public", "return", "sizeof", "static", "struct",
  "switch", "template", "this", "throw", "true", "try", "typedef", "typename", "union", "unsigned", "using", "virtual", "void", "while",
  // JS / TS
  "async", "await", "export", "extends", "from", "function", "get", "implements", "import", "in", "instanceof", "interface", "let", "of",
  "package", "readonly", "set", "super", "type", "var", "yield",
  // Python
  "and", "as", "def", "elif", "except", "finally", "global", "is", "lambda", "nonlocal", "not", "or", "pass", "print", "raise", "with",
  "False", "None", "True",
  // Rust / Go / Java / Kotlin / Swift
  "abstract", "final", "fn", "impl", "loop", "match", "mod", "mut", "pkg", "pub", "trait", "unsafe", "use", "where", "crate", "dyn", "ref", "move",
  "go", "chan", "defer", "func", "map", "range", "select", "var",
  // Shell / SQL / 其它
  "alias", "begin", "by", "create", "end", "fi", "function", "insert", "into", "local", "select", "table", "then", "until",
]);
const KEYWORD_ALTERNATION = KEYWORDS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const KEYWORD_RE = new RegExp(String.raw`\b(?:${KEYWORD_ALTERNATION})\b`, "g");

/**
 * 单遍组合正则：按位置从左到右扫描，每个位置按分组顺序尝试，先起始的 token 整体吞掉后面的同形字符——
 * 因此字符串里的 `//` / `#` 不会当注释，注释里的引号不会当字符串，关键字只在词边界命中（`meaningful` 里的 `match` 不算）。
 * 分组：1 = 预处理 / 元信息；2 = 注释；3 = 字符串；4 = 数字；5 = 关键字。
 */
const TOKEN_RE = new RegExp(
  [
    String.raw`(^ {0,3}#[ \t]*(?:include|define|if|ifdef|ifndef|elif|else|endif|pragma|undef|error|line|warning)\b[^\n]*)`,
    String.raw`(\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<![\w&])#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?''')`,
    String.raw`("(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|` + "`(?:\\\\.|[^`\\\\])*`?" + String.raw`)`,
    String.raw`(\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b0[xX][0-9a-fA-F]+\b|\b0[bB][01]+\b)`,
    String.raw`(\b(?:${KEYWORD_ALTERNATION})\b)`,
  ].join("|"),
  "gm",
);
const TOKEN_CLASS_BY_GROUP = ["tok-meta", "tok-comment", "tok-str", "tok-num", "tok-kw"];

/** 代码块着色：非 token 文本与 token 文本均先 `escapeHtml`，token 再包一层 `<span class="tok-...">`。 */
export function highlightCode(code) {
  const src = String(code ?? "");
  let out = "";
  let last = 0;
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(src)) !== null) {
    if (m[0].length === 0) {
      TOKEN_RE.lastIndex += 1;
      continue;
    }
    if (m.index > last) out += escapeHtml(src.slice(last, m.index));
    let cls = "tok-kw";
    for (let g = 1; g <= TOKEN_CLASS_BY_GROUP.length; g += 1) {
      if (m[g] !== undefined) {
        cls = TOKEN_CLASS_BY_GROUP[g - 1];
        break;
      }
    }
    out += `<span class="${cls}">${escapeHtml(m[0])}</span>`;
    last = m.index + m[0].length;
  }
  out += escapeHtml(src.slice(last));
  return out;
}

/* ───────────── 行内渲染 ───────────── */

/** 行内代码占位符（私有区码点，正文几乎不可能出现；最后统一替换回 `<code>`）。 */
const CODE_SLOT_PREFIX = "\uE000";
const CODE_SLOT_RE = /\uE000(\d+)\uE001/g;
const CODE_SPAN_RE = /(`+)([\s\S]*?)\1/g;

function renderCodeSpan(ticks, body) {
  // 行内代码里的换行折成空格；两端各去一个空格（CommonMark）
  let text = body.replace(/\n/g, " ");
  if (text.length >= 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0) text = text.slice(1, -1);
  // 多反引号包裹时，内容首尾恰为一对反引号则剥离一层
  if (ticks.length > 1) {
    const pair = /^`([^`]*)`$/.exec(text);
    if (pair) text = pair[1];
  }
  return `<code>${escapeHtml(text)}</code>`;
}

/** 强调（作用于已转义文本；只包 `<strong>` / `<em>` / `<del>`，不引入任何属性或原始字符）。 */
function applyEmphasis(escaped) {
  let s = escaped;
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(?<![\w])__(?=\S)([\s\S]*?\S)__(?![\w])/g, "<strong>$1</strong>");
  s = s.replace(/\*(?=[^\s*])([^*]*?[^*\s])\*(?!\*)/g, "<em>$1</em>");
  s = s.replace(/(?<![\w])_(?=[^\s_])([^_]*?[^_\s])_(?![\w])/g, "<em>$1</em>");
  return s;
}

/** 图片：仅 `images[key]` 或合法 data: 内嵌，其余一律降级为纯文本标注（零外链）。 */
function renderImage(alt, rawSrc, images) {
  const src = String(rawSrc ?? "").trim();
  let dataUrl;
  if (DATA_URL_RE.test(src)) dataUrl = src;
  else {
    const key = normalizeImageKey(src);
    if (key && Object.prototype.hasOwnProperty.call(images, key)) {
      const v = images[key];
      if (typeof v === "string" && DATA_URL_RE.test(v)) dataUrl = v;
    }
  }
  const caption = alt.trim();
  if (!dataUrl) return `<span class="img-fallback">[图片未内嵌：${escapeHtml(caption || "image")}${src ? ` — ${escapeHtml(src)}` : ""}]</span>`;
  return `<figure class="md-img"><img src="${dataUrl}" alt="${escapeHtml(alt)}">${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ""}</figure>`;
}

/** 链接：仅作转义文本展示（不输出 `<a>`）；危险协议 / 相对地址同样只展示文本。 */
function renderLink(text, rawHref, images, depth) {
  const href = String(rawHref ?? "").trim();
  const inner = renderInline(text, images, depth + 1);
  if (/^(?:https?:\/\/|mailto:)/i.test(href) && !/[\s<>"']/.test(href)) {
    return `<span class="link-plain">${inner} <span class="link-url">(${escapeHtml(href)})</span></span>`;
  }
  return `<span class="link-fallback">${inner}${href ? ` <span class="link-url">(${escapeHtml(href)})</span>` : ""}</span>`;
}

/** 链接 / 图片目的地：非空白非括号字符，或一层平衡括号（`javascript:alert(1)` / 维基百科式 URL），可选 `"title"`。 */
const DEST_RE_SOURCE = String.raw`((?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"]*")?`;
/** 行内 token：图片 / 链接 / 裸 URL / 反斜杠转义（行内代码已在上一阶段抽成占位符）。只取 source，运行时按调用实例化。 */
const INLINE_RE = new RegExp(
  String.raw`!\[([^\]]*)\]\(${DEST_RE_SOURCE}\)|\[([^\]]+)\]\(${DEST_RE_SOURCE}\)|(https?:\/\/[^\s<>"'` + "`" + String.raw`]+)|(\\[\\` + "`" + String.raw`*_{}[\]()#+\-.!~|>])`,
  "g",
);

function renderInline(src, images, depth = 0) {
  if (depth > MAX_RECURSION_DEPTH) return escapeHtml(src);
  /** @type {string[]} */
  const slots = [];
  const staged = String(src ?? "").replace(CODE_SPAN_RE, (_all, ticks, body) => {
    slots.push(renderCodeSpan(ticks, body));
    return `${CODE_SLOT_PREFIX}${slots.length - 1}\uE001`;
  });
  let out = "";
  let last = 0;
  // 每次调用用局部正则实例：renderLink → renderInline 递归会重置共享实例的 lastIndex，导致外层循环从头重扫无限追加
  const re = new RegExp(INLINE_RE.source, "g");
  let m;
  while ((m = re.exec(staged)) !== null) {
    if (m.index === last && m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    if (m.index > last) out += applyEmphasis(escapeHtml(staged.slice(last, m.index)));
    const [full, imgAlt, imgSrc, linkText, linkHref, autolink, esc] = m;
    if (imgAlt !== undefined) out += renderImage(imgAlt, imgSrc, images);
    else if (linkText !== undefined) out += renderLink(linkText, linkHref, images, depth);
    else if (autolink !== undefined) out += `<span class="link-plain">${escapeHtml(autolink)}</span>`;
    else if (esc !== undefined) out += escapeHtml(esc.slice(1));
    last = m.index + full.length;
  }
  if (last < staged.length) out += applyEmphasis(escapeHtml(staged.slice(last)));
  return out.replace(CODE_SLOT_RE, (_all, idx) => slots[Number(idx)] ?? "");
}

/* ───────────── 块级渲染 ───────────── */

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const LIST_ITEM_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TASK_RE = /^\[( |x|X)\]\s+(.*)$/;

function matchFence(line) {
  const m = FENCE_RE.exec(line);
  if (!m) return null;
  const marker = m[1][0];
  const len = m[1].length;
  const info = m[2].trim();
  if (marker === "~" && info.includes("`")) return null;
  return { marker, len, info };
}

function isClosingFence(line, open) {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(m && m[1][0] === open.marker && m[1].length >= open.len);
}

function matchListItem(line) {
  const m = LIST_ITEM_RE.exec(line);
  if (!m) return null;
  return { indent: m[1].length, ordered: /\d/.test(m[2][0]), text: m[3] };
}

/** 表格分隔行：`| :--- | :---: | ---: |` → 对齐数组；不是分隔行返回 null。 */
function parseTableDelimiter(line) {
  if (!line.includes("-") || !line.includes("|")) return null;
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  if (s.length === 0) return null;
  const cells = s.split("|").map((c) => c.trim());
  const aligns = [];
  for (const c of cells) {
    const m = /^(:?)-+(:?)$/.exec(c);
    if (!m) return null;
    aligns.push(m[1] && m[2] ? "center" : m[1] ? "left" : m[2] ? "right" : "");
  }
  return aligns;
}

/** 按未转义的 `|` 切分表格行（`\|` 保留给行内渲染还原），去首尾空格子。 */
function splitTableRow(line) {
  const cells = [];
  let cur = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      cur += ch + line[i + 1];
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  if (cells.length > 1 && cells[0].trim() === "") cells.shift();
  if (cells.length > 1 && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

function looksLikeBlockStart(line, nextLine) {
  if (matchFence(line) || HEADING_RE.test(line) || HR_RE.test(line) || BLOCKQUOTE_RE.test(line)) return true;
  if (matchListItem(line)) return true;
  if (nextLine !== undefined && line.includes("|") && parseTableDelimiter(nextLine)) return true;
  return false;
}

function renderListTree(nodes, images) {
  // 连续同类型（有序 / 无序）的兄弟分为一组，各自渲染为 <ol> / <ul>
  let out = "";
  let i = 0;
  while (i < nodes.length) {
    const ordered = nodes[i].ordered;
    const group = [];
    while (i < nodes.length && nodes[i].ordered === ordered) {
      group.push(nodes[i]);
      i += 1;
    }
    const tag = ordered ? "ol" : "ul";
    out += `<${tag}>`;
    for (const node of group) {
      const task = TASK_RE.exec(node.text);
      if (task) {
        const done = task[1] !== " ";
        out += `<li class="${done ? "task-done" : "task-todo"}"><span class="task-mark">${done ? "☑" : "☐"}</span> ${renderInline(task[2], images)}`;
      } else {
        out += `<li>${renderInline(node.text, images)}`;
      }
      if (node.children.length > 0) out += renderListTree(node.children, images);
      out += "</li>";
    }
    out += `</${tag}>`;
  }
  return out;
}

function renderListBlock(lines, images) {
  const items = [];
  for (const line of lines) {
    const m = matchListItem(line);
    if (m) {
      items.push({ indent: m.indent, ordered: m.ordered, text: m.text, children: [] });
      continue;
    }
    // 续行：并入当前最后一项
    if (items.length > 0) items[items.length - 1].text += `\n${line.trim()}`;
  }
  const root = { indent: -1, ordered: false, text: "", children: [] };
  const stack = [root];
  for (const it of items) {
    while (stack.length > 1 && stack[stack.length - 1].indent >= it.indent) stack.pop();
    const parent = stack[stack.length - 1];
    const node = { indent: it.indent, ordered: it.ordered, text: it.text, children: [] };
    parent.children.push(node);
    stack.push(node);
  }
  return renderListTree(root.children, images);
}

/** 收集列表块（含松散列表的空行与缩进续行），返回块内行与下一行索引。 */
function collectListLines(lines, i) {
  const out = [];
  let j = i;
  while (j < lines.length) {
    const line = lines[j];
    if (line.trim() === "") {
      let k = j + 1;
      while (k < lines.length && lines[k].trim() === "") k += 1;
      if (k >= lines.length) break;
      if (matchListItem(lines[k]) || /^ {1,}\S/.test(lines[k])) {
        j = k;
        continue;
      }
      break;
    }
    if (matchListItem(line) || /^ {1,}\S/.test(line)) {
      out.push(line);
      j += 1;
      continue;
    }
    break;
  }
  return { lines: out, next: j };
}

function renderBlocks(lines, images, depth = 0) {
  if (depth > MAX_RECURSION_DEPTH) return `<p>${renderInline(lines.join("\n"), images)}</p>`;
  let out = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    // 围栏代码块
    const fence = matchFence(line);
    if (fence) {
      const body = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        if (isClosingFence(lines[j], fence)) break;
        body.push(lines[j]);
      }
      const lang = fence.info.split(/\s+/)[0] ?? "";
      const safeLang = /^[A-Za-z0-9_+#.-]{0,32}$/.test(lang) ? lang.toLowerCase() : "";
      out += `<pre data-lang="${escapeHtml(safeLang)}"><code class="language-${escapeHtml(safeLang)}">${highlightCode(body.join("\n"))}</code></pre>`;
      i = Math.min(j + 1, lines.length);
      continue;
    }
    // 标题
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      out += `<h${level}>${renderInline(heading[2], images)}</h${level}>`;
      i += 1;
      continue;
    }
    // 分割线
    if (HR_RE.test(line)) {
      out += "<hr>";
      i += 1;
      continue;
    }
    // 引用块：连续 `>` 行剥离前缀后递归
    if (BLOCKQUOTE_RE.test(line)) {
      const inner = [];
      let j = i;
      for (; j < lines.length && BLOCKQUOTE_RE.test(lines[j]); j += 1) inner.push(lines[j].replace(/^ {0,3}> ?/, ""));
      out += `<blockquote>${renderBlocks(inner, images, depth + 1)}</blockquote>`;
      i = j;
      continue;
    }
    // 表格：当前行含 | 且下一行是分隔行
    const nextLine = lines[i + 1];
    if (line.includes("|") && nextLine !== undefined) {
      const aligns = parseTableDelimiter(nextLine);
      if (aligns) {
        const header = splitTableRow(line);
        const rows = [];
        let j = i + 2;
        for (; j < lines.length; j += 1) {
          if (lines[j].trim() === "" || !lines[j].includes("|")) break;
          rows.push(splitTableRow(lines[j]));
        }
        const cell = (tag, text, idx) => {
          const align = aligns[idx] ?? "";
          const style = align ? ` style="text-align:${align}"` : "";
          return `<${tag}${style}>${renderInline(text ?? "", images)}</${tag}>`;
        };
        const cols = Math.max(header.length, aligns.length);
        out += "<table><thead><tr>";
        for (let c = 0; c < cols; c += 1) out += cell("th", header[c], c);
        out += "</tr></thead>";
        if (rows.length > 0) {
          out += "<tbody>";
          for (const row of rows) {
            out += "<tr>";
            for (let c = 0; c < cols; c += 1) out += cell("td", row[c], c);
            out += "</tr>";
          }
          out += "</tbody>";
        }
        out += "</table>";
        i = j;
        continue;
      }
    }
    // 列表
    if (matchListItem(line)) {
      const block = collectListLines(lines, i);
      out += renderListBlock(block.lines, images);
      i = block.next;
      continue;
    }
    // 段落
    const para = [line];
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      if (lines[j].trim() === "") break;
      if (looksLikeBlockStart(lines[j], lines[j + 1])) break;
      para.push(lines[j]);
    }
    out += `<p>${renderInline(para.join("\n"), images)}</p>`;
    i = j;
  }
  return out;
}

/** Markdown 正文（块级）→ HTML 片段。CRLF 统一为 LF。 */
export function renderMarkdownBody(markdown, images = {}) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  return renderBlocks(lines, isPlainObject(images) ? images : {});
}

/* ───────────── 样式（亮暗双主题；零 url() / @import） ───────────── */

const STYLE = `
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { width: ${MARKDOWN_RENDER_WIDTH_CSS}px; background: #1b1d23; color: #e8e8ea; font-family: "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; font-size: 15px; line-height: 1.75; -webkit-font-smoothing: antialiased; }
html[data-theme="light"] body { background: #ffffff; color: #1f2328; }
.card { padding: 22px 26px 22px; }
.card-head { padding-bottom: 10px; margin-bottom: 14px; border-bottom: 1px solid #30343d; }
html[data-theme="light"] .card-head { border-color: #d0d7de; }
.card-title { margin: 0; font-size: 20px; font-weight: 700; line-height: 1.4; }
.card-subtitle { margin: 4px 0 0; font-size: 13px; color: #9aa0a6; }
html[data-theme="light"] .card-subtitle { color: #57606a; }
.card-footer { margin-top: 16px; padding-top: 10px; border-top: 1px solid #30343d; font-size: 12px; color: #8b9097; }
html[data-theme="light"] .card-footer { border-color: #d0d7de; color: #6e7781; }
.md-body { word-break: normal; overflow-wrap: anywhere; }
.md-body > :first-child { margin-top: 0; }
.md-body > :last-child { margin-bottom: 0; }
.md-body h1, .md-body h2, .md-body h3, .md-body h4, .md-body h5, .md-body h6 { margin: 1.1em 0 0.5em; font-weight: 700; line-height: 1.35; }
.md-body h1 { font-size: 22px; padding-bottom: 0.3em; border-bottom: 1px solid #30343d; }
.md-body h2 { font-size: 19px; padding-bottom: 0.25em; border-bottom: 1px solid #30343d; }
.md-body h3 { font-size: 17px; }
.md-body h4 { font-size: 16px; }
.md-body h5 { font-size: 15px; }
.md-body h6 { font-size: 14px; color: #9aa0a6; }
html[data-theme="light"] .md-body h1, html[data-theme="light"] .md-body h2 { border-color: #d0d7de; }
html[data-theme="light"] .md-body h6 { color: #57606a; }
.md-body p { margin: 0 0 0.9em; }
.md-body code { font-family: "Noto Sans Mono CJK SC", "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace; font-size: 0.9em; background: #262a33; color: #ffb86c; padding: 0.1em 0.4em; border-radius: 4px; }
html[data-theme="light"] .md-body code { background: #f3f4f6; color: #b35900; }
.md-body pre { margin: 0 0 1em; padding: 14px 16px; background: #15171c; border: 1px solid #2b2f38; border-radius: 10px; overflow: hidden; white-space: pre-wrap; word-break: normal; overflow-wrap: anywhere; font-size: 13px; line-height: 1.6; }
html[data-theme="light"] .md-body pre { background: #f6f8fa; border-color: #d0d7de; }
.md-body pre code { background: transparent; color: #e8e8ea; padding: 0; font-size: inherit; }
html[data-theme="light"] .md-body pre code { color: #1f2328; }
.tok-kw { color: #ff7ab2; }
.tok-str { color: #8be28b; }
.tok-comment { color: #7f858f; font-style: italic; }
.tok-num { color: #82aaff; }
.tok-meta { color: #c792ea; }
html[data-theme="light"] .tok-kw { color: #cf222e; }
html[data-theme="light"] .tok-str { color: #0a3069; }
html[data-theme="light"] .tok-comment { color: #6e7781; }
html[data-theme="light"] .tok-num { color: #0550ae; }
html[data-theme="light"] .tok-meta { color: #8250df; }
.md-body blockquote { margin: 0 0 1em; padding: 2px 0 2px 14px; border-left: 4px solid #444a55; color: #b6bac2; }
html[data-theme="light"] .md-body blockquote { border-color: #d0d7de; color: #57606a; }
.md-body blockquote > :last-child { margin-bottom: 0; }
.md-body hr { border: 0; border-top: 1px solid #30343d; margin: 1.2em 0; }
html[data-theme="light"] .md-body hr { border-color: #d0d7de; }
.md-body ul, .md-body ol { margin: 0 0 0.9em; padding-left: 1.6em; }
.md-body li { margin: 0.15em 0; }
.md-body li > ul, .md-body li > ol { margin: 0.15em 0 0; }
.task-mark { font-family: "Noto Color Emoji", "Noto Sans CJK SC", sans-serif; margin-right: 2px; }
li.task-done > .task-mark { color: #8be28b; }
.md-body table { border-collapse: collapse; width: 100%; margin: 0 0 1em; font-size: 14px; }
.md-body th, .md-body td { border: 1px solid #30343d; padding: 6px 10px; vertical-align: top; text-align: left; }
.md-body th { background: #262a33; font-weight: 700; }
html[data-theme="light"] .md-body th, html[data-theme="light"] .md-body td { border-color: #d0d7de; }
html[data-theme="light"] .md-body th { background: #f6f8fa; }
.md-body .md-img { margin: 0 0 1em; text-align: center; }
.md-body .md-img img { max-width: 100%; height: auto; border-radius: 6px; display: inline-block; }
.md-body figcaption { font-size: 12px; color: #9aa0a6; margin-top: 4px; }
html[data-theme="light"] .md-body figcaption { color: #57606a; }
.img-fallback, .link-plain, .link-fallback { color: #9aa0a6; font-size: 0.95em; }
.img-fallback { display: inline-block; padding: 2px 8px; border: 1px dashed #444a55; border-radius: 6px; }
.link-url { overflow-wrap: anywhere; }
html[data-theme="light"] .img-fallback, html[data-theme="light"] .link-plain, html[data-theme="light"] .link-fallback { color: #57606a; }
.truncated-tip { position: fixed; left: 0; right: 0; bottom: 0; z-index: 999; padding: 8px 0; text-align: center; font-size: 13px; color: #ffffff; background: rgba(0, 0, 0, 0.72); }
`;

/**
 * 把已校验 payload 渲染为完整 HTML 文档。
 * @param {{ markdown: string, title?: string, subtitle?: string, footer?: string, theme?: string, images?: Record<string, string> }} payload
 * @param {{ truncated?: boolean }} [opts]
 */
export function renderMarkdownCardHtml(payload, opts = {}) {
  if (!isPlainObject(payload) || typeof payload.markdown !== "string") {
    throw new PayloadValidationError("renderMarkdownCardHtml 需要已校验 payload");
  }
  const theme = THEMES.includes(payload.theme) ? payload.theme : "dark";
  const images = isPlainObject(payload.images) ? payload.images : {};
  const body = renderMarkdownBody(payload.markdown, images);
  const head = payload.title !== undefined || payload.subtitle !== undefined
    ? `<header class="card-head">${payload.title !== undefined ? `<h1 class="card-title">${escapeHtml(payload.title)}</h1>` : ""}${payload.subtitle !== undefined ? `<p class="card-subtitle">${escapeHtml(payload.subtitle)}</p>` : ""}</header>`
    : "";
  const footer = payload.footer !== undefined ? `<footer class="card-footer">${escapeHtml(payload.footer)}</footer>` : "";
  const tip = opts.truncated ? `<div class="truncated-tip">内容过长，已截断显示</div>` : "";
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP_HEADER}">
<meta name="viewport" content="width=${MARKDOWN_RENDER_WIDTH_CSS}">
<title>Markdown 卡片</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
${head}
<div class="md-body">
${body}
</div>
${footer}
</main>
${tip}
</body>
</html>
`;
}
