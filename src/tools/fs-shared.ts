/**
 * 主人身份闸与仓库敏感路径封禁的共享 helper（2026-12-21 统一 Agent 沙盒基座：旧宿主 read / write / grep / tree
 * 及其内核 execRepoFsKernel 已整体退役，read / write / edit / grep / bash 五件套 100% 经 HTTP 发往无网
 * yugang-sandbox sidecar，宿主不再提供任何仓库磁盘读写能力）。
 *
 * 本文件只保留仍被 look / config / watch / meme_* / draw_remote / egress / subagents 复用的部分：
 *  - isBlockedRepoPath / fenceReadablePath：媒体与仓库读路径的敏感目录封禁与符号链接围栏（封禁基线不变）；
 *  - SAND_ROOT：鱼的草稿区 /tmp/yugang，sandbox_import 永久封禁的绝对根之一；
 *  - 主人身份闸：mastersOf / isTriggeredByMaster / assertTriggeredByMaster / isMasterPrivateConversation / hasAnyMasterConfigured。
 * 这里不暴露任何模型可调的工具。
 */
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { LiveDoc } from "@earendil-works/pi-durable";
import { BROWSER_PROFILES_ROOT, REPO_ROOT, WECHAT_STATE_DIR } from "../paths.ts";
import { isMasterPrivateChat, isMasterUserOn, normalizeMasters, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { RoundTrigger, ToolPackageDeps } from "./types.ts";

/** 鱼的草稿区 /tmp/yugang：主人写给鱼的草稿，任何调用方（含主人）都不得把它导入会话沙盒（导出可经 say_media 流进群聊）。 */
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

/** 仓库内凭据与备份的相对形态（root 相对、小写折叠后判定——macOS 宿主 APFS 大小写不敏感经 bind mount 进容器后，
 *  `.ENV` / `CONFIG/AUTH.JSON` 与 `.env` / `config/auth.json` 是同一个文件，必须按折叠口径一并封禁，与 sandbox-shared.ts 的 fold 对齐）：
 *  任意层级的 `.env` / `.env.*`；
 *  `config/` 下（含子目录）的 `auth.json*`（如 auth.json.bak-20261114、auth.json.tmp）与任意 `*.bak*` 备份
 *  （如 models.json.bak、fish.config.bak-3）——只精确匹配 .env 与 auth.json 会漏掉编辑器 / 脚本留下的备份副本。 */
function isSecretRepoRelPath(rel: string): boolean {
  const segments = rel.toLowerCase().split(sep);
  const name = segments[segments.length - 1]!;
  if (name === ".env" || name.startsWith(".env.")) return true;
  if (!segments.slice(0, -1).includes("config")) return false;
  return name.startsWith("auth.json") || name.includes(".bak");
}

/** 仓库内敏感文件/目录判定：先按绝对路径封 BROWSER_PROFILES_ROOT / WECHAT_STATE_DIR（含 realpath，与 root 无关），
 *  再按 root 相对形态封 .env / .env.*、config/ 下的 auth.json* 与 *.bak*、.git / node_modules / var/* 等；根自身返回 false。 */
export function isBlockedRepoPath(root: string, full: string): boolean {
  const normRoot = resolve(root);
  const normFull = resolve(full);
  if (isUnderAnyBlockedRoot(normFull)) return true;
  if (normFull === normRoot || !normFull.startsWith(normRoot + sep)) return false;
  const rel = normFull.slice(normRoot.length + 1);
  const first = rel.split(sep)[0];
  if (first === ".git" || first === "node_modules" || first === ".trash" || first === ".pi") return true;
  if (isSecretRepoRelPath(rel)) return true;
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
 * 已存在目标的符号链接围栏（媒体链与 look / draw_remote 共用，fail-closed）：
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

/** 会话是否主人私聊（config 等「仅主人私聊」工具的二次核对，fail closed）。 */
export function isMasterPrivateConversation(gate: MasterGateDeps, conversationId: string): boolean {
  const chatKey = gate.chatKeyOf?.(conversationId);
  return chatKey !== undefined && isMasterPrivateChat(mastersOf(gate), chatKey);
}

/**
 * 主人身份闸：本轮触发消息的 userId 必须是该会话平台的主人，机械判定，群友注入文本造不出别人的触发身份。
 * lockedMessage 由调用方从 prompts.messages["<tool>_locked"] 取（key 缺省时退化成 key 名）。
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
