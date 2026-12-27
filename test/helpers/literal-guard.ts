/**
 * 模型输入硬编码防回流扫描器（仅测试侧使用；`src/` 严禁引入 devDependency `typescript`）。
 *
 * 遍历 `src` 下全部 `.ts` 的字符串字面量与模板分段，命中下列任一规则即判违规：
 *   - 含 ≥2 个汉字；或
 *   - 长度 ≥60 字符且含 ≥8 个英文词的自然语言指令句。
 * 四层排除（任一命中即不计违规）：
 *   1. 语法排除：注释、导入/导出路径、类型位字面量、正则字面量与 `new RegExp(...)` 参数、SQL/PRAGMA、
 *      URL / `Mozilla/5.0` UA、显式日志调用参数；
 *   2. 文件级纯非模型域 `EXEMPT_NON_MODEL_FILES`；
 *   3. 节点级行内注解 `// literal-guard: data|human|protocol <理由>`（只豁免紧随其后的一条语句 / 声明）；
 *   4. 结构化棘轮白名单 `literal-guard.allow.json`（按 `file` + 字面量 sha1 登记，只减不增）。
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";

export type LiteralGuardCategory = "data" | "human" | "protocol";

export interface AllowEntry {
  file: string;
  sha1: string;
  category: LiteralGuardCategory;
  reason: string;
  preview: string;
}

export interface ExemptNonModelFile {
  /** 相对仓库根的路径或 glob（`*` 单段、`**` 跨段）。 */
  glob: string;
  /** 一句话理由：为何该文件的全部字面量都不进任何 LLM 输入。 */
  reason: string;
}

export interface LiteralViolation {
  file: string;
  line: number;
  column: number;
  /** `han`：≥2 汉字；`english`：长英文自然语言句。 */
  kind: "han" | "english";
  /** 字面量文本（已去首尾空白，截断至 200 字符）。 */
  text: string;
  preview: string;
  /** 完整字面量文本（去首尾空白）的 sha1，allow.json 按 (file, sha1) 对账。 */
  sha1: string;
  /** 命中行内注解或 allow.json 时的类别。 */
  category?: LiteralGuardCategory;
}

export interface LiteralGuardOptions {
  /** 覆盖默认 allow.json（测试构造 bogus 条目用）。 */
  allowEntries?: AllowEntry[];
}

export interface LiteralGuardReport {
  /** 全部命中（含已豁免）。 */
  violations: LiteralViolation[];
  /** 既无行内注解也未登记 allow.json 的违规。 */
  unallowedViolations: LiteralViolation[];
  /** allow.json 中在 `src/` 已不再命中的条目（棘轮只减不增）。 */
  staleAllowEntries: AllowEntry[];
  /** 命中 allow.json 的字面量次数。 */
  allowedHits: number;
  /** 命中行内注解的字面量次数。 */
  annotatedHits: number;
}

