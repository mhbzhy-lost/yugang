/**
 * 沙盒策略解析、白名单可执行 wrapper 构建与请求校验。
 *
 * 零第三方依赖、零跨目录 import：供独立 sandbox sidecar 与单测直接使用。
 */
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import type { SandboxFileInput, SandboxLimits, SandboxPolicy } from "./types.ts";

/** 与 `src/channel/chat-sandbox.ts` 同源的沙盒作用域目录正则（零跨目录 import，单测守卫 `.source` 一致）。 */
export const SCOPE_DIR_PATTERN = /^(?:(?:qq|wechat)_(?:group|private)_[a-z0-9]{1,48}|_system_[a-z0-9_-]{1,48})$/;

/** 旧会话 ID 校验：Task 1–2 过渡期兼容，Task 3 移除。 */
export const SESSION_ID_PATTERN = /^[a-z0-9]{16,64}$/;

/** 白名单工具名校验：单段安全标识，禁止 `/`、`..`、空白。 */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;

/** exec 附带文件名校验：单层普通文件，禁止 `.` 开头隐藏文件、`/`、`..`。 */
const EXEC_FILE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** 目标可执行路径安全校验：禁止单引号、换行、NUL 与控制字符（防止 wrapper 脚本注入）。 */
const UNSAFE_PATH_CHAR_RE = /['\u0000-\u001F\u007F]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultCheckExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readIntInRange(obj: Record<string, unknown>, key: string, min: number, max: number): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
    throw new Error(`limits.${key} 必须是 ${min}..${max} 之间的整数`);
  }
  return val;
}

export function parseSandboxPolicy(
  raw: unknown,
  options: { checkExecutable?: (path: string) => boolean } = {},
): SandboxPolicy {
  if (!isPlainObject(raw)) throw new Error("沙盒配置顶层必须是 JSON 对象");
  const checkExec = options.checkExecutable ?? defaultCheckExecutable;

  if (!isPlainObject(raw["tools"])) throw new Error("沙盒配置缺少 tools 对象");
  const tools: Record<string, string> = {};
  for (const [name, target] of Object.entries(raw["tools"])) {
    if (!TOOL_NAME_PATTERN.test(name) || name === "." || name === "..") {
      throw new Error(`非法工具名：${name}`);
    }
    if (typeof target !== "string" || !isAbsolute(target)) {
      throw new Error(`工具 ${name} 必须配置为绝对路径`);
    }
    if (UNSAFE_PATH_CHAR_RE.test(target)) {
      throw new Error(`工具 ${name} 路径含非法字符`);
    }
    if (!checkExec(target)) {
      throw new Error(`工具 ${name} 目标路径不存在或不可执行：${target}`);
    }
    tools[name] = target;
  }
  if (Object.keys(tools).length === 0) throw new Error("tools 白名单不能为空");

  if (!isPlainObject(raw["limits"])) throw new Error("沙盒配置缺少 limits 对象");
  const lim = raw["limits"];
  const maxTimeoutMs = readIntInRange(lim, "maxTimeoutMs", 1000, 60_000);
  const defaultTimeoutMs = readIntInRange(lim, "defaultTimeoutMs", 1000, maxTimeoutMs);
  const maxWorkspaceBytes = readIntInRange(lim, "maxWorkspaceBytes", 65_536, 1_073_741_824);
  // maxImportBytes 可选：存量 config.json 未声明时取 min(maxWorkspaceBytes, 16 MiB)，显式值不得超过工作区总配额
  const maxImportBytes =
    lim["maxImportBytes"] === undefined
      ? Math.min(maxWorkspaceBytes, 16_777_216)
      : readIntInRange(lim, "maxImportBytes", 1024, maxWorkspaceBytes);
  const limits: SandboxLimits = {
    defaultTimeoutMs,
    maxTimeoutMs,
    maxOutputBytes: readIntInRange(lim, "maxOutputBytes", 1024, 131_072),
    maxScriptBytes: readIntInRange(lim, "maxScriptBytes", 1024, 262_144),
    maxFiles: readIntInRange(lim, "maxFiles", 1, 32),
    maxConcurrent: readIntInRange(lim, "maxConcurrent", 1, 8),
    maxWorkspaceBytes,
    maxImportBytes,
    maxWorkspaceFiles: readIntInRange(lim, "maxWorkspaceFiles", 8, 16_384),
    workspaceTtlMs: readIntInRange(lim, "workspaceTtlMs", 60_000, 86_400_000),
    maxSessions: readIntInRange(lim, "maxSessions", 1, 512),
    maxReadBytes: readIntInRange(lim, "maxReadBytes", 1024, 131_072),
  };

  return { tools, limits };
}

