/**
 * 微信 iLink 协议的持久化状态（多平台计划 Task 5）。
 *
 * 两处落盘、口径分明：
 *   - **敏感**：`botToken` 等登录凭据只存 `config/auth.json` 的 `"wechat"` 键（与 provider api key
 *     同文件、互不干扰；文件恒 0600，其他 provider 条目原样保留，损坏的 JSON 绝不静默覆盖）。
 *   - **非敏感**：`getupdates` 游标与各会话 `context_token` 缓存存 `var/wechat/state.json`
 *     （该目录已列入宿主 fs 工具硬封禁清单）；丢了只是重新拉取 / 等对方再说一句话，不影响安全。
 *
 * 写入一律「同目录临时文件 + rename」原子替换；任何错误信息都不含 botToken。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AUTH_PATH, WECHAT_CURSOR_PATH } from "../../paths.ts";

export interface IlinkAuthRecord {
  botToken: string;
  ilinkBotId: string;
  ilinkUserId: string;
  apiBase: string;
  updatedAt: number;
}

export interface IlinkCursorState {
  /** getupdates 的全量上下文 buf：每次请求原样带回，丢了服务端会从头补发。 */
  getUpdatesBuf: string;
  /** 各会话（`platform:kind:id`）最近一次入站携带的 context_token，出站发送时回填。 */
  contextTokens: Record<string, string>;
}

export interface IlinkStateStoreOptions {
  authPath?: string;
  statePath?: string;
}

const AUTH_FILE_MODE = 0o600;
const STATE_FILE_MODE = 0o600;
const STATE_DIR_MODE = 0o700;
const AUTH_KEY = "wechat";

function readJsonFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`凭据文件 JSON 损坏（${path}）`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

function writeJsonAtomic(path: string, value: unknown, fileMode: number, dirMode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: dirMode });
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: fileMode });
  try {
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清不掉也不阻塞 */
    }
    throw error;
  }
  // rename 保留临时文件的 mode，但目标文件系统 / 既有文件可能不认，显式再钉一次
  chmodSync(path, fileMode);
}

/** context_token 缓存的封顶对端数：陌生人私聊会不断新增对端，不设上限 state.json 会无限膨胀；超出淘汰最久未续签的。 */
export const CONTEXT_TOKEN_MAX = 200;

function parseAuthRecord(entry: unknown): IlinkAuthRecord | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const rec = entry as Record<string, unknown>;
  const strings = [rec["botToken"], rec["ilinkBotId"], rec["ilinkUserId"], rec["apiBase"]];
  if (strings.some((v) => typeof v !== "string")) return undefined;
  // botToken 与 ilinkBotId 都是登录凭证（botId 为空 = 传输层视为未登录）：缺任一都不算已登录
  if ((rec["botToken"] as string).length === 0 || (rec["ilinkBotId"] as string).length === 0) return undefined;
  return {
    botToken: rec["botToken"] as string,
    ilinkBotId: rec["ilinkBotId"] as string,
    ilinkUserId: rec["ilinkUserId"] as string,
    apiBase: rec["apiBase"] as string,
    updatedAt: typeof rec["updatedAt"] === "number" ? rec["updatedAt"] : 0,
  };
}

function emptyState(): IlinkCursorState {
  return { getUpdatesBuf: "", contextTokens: {} };
}

function parseState(raw: Record<string, unknown>): IlinkCursorState {
  const contextTokens: Record<string, string> = {};
  const tokens = raw["contextTokens"];
  if (tokens && typeof tokens === "object" && !Array.isArray(tokens)) {
    for (const [key, value] of Object.entries(tokens as Record<string, unknown>)) {
      if (typeof value === "string" && value.length > 0) contextTokens[key] = value;
    }
  }
  // 旧 state 超限时同样裁到上限（保留最近写入的）
  trimContextTokens(contextTokens);
  return {
    getUpdatesBuf: typeof raw["getUpdatesBuf"] === "string" ? raw["getUpdatesBuf"] : "",
    contextTokens,
  };
}