const HAN_RE = /\p{Script=Han}/gu;
const HAN_MIN = 2;
const ENGLISH_MIN_LENGTH = 60;
const ENGLISH_MIN_WORDS = 8;
const PREVIEW_MAX = 80;
/** 仅匹配真实多词 SQL / PRAGMA 句式；单首词（Select / Create / With / Explain …）不再误放行英文提示词。 */
const SQL_RE =
  /^\s*(?:select\b[\s\S]*?\bfrom\b|insert\s+(?:or\s+\w+\s+)?into\b|update\s+[\w."`]+\s+set\b|delete\s+from\b|create\s+(?:unique\s+)?(?:temp(?:orary)?\s+)?(?:table|index|view|trigger)\b|alter\s+table\b|drop\s+(?:table|index|view|trigger)\b|pragma\s+\S+\s*(?:=|\()|begin\s+(?:deferred|immediate|exclusive)\b|group\s+by\b|with\s+\w+\s+as\s*\(|explain\s+query\s+plan\b|(?:commit|rollback|vacuum|attach|detach)\s*;?\s*$)/i;
const URL_RE = /^(?:https?|wss?|file|data):\/\//i;
const UA_RE = /^Mozilla\/5\.0\b/;
const PATH_RE = /^(?:\.{1,2}\/|\/|node:)/;
const ANNOTATION_RE = /\/\/\s*literal-guard:\s*(\S+)(?:[ \t]+([^\n]*))?/;
const LOG_CALLEE_RE =
  /^(?:console\.\w+|[\w$]+\.logger\.\w+|[\w$]+\.(?:log|warn|info|debug|trace|error)|log[A-Z]\w*|log|warn|info|debug|trace)$/;

export const ALLOW_FILE = new URL("./literal-guard.allow.json", import.meta.url);

/**
 * 文件级纯非模型域：仅限审计确认不进任何 LLM 输入的文件。新增条目必须写明理由并经人工审查。
 */
export const EXEMPT_NON_MODEL_FILES: readonly ExemptNonModelFile[] = [
  { glob: "src/prompt/**", reason: "prompt 加载器：只读取与渲染托管文案，自身不含模型可见文本" },
  { glob: "src/records/**", reason: "原话簿 / 用量 / 审计记录的只读查询层，文案只进 CLI 与日志" },
  { glob: "src/lib/**", reason: "通用基础设施（fs / http / abort / redact），报错只面向日志与运维" },
  { glob: "src/model/config-schema.ts", reason: "models.json 启动期配置校验，报错只给运维" },
  { glob: "src/model/config.ts", reason: "models.json 启动期配置校验，报错只给运维" },
  { glob: "src/model/models.ts", reason: "模型配置解析与降级，报错只给日志" },
  { glob: "src/model/quota.ts", reason: "额度查询输出只进 CLI 与日志" },
  { glob: "src/model/fallback.ts", reason: "熔断与降级日志，不进模型" },
  { glob: "src/browser/login-sync.ts", reason: "浏览器登录态同步 CLI，文案只给人" },
  { glob: "src/tools/loader.ts", reason: "工具包启动期装配校验，报错只给运维日志" },
  { glob: "src/tools/manifest.ts", reason: "工具包四件套启动期校验，报错只给运维日志" },
  { glob: "src/egress/policy.ts", reason: "出站文本切段规则与日志，不进模型" },
  { glob: "src/egress/rhetoric.ts", reason: "出口修辞检测正则与日志标签，不进模型" },
  { glob: "src/egress/style-hint.ts", reason: "离线风格回放统计，文案只进 CLI" },
  { glob: "src/commands/admin.ts", reason: "主人管理指令，回执直发人类不进模型" },
  { glob: "src/commands/help.ts", reason: "/help 回执直发人类" },
  { glob: "src/commands/watch.ts", reason: "关注列表指令回执直发人类" },
  { glob: "src/commands/screenshot.ts", reason: "/截图 指令回执直发人类" },
  { glob: "src/commands/worker.ts", reason: "/do 回执经独立出站通道直发人类" },
  { glob: "src/app/lifecycle.ts", reason: "启动 / 停止期日志" },
  { glob: "src/app/emit.ts", reason: "出站队列装配，仅日志" },
  { glob: "src/sandbox/server.ts", reason: "沙盒容器侧：容器内无 prompt/ 挂载，只返英文机器码" },
  { glob: "src/sandbox/workspace.ts", reason: "沙盒容器侧：容器内无 prompt/ 挂载，只返英文机器码" },
  { glob: "src/sandbox/fs-ops.ts", reason: "沙盒容器侧：容器内无 prompt/ 挂载，只返英文机器码" },
  { glob: "src/sandbox/policy.ts", reason: "沙盒容器侧：容器内无 prompt/ 挂载，只返英文机器码" },
  { glob: "src/screenshot/faces.ts", reason: "QQ 表情真源词典（中文名 / 别名 → 官方 id）" },
  { glob: "src/fish-config.ts", reason: "fish.config.json 启动期校验，报错只给运维" },
  { glob: "src/fish-config-schema.ts", reason: "fish.config.json 字段 schema 启动期校验，报错只给运维" },
  { glob: "src/fish-config-download.ts", reason: "下载段热配置启动期校验，报错只给运维" },
  { glob: "src/news-config.ts", reason: "新闻源配置启动期校验，报错只给运维" },
  { glob: "src/memory/report.ts", reason: "记忆观测报表，只进 CLI 与日志" },
  { glob: "src/slang/report.ts", reason: "梗百科观测报表，只进 CLI 与日志" },
  { glob: "src/fish/prompt-inspect/**", reason: "prompt 路由矩阵审查 CLI，输出只给人" },
  { glob: "src/tools/characters.ts", reason: "角色卡启动期校验，报错只给运维" },
  { glob: "src/tools/draw/backends/**", reason: "ComfyUI 工作流模板契约与出图 tag 常量（进画图后端，不进 LLM）" },
  { glob: "src/commands/draw.ts", reason: "/draw 机械指令回执直发人类（RESET_TOKENS 为主人重置口令词表）" },
  { glob: "src/commands/download.ts", reason: "/download 机械指令回执直发人类" },
  { glob: "src/commands/eh.ts", reason: "/eh 机械指令回执（含解压密码提示）直发人类" },
  { glob: "src/commands/avscan.ts", reason: "/avscan 图片预处理回执直发人类" },
];

export function loadAllowEntries(): AllowEntry[] {
  const parsed: unknown = JSON.parse(readFileSync(ALLOW_FILE, "utf8"));
  if (!Array.isArray(parsed)) throw new Error(`${ALLOW_FILE.pathname}: 顶层必须是数组`);
  return parsed as AllowEntry[];
}

export function validateAllowEntries(entries: readonly AllowEntry[]): void {
  const seen = new Set<string>();
  for (const e of entries) {
    if (!e || typeof e !== "object") throw new Error(`allow.json: 非法条目 ${JSON.stringify(e)}`);
    if (e.category !== "data" && e.category !== "human" && e.category !== "protocol") {
      throw new Error(`allow.json: ${e.file} category 非法（仅 data | human | protocol，严禁模型提示词）: ${String(e.category)}`);
    }
    if (!/^src\/.+\.ts$/.test(e.file ?? "")) throw new Error(`allow.json: file 必须是 src/**/*.ts 相对路径: ${e.file}`);
    if (!/^[0-9a-f]{40}$/.test(e.sha1 ?? "")) throw new Error(`allow.json: sha1 非法: ${e.file}`);
    if (!e.reason?.trim()) throw new Error(`allow.json: 缺 reason: ${e.file}`);
    if (!e.preview) throw new Error(`allow.json: 缺 preview: ${e.file}`);
    const key = allowKey(e.file, e.sha1);
    if (seen.has(key)) throw new Error(`allow.json: 重复条目 ${key}`);
    seen.add(key);
  }
}

export function sha1Literal(text: string): string {
  return createHash("sha1").update(text.trim()).digest("hex");
}

function allowKey(file: string, sha1: string): string {
  return `${file}#${sha1}`;
}

function globToRegExp(glob: string): RegExp {
  const seg = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const anySeg = "[^/]*";
  // `**` 匹配跨目录（允许空），`*` 匹配单段内任意字符
  const parts = glob.split("**").map((part) => part.split("*").map(seg).join(anySeg));
  // `a/**` → `a(?:/.*)?`；`a/**/b.ts` → `a(?:/.*)?/b.ts`（允许零段）
  let pattern = parts[0]!.replace(/\/$/, "");
  for (const part of parts.slice(1)) pattern += `(?:/.*)?${part.replace(/^\//, "/")}`;
  return new RegExp(`^${pattern}$`);
}

export function isExemptNonModelFile(relPath: string): boolean {
  return EXEMPT_NON_MODEL_FILES.some((e) => globToRegExp(e.glob).test(relPath));
}

function countHan(text: string): number {
  return (text.match(HAN_RE) ?? []).length;
}

function countEnglishWords(text: string): number {
  const tokens = text.trim().split(/\s+/);
  let words = 0;
  for (const t of tokens) if (/^[A-Za-z][A-Za-z'’\-]*[.,;:!?']*$/.test(t)) words += 1;
  return words;
}

/** 行内注解：返回 Map<目标起始行, 类别>。注解行本身与其后第一条代码行均为目标起始行。 */
function collectAnnotations(sf: ts.SourceFile): Map<number, LiteralGuardCategory> {
  const out = new Map<number, LiteralGuardCategory>();
  const lineStarts = sf.getLineStarts();
  const lineText = (line: number) => {
    const s = lineStarts[line] ?? 0;
    const e = lineStarts[line + 1] ?? sf.text.length;
    return sf.text.slice(s, e);
  };
  for (let line = 0; line < lineStarts.length; line++) {
    const m = ANNOTATION_RE.exec(lineText(line));
    if (!m) continue;
    const category = m[1];
    const reason = (m[2] ?? "").trim();
    if (!isCategory(category) || !reason) continue; // 非法类别或缺理由：不豁免
    out.set(line, category);
    for (let next = line + 1; next < lineStarts.length; next++) {
      const t = lineText(next);
      if (!t.trim() || /^\s*\/\//.test(t)) continue;
      out.set(next, category);
      break;
    }
  }
  return out;
}

function isCategory(v: string): v is LiteralGuardCategory {
  return v === "data" || v === "human" || v === "protocol";
}

function calleeName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return `${expr.expression.getText()}.${expr.name.text}`;
  return undefined;
}

/** 判定字面量是否落在某祖先调用 / new 表达式的实参位置，并返回被调名。 */
function enclosingCallCallee(node: ts.Node): string | undefined {
  let cur: ts.Node = node;
  for (let p = node.parent; p; cur = p, p = p.parent) {
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(cur as ts.Expression)) {
      if (ts.isNewExpression(p)) return `new:${p.expression.getText()}`;
      return calleeName(p.expression) ?? p.expression.getText();
    }
    if (ts.isTemplateExpression(p) || ts.isTemplateSpan(p)) continue;
    // `console.warn(\`…\`.trim())`：日志实参先经 trim 再入参
    if (ts.isPropertyAccessExpression(p) && p.name.text === "trim") continue;
    // 穿过实参内部的包装（数组 / 对象 / 模板 / 括号 / 条件）继续向上，直到最近一层调用
    if (
      ts.isArrayLiteralExpression(p) ||
      ts.isObjectLiteralExpression(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isParenthesizedExpression(p) ||
      ts.isConditionalExpression(p) ||
      ts.isBinaryExpression(p) ||
      ts.isAsExpression(p)
    ) {
      continue;
    }
    // `new RegExp("a" + x)`：二元拼接已穿过；其余非实参上下文终止
    return undefined;
  }
  return undefined;
}

/** 语法层排除。 */
function isSyntacticallyExcluded(node: ts.StringLiteralLike, sf: ts.SourceFile): boolean {
  const text = node.text;
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return true;
  if (ts.isLiteralTypeNode(parent)) return true; // 类型位字面量（含枚举式联合），非运行时值
  if (ts.isImportTypeNode(parent)) return true;
  if (PATH_RE.test(text) && (ts.isCallExpression(parent) || text.endsWith(".ts") || text.includes("/"))) {
    // 动态 import / require 路径或仓库内文件路径
    if (ts.isCallExpression(parent) && (parent.expression.kind === ts.SyntaxKind.ImportKeyword || parent.expression.getText() === "require")) return true;
    if (!text.includes(" ") && !/[，。！？：]/.test(text)) return true;
  }
  if (SQL_RE.test(text)) return true;
  if (URL_RE.test(text) || UA_RE.test(text)) return true;
  const callee = enclosingCallCallee(node);
  if (callee) {
    if (callee === "RegExp" || callee === "new:RegExp" || /^new:[\w.]*RegExp$/.test(callee)) return true;
    if (LOG_CALLEE_RE.test(callee)) return true;
  }
  // 异常消息：throw 与 `new *Error(...)` 的文案默认只进日志 / 运维（模型边界层除外，见 MODEL_BOUNDARY_PREFIXES）
  const strictBoundary = STRICT_BOUNDARY_PREFIXES.some((p) => sf.fileName.startsWith(p));
  const outerBoundary = MODEL_BOUNDARY_PREFIXES.some((p) => sf.fileName.startsWith(p));
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isThrowStatement(p) && !strictBoundary && !isModelFacingThrow(p)) return true;
    if (ts.isNewExpression(p) && /Error$/.test(p.expression.getText())) {
      // 外围域（external / media / browser）仅对会被 catch 后回给模型的错误类从严；其余错误文案只进日志
      if (strictBoundary) return false;
      if (outerBoundary) return !MODEL_FACING_ERROR_CLASSES.has(p.expression.getText());
      return true;
    }
  }
  return false;
}
/** 模型边界层：这里的异常文案可能被 catch 后原样回给模型，不得享受异常消息豁免。 */
const STRICT_BOUNDARY_PREFIXES = ["src/tools/", "src/worker/", "src/subagents/"];
export const MODEL_BOUNDARY_PREFIXES = [...STRICT_BOUNDARY_PREFIXES, "src/external/", "src/media/", "src/browser/"];
/** 外围域里会被 catch 后把 message 原样回给模型 / 子代理的错误类：其文案按模型可见文本从严。 */
const MODEL_FACING_ERROR_CLASSES = new Set(["ImageFetchError"]);
function isModelFacingThrow(node: ts.ThrowStatement): boolean {
  const expr = node.expression;
  return ts.isNewExpression(expr) ? MODEL_FACING_ERROR_CLASSES.has(expr.expression.getText()) : false;
}