export function resolveSandboxConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  configDir = "/etc/sandbox",
): string {
  const explicit = env["SANDBOX_CONFIG_PATH"]?.trim();
  if (explicit) return explicit;
  const custom = join(configDir, "config.json");
  if (existsSync(custom)) return custom;
  return join(configDir, "config.example.json");
}

export function loadSandboxPolicy(
  configPath: string,
  options: { checkExecutable?: (path: string) => boolean } = {},
): SandboxPolicy {
  const text = readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`沙盒配置 JSON 解析失败（${configPath}）：${err instanceof Error ? err.message : String(err)}`);
  }
  return parseSandboxPolicy(parsed, options);
}

/**
 * 在 binParentDir 下重建只读 bin 子目录，并为每个白名单工具生成 exec wrapper 脚本。
 *
 * 使用 wrapper 而非文件软链，保证 Python venv 经 argv[0] 正确定位 pyvenv.cfg 激活依赖；
 * 仅对子目录 bin 执行 chmod 0555，避免对容器 tmpfs 挂载点根本身 chmod 触发 EPERM。
 */
export function buildWhitelistBinDir(policy: SandboxPolicy, binParentDir: string): string {
  mkdirSync(binParentDir, { recursive: true });
  const binDir = join(binParentDir, "bin");
  if (existsSync(binDir)) {
    chmodSync(binDir, 0o755);
    rmSync(binDir, { recursive: true, force: true });
  }
  mkdirSync(binDir, { mode: 0o755 });
  for (const [name, target] of Object.entries(policy.tools)) {
    const wrapperPath = join(binDir, name);
    const script = `#!/bin/sh\nexec '${target}' "$@"\n`;
    writeFileSync(wrapperPath, script, { mode: 0o555 });
    chmodSync(wrapperPath, 0o555);
  }
  chmodSync(binDir, 0o555);
  return binDir;
}

export function validateScopeDir(raw: unknown): string {
  if (typeof raw !== "string" || (!SCOPE_DIR_PATTERN.test(raw) && !SESSION_ID_PATTERN.test(raw))) {
    throw new Error("scopeDir/sessionId 格式非法");
  }
  return raw;
}

export function validateSessionId(raw: unknown): string {
  return validateScopeDir(raw);
}

export function validateExecRequest(
  raw: unknown,
  limits: SandboxLimits,
): { sessionId: string; command: string; files: SandboxFileInput[]; timeoutMs: number } {
  if (!isPlainObject(raw)) throw new Error("请求体必须是 JSON 对象");
  const sessionId = validateScopeDir(raw["scopeDir"] ?? raw["sessionId"]);
  const commandRaw = raw["command"];
  if (typeof commandRaw !== "string" || commandRaw.trim().length === 0) {
    throw new Error("command 必须是非空字符串");
  }

  let totalBytes = Buffer.byteLength(commandRaw, "utf8");
  const files: SandboxFileInput[] = [];
  if (raw["files"] !== undefined) {
    if (!Array.isArray(raw["files"])) throw new Error("files 必须是数组");
    if (raw["files"].length > limits.maxFiles) {
      throw new Error(`files 数量超过上限 ${limits.maxFiles}`);
    }
    const seen = new Set<string>();
    for (const item of raw["files"]) {
      if (!isPlainObject(item)) throw new Error("files 元素必须是对象");
      const name = item["name"];
      const content = item["content"];
      if (typeof name !== "string" || !EXEC_FILE_NAME_PATTERN.test(name) || name.includes("..")) {
        throw new Error(`非法文件名：${String(name)}`);
      }
      if (seen.has(name)) throw new Error(`重复文件名：${name}`);
      if (typeof content !== "string") throw new Error(`文件内容必须是字符串：${name}`);
      seen.add(name);
      totalBytes += Buffer.byteLength(content, "utf8");
      files.push({ name, content });
    }
  }
  if (totalBytes > limits.maxScriptBytes) {
    throw new Error(`命令与文件总大小超限（最大 ${limits.maxScriptBytes} 字节）`);
  }

  let timeoutMs = limits.defaultTimeoutMs;
  if (raw["timeoutMs"] !== undefined) {
    const t = raw["timeoutMs"];
    if (typeof t !== "number" || !Number.isFinite(t)) {
      throw new Error("timeoutMs 必须是有限数字");
    }
    timeoutMs = Math.max(1000, Math.min(limits.maxTimeoutMs, Math.trunc(t)));
  }

  return { sessionId, command: commandRaw, files, timeoutMs };
}
