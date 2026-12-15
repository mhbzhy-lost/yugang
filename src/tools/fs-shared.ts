/**
 * fs 工具组共享 helper：路径围栏、敏感目录封禁、二进制判定、审计日志与主人身份闸。
 *
 * read / grep / write 三个主人专属工具（各自 src/tools/<name>/tool.ts）共用这里；
 * 围栏与封禁只有这一份实现，三个工具不得各自漂移。这里不暴露任何模型可调的工具。
 *
 * 可读范围 = 仓库工作区 + /tmp/yugang（鱼的草稿区）；write 只能写 /tmp/yugang——仓库与本机配置的
 * 文件（含 config/models.json）由专门的管理工具改，不提供通用写入能力。
 * .env、config/auth.json、.git/、node_modules/、.trash/、.pi/、var/cliproxyapi/、var/browser-profiles/、var/wechat/ 一律硬封禁。全部操作打审计日志。
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { LiveDoc } from "@earendil-works/pi-durable";
import { BROWSER_PROFILES_ROOT, REPO_ROOT, WECHAT_STATE_DIR } from "../paths.ts";
import { isMasterPrivateChat, isMasterUserOn, normalizeMasters, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { RoundTrigger, ToolPackageDeps } from "./types.ts";

export const READ_CAP = 32_000;
export const WRITE_CAP = 1_000_000;
export const BIN_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".db", ".db-wal", ".db-shm", ".zip", ".node", ".asar"]);

/** 鱼的草稿区：write 唯一能写的地方，read / grep 额外可读。 */
export const SAND_ROOT = resolve("/tmp", "yugang");

/** 按绝对路径封禁的敏感目录：不管 root 是什么、也不管路径有没有绕过符号链接，只要落在这几个目录（含 realpath）内一律封禁。
 *  BROWSER_PROFILES_ROOT 可被 BROWSER_PROFILES_ROOT 环境变量改写、WECHAT_STATE_DIR 随 YUGANG_HOME 改写，
 *  只按仓库相对前缀封会漏掉改写后的位置（YUGANG_HOME=<仓库>/data 时 data/wechat 就能被 read）；
 * 仓库里 var/wechat 若是指向别处的符号链接，只按 realpath(root) 比较也会漏掉链接指向的真实目录。 */
const BLOCKED_ABSOLUTE_ROOTS: readonly string[] = [BROWSER_PROFILES_ROOT, WECHAT_STATE_DIR];

/** 仓库内按相对路径封禁的前缀（root 相对，与具体 root 无关）：var/cliproxyapi 订阅制渠道凭据、
 *  var/browser-profiles 浏览器登录态、var/wechat 微信 iLink 游标与 context_token。 */
const BLOCKED_REPO_PREFIXES: readonly string[] = (() => {
  const prefixes = [join("var", "cliproxyapi"), join("var", "browser-profiles"), join("var", "wechat")];
  for (const absolute of BLOCKED_ABSOLUTE_ROOTS) {
    const rel = relative(REPO_ROOT, absolute);
    if (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(".." + sep) &&
      !isAbsolute(rel) &&
      !prefixes.includes(rel)
    ) {
      prefixes.push(rel);
    }
  }
  return prefixes;
})();

/** 创建工具时确保草稿区存在（原 fs 工具组的启动行为；幂等）。 */
export function ensureSandRoot(): void {
  mkdirSync(SAND_ROOT, { recursive: true });
}

/** 仓库内敏感文件/目录判定：先按绝对路径封 BROWSER_PROFILES_ROOT / WECHAT_STATE_DIR（含 realpath，与 root 无关），
 *  再按 root 相对前缀封 .env / config/auth.json / .git / node_modules / var/* 等；根自身返回 false。 */
export function isBlockedRepoPath(root: string, full: string): boolean {
  const normRoot = resolve(root);
  const normFull = resolve(full);
  if (isUnderAnyBlockedRoot(normFull)) return true;
  if (normFull === normRoot || !normFull.startsWith(normRoot + sep)) return false;
  const rel = normFull.slice(normRoot.length + 1);
  const first = rel.split(sep)[0];
  if (rel === ".env" || rel === join("config", "auth.json")) return true;
  if (first === ".git" || first === "node_modules" || first === ".trash" || first === ".pi") return true;
  for (const prefix of BLOCKED_REPO_PREFIXES) {
    if (rel === prefix || rel.startsWith(prefix + sep)) return true;
  }
  return false;
}