/** 缓存封顶：对象键按插入序迭代，重新插入 = 最近续签；超出上限淘汰最久没续签的对端。 */
function trimContextTokens(tokens: Record<string, string>): void {
  const keys = Object.keys(tokens);
  for (const stale of keys.slice(0, Math.max(0, keys.length - CONTEXT_TOKEN_MAX))) delete tokens[stale];
}

export class IlinkStateStore {
  readonly authPath: string;
  readonly statePath: string;

  constructor(options: IlinkStateStoreOptions = {}) {
    this.authPath = options.authPath ?? AUTH_PATH;
    this.statePath = options.statePath ?? WECHAT_CURSOR_PATH;
  }

  // ───────── 凭据（config/auth.json 的 wechat 键） ─────────

  loadAuth(): IlinkAuthRecord | undefined {
    return parseAuthRecord(readJsonFile(this.authPath)?.[AUTH_KEY]);
  }

  /** 写入 / 更新 wechat 条目：其他 provider 条目逐字保留，文件恒 0600。botToken / ilinkBotId 任一为空直接拒写（空 botId = 未登录，落盘只会让启动误判）。 */
  saveAuth(record: IlinkAuthRecord): void {
    if (record.botToken.length === 0 || record.ilinkBotId.length === 0) {
      throw new Error("微信凭据不完整（botToken / ilinkBotId 为空），拒绝写入 auth.json");
    }
    const parsed = readJsonFile(this.authPath) ?? {};
    parsed[AUTH_KEY] = {
      botToken: record.botToken,
      ilinkBotId: record.ilinkBotId,
      ilinkUserId: record.ilinkUserId,
      apiBase: record.apiBase,
      updatedAt: record.updatedAt,
    };
    writeJsonAtomic(this.authPath, parsed, AUTH_FILE_MODE, 0o755);
  }

  /** 删除 wechat 条目（登出）：文件与其他 provider 条目保留。 */
  clearAuth(): void {
    const parsed = readJsonFile(this.authPath);
    if (!parsed || parsed[AUTH_KEY] === undefined) return;
    delete parsed[AUTH_KEY];
    writeJsonAtomic(this.authPath, parsed, AUTH_FILE_MODE, 0o755);
  }

  /** 凭据文件是否为 0600（体检用；不存在视为合规）。 */
  authFileMode(): number | undefined {
    if (!existsSync(this.authPath)) return undefined;
    return statSync(this.authPath).mode & 0o777;
  }

  // ───────── 游标与 context_token 缓存（var/wechat/state.json） ─────────

  loadState(): IlinkCursorState {
    if (!existsSync(this.statePath)) return emptyState();
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
    } catch {
      // 非敏感缓存：损坏就从空开始（服务端会从头补发 / 对方再说话即续签），不阻塞启动
      return emptyState();
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyState();
    return parseState(parsed as Record<string, unknown>);
  }

  saveUpdatesBuf(buf: string): void {
    const state = this.loadState();
    state.getUpdatesBuf = buf;
    this.writeState(state);
  }

  getContextToken(chatKey: string): string | undefined {
    return this.loadState().contextTokens[chatKey];
  }

  setContextToken(chatKey: string, token: string): void {
    if (token.length === 0) return;
    const state = this.loadState();
    // 先删再插 = 挪到插入序末尾（最近续签），再按上限淘汰最旧的
    delete state.contextTokens[chatKey];
    state.contextTokens[chatKey] = token;
    trimContextTokens(state.contextTokens);
    this.writeState(state);
  }

  clearContextToken(chatKey: string): void {
    const state = this.loadState();
    if (state.contextTokens[chatKey] === undefined) return;
    delete state.contextTokens[chatKey];
    this.writeState(state);
  }

  private writeState(state: IlinkCursorState): void {
    writeJsonAtomic(this.statePath, state, STATE_FILE_MODE, STATE_DIR_MODE);
  }
}