function classify(text: string): LiteralViolation["kind"] | undefined {
  if (countHan(text) >= HAN_MIN) return "han";
  if (text.length >= ENGLISH_MIN_LENGTH && countEnglishWords(text) >= ENGLISH_MIN_WORDS) return "english";
  return undefined;
}

function preview(text: string): string {
  const t = text.trim();
  return t.length > PREVIEW_MAX ? `${t.slice(0, PREVIEW_MAX - 1)}…` : t;
}

/**
 * 扫描单文件源码，返回全部违规（已应用语法排除、文件级豁免与行内注解；`options.allowEntries` 进一步标注类别）。
 */
export function scanSourceTextForEmbeddedPrompts(
  relPath: string,
  sourceText: string,
  options: LiteralGuardOptions = {},
): LiteralViolation[] {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (isExemptNonModelFile(normalized)) return [];
  const sf = ts.createSourceFile(normalized, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const annotations = collectAnnotations(sf);
  const allow = new Map<string, AllowEntry>();
  for (const e of options.allowEntries ?? []) allow.set(allowKey(e.file, e.sha1), e);

  const out: LiteralViolation[] = [];
  const visit = (node: ts.Node): void => {
    let literal: ts.StringLiteralLike | undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) literal = node;
    else if (
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      literal = node as unknown as ts.StringLiteralLike;
    }
    if (literal) {
      const text = literal.text;
      const kind = classify(text);
      if (kind && !isSyntacticallyExcluded(literal, sf)) {
        const { line, character } = sf.getLineAndCharacterOfPosition(literal.getStart(sf));
        let category = annotations.get(line);
        if (!category) {
          // 注解作用于整条语句：字面量落在本行或注解后首条语句的范围内均豁免
          for (let p: ts.Node | undefined = literal; p; p = p.parent) {
            if (ts.isSourceFile(p) || ts.isBlock(p) || ts.isArrowFunction(p) || ts.isFunctionLike(p)) break;
            if (ts.isStatement(p)) {
              category = annotations.get(sf.getLineAndCharacterOfPosition(p.getStart(sf)).line);
              break;
            }
          }
        }
        const entry = allow.get(allowKey(normalized, sha1Literal(text)));
        if (!category && entry) category = entry.category;
        const v: LiteralViolation = {
          file: normalized,
          line: line + 1,
          column: character + 1,
          kind,
          text: text.trim().slice(0, 200),
          preview: preview(text),
          sha1: sha1Literal(text),
        };
        if (category) v.category = category;
        out.push(v);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function listSourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.ts$/.test(name) && !/\.d\.ts$/.test(name)) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

/**
 * 全仓扫描：返回未登记违规与过期 allow 条目。
 */
export function scanEmbeddedPromptLiterals(srcRoot: string, options: LiteralGuardOptions = {}): LiteralGuardReport {
  const allowEntries = options.allowEntries ?? loadAllowEntries();
  validateAllowEntries(allowEntries);
  const exemptSet = new Set<string>();
  for (const e of EXEMPT_NON_MODEL_FILES) exemptSet.add(e.glob);
  void exemptSet;
  const violations: LiteralViolation[] = [];
  const hitKeys = new Set<string>();
  for (const abs of listSourceFiles(srcRoot)) {
    const relPath = relative(srcRoot, abs);
    if (relPath.startsWith("..")) continue;
    const posix = `src/${relPath.replace(/\\/g, "/")}`;
    if (isExemptNonModelFile(posix)) continue;
    const source = readFileSync(abs, "utf8");
    const hits = scanSourceTextForEmbeddedPrompts(posix, source, { allowEntries });
    for (const h of hits) {
      violations.push(h);
      const entry = allowEntries.find((e) => e.file === h.file && h.sha1 === e.sha1);
      if (entry) hitKeys.add(allowKey(entry.file, entry.sha1));
    }
  }
  const annotatedHits = violations.filter((v) => v.category && !allowEntries.some((e) => e.file === v.file && v.sha1 === e.sha1)).length;
  const staleAllowEntries = allowEntries.filter((e) => !hitKeys.has(allowKey(e.file, e.sha1)));
  const unallowedViolations = violations.filter((v) => !v.category);
  return {
    violations,
    unallowedViolations,
    staleAllowEntries,
    allowedHits: hitKeys.size,
    annotatedHits,
  };
}