/** 路径是否落在任一绝对封禁根内：字面前缀、封禁根的 realpath、以及路径自身 realpath 三路都比（符号链接两头都堵）。 */
function isUnderAnyBlockedRoot(normFull: string): boolean {
  for (const blockedRoot of BLOCKED_ABSOLUTE_ROOTS) {
    if (normFull === blockedRoot || normFull.startsWith(blockedRoot + sep)) return true;
    const realBlocked = realRootOf(blockedRoot);
    if (!realBlocked) continue;
    if (normFull === realBlocked || normFull.startsWith(realBlocked + sep)) return true;
    const realFull = realRootOf(normFull);
    if (realFull && (realFull === realBlocked || realFull.startsWith(realBlocked + sep))) return true;
  }
  return false;
}

/** 仓库内相对路径；越界与敏感文件/目录返回 null。 */
export function resolveInside(root: string, raw: string): string | null {
  const normRoot = resolve(root);
  const full = resolve(normRoot, raw);
  if (full === normRoot || !full.startsWith(normRoot + sep)) return null;
  if (isBlockedRepoPath(normRoot, full)) return null;
  return full;
}

/** `/tmp/yugang` 内的绝对路径；越界返回 null。 */
export function withinSand(raw: string): string | null {
  const full = resolve(raw);
  if (full === SAND_ROOT || full.startsWith(SAND_ROOT + sep)) return full;
  return null;
}

/** 符号链接围栏的结果：ok 时 real 是解算后的真实路径，调用方应尽量以它继续读写。 */
export type LinkFenceResult = { ok: true; real: string } | { ok: false; reason: "missing" | "link" | "outside" };

function realRootOf(root: string): string | null {
  try {
    return realpathSync(root);
  } catch {
    return null; // 根本身不可解算：fail-closed
  }
}

function insideRealRoot(realRoot: string, real: string): boolean {
  return real === realRoot || real.startsWith(realRoot + sep);
}

/**
 * 已存在目标的符号链接围栏（read / grep / tree 与媒体链共用，fail-closed）：
 * - 目标不存在 → missing；
 * - 最终分量本身是符号链接 → link（一律不跟随，哪怕指向允许根内）；
 * - realpath（中间目录链接一并解算）落在允许根之外 → outside。
 * 比较用 realpath(root)：macOS 的 /tmp、/var 本身就是符号链接，lexical 比较会误判。
 */
export function fenceReadablePath(root: string, full: string): LinkFenceResult {
  const realRoot = realRootOf(root);
  if (!realRoot) return { ok: false, reason: "outside" };
  let st;
  try {
    st = lstatSync(full);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "link" };
  let real: string;
  try {
    real = realpathSync(full);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!insideRealRoot(realRoot, real)) return { ok: false, reason: "outside" };
  if (isBlockedRepoPath(realRoot, real)) return { ok: false, reason: "outside" };
  return { ok: true, real };
}

/**
 * 新建路径的符号链接围栏（write 草稿区）：目标可能尚不存在，不能直接 realpath。
 * - 路径上任何已存在的分量是符号链接 → link（不跟随）；
 * - 最近的已存在祖先的 realpath 落在允许根之外 → outside（新建件会落进链接指向的位置）；
 * - 最终分量已存在时同样被 walk 覆盖：是链接 → link，realpath 越界 → outside。
 */
export function fenceWritablePath(root: string, full: string): LinkFenceResult {
  const realRoot = realRootOf(root);
  if (!realRoot) return { ok: false, reason: "outside" };
  const rel = relative(root, full);
  if (rel === "") return { ok: false, reason: "outside" };
  let deepest = root; // 最近的已存在祖先；目标不存在时以它的 realpath 作落点校验
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      break; // 不存在：更深的分量必然也不存在，deepest 就是最近的已存在祖先
    }
    if (st.isSymbolicLink()) return { ok: false, reason: "link" };
    deepest = cur;
  }
  let real: string;
  try {
    real = realpathSync(deepest);
  } catch {
    return { ok: false, reason: "outside" };
  }
  if (!insideRealRoot(realRoot, real)) return { ok: false, reason: "outside" };
  if (isBlockedRepoPath(realRoot, real)) return { ok: false, reason: "outside" };
  return { ok: true, real };
}

export interface ResolvedPath {
  full: string;
  /** 审计与错误里显示的名字：仓库内是相对路径，草稿区是绝对路径。 */
  label: string;
}

/** read / grep：相对路径按仓库解析，绝对路径只认 /tmp/yugang。 */
export function resolveReadable(root: string, raw: string): ResolvedPath | null {
  if (isAbsolute(raw)) {
    const full = withinSand(raw);
    return full ? { full, label: full } : null;
  }
  const full = resolveInside(root, raw);
  return full ? { full, label: full.slice(root.length + 1) } : null;
}

/** write：相对路径按 /tmp/yugang 解析，绝对路径也只认 /tmp/yugang。 */
export function resolveWritable(raw: string): ResolvedPath | null {
  const full = isAbsolute(raw) ? withinSand(raw) : withinSand(resolve(SAND_ROOT, raw));
  return full ? { full, label: full } : null;
}

/** 审计日志：全部 fs 操作一行一条，不落盘、只进进程控制台。 */
export function audited(op: string, rel: string, extra = ""): void {
  console.log(`[鱼缸] fs ${op} ${rel}${extra ? ` ${extra}` : ""}`);
}

/** defineTool execute 里身份闸需要的最小 api 形状（LiveDoc 快照）。 */
export interface SnapshotApi {
  conversationId: string;
  snapshot: (doc: unknown, id: string, context: unknown) => Promise<unknown>;
}

/** 主人身份闸依赖的最小 deps 面：旧 master 字符串 / 多平台 masters 二选一，chatKeyOf 决定会话平台。 */
export type MasterGateDeps = Pick<ToolPackageDeps, "master" | "masters" | "chatKeyOf" | "triggerOf">;

/** 归一化后的主人映射：多平台 masters 与旧单字符串 master（视作 QQ 主人）合并，masters 里的非空值优先；
 *  空串一律剔除（`{ masters: {}, master: "1001" }` 仍保留 QQ 主人，`{ qq: "" }` 不会误注册主人工具）。 */
export function mastersOf(gate: { master?: string; masters?: MasterMap }): MasterMap {
  return { ...normalizeMasters(gate.master), ...normalizeMasters(gate.masters) };
}

/**
 * 触发者是否主人（多平台全链路统一口径）：会话平台由 chatKeyOf(conversationId) 解析，
 * 按该平台主人号严格比对；平台不可判定时只在恰好配了一个平台的主人时按它比对，否则 false。
 * 异步子代理回注轮（kind=subagent_result）一律拒绝：它的 trigger.userId 必空，且摘要来自外部资料，
 * 不得在回注轮调用任何主人专属工具（防提示词注入提权）。
 */
export function isTriggeredByMaster(gate: MasterGateDeps, conversationId: string, trigger: RoundTrigger | undefined): boolean {
  if (trigger === undefined || trigger.userId === undefined) return false;
  if (trigger.kind === "subagent_result") return false;
  const chatKey = gate.chatKeyOf?.(conversationId);
  return isMasterUserOn(mastersOf(gate), chatKey === undefined ? undefined : platformOfChatKey(chatKey), trigger.userId);
}

/** 会话是否主人私聊（config / ammo_submit 等「仅主人私聊」工具的二次核对，fail closed）。 */
export function isMasterPrivateConversation(gate: MasterGateDeps, conversationId: string): boolean {
  const chatKey = gate.chatKeyOf?.(conversationId);
  return chatKey !== undefined && isMasterPrivateChat(mastersOf(gate), chatKey);
}

/**
 * 主人身份闸：本轮触发消息的 userId 必须是该会话平台的主人，机械判定，群友注入文本造不出别人的触发身份。
 * lockedMessage 由调用方从 prompts.messages["fs_locked"] 取（key 缺省时退化成 key 名）。
 */
export async function assertTriggeredByMaster(
  gate: MasterGateDeps,
  api: SnapshotApi,
  context: unknown,
  lockedMessage: string,
): Promise<void> {
  const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
    | { run?: { inputs?: unknown[] } }
    | undefined;
  const round = live?.run?.inputs?.[0];
  const trigger = round !== undefined ? gate.triggerOf?.(round) : undefined;
  if (!isTriggeredByMaster(gate, api.conversationId, trigger)) throw new Error(lockedMessage);
}

/** 是否配置了任一平台的主人（主人专属工具的注册闸）：多平台 masters 优先，旧单字符串视作 QQ 主人。 */
export function hasAnyMasterConfigured(deps: { master?: string; masters?: MasterMap }): boolean {
  return Object.values(mastersOf(deps)).length > 0;
}
