/**
 * 隔离浏览器侧车登录态同步模块。
 *
 * 将本机 Playwright 导出的 `storageState({ indexedDB: true })` 通过 stdin 管道
 * 推送到本机或远端 (`ssh macmini`) 的 `browser` 容器 `/profile/import-storage-state`。
 * 容器内直接读取 `process.env.BROWSER_SERVER_TOKEN` 鉴权，命令行参数与日志零明文泄露。
 */
import { spawn } from "node:child_process";
import { sanitizePersonaDirName } from "./ssrf.ts";

const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;
const DEFAULT_REMOTE_COMPOSE_DIR = "~/yugang";
const DEFAULT_TOKEN_ENV = "BROWSER_SERVER_TOKEN";
const DEFAULT_TIMEOUT_MS = 60_000;

const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/;
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SAFE_TILDE_DIR_RE = /^~(\/[a-zA-Z0-9._-]+)*$/;
const SAFE_PLAIN_PATH_RE = /^[a-zA-Z0-9_./-]+$/;

export interface StorageStateCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface StorageStateLocalStorageEntry {
  name: string;
  value: string;
}

export interface StorageStateOrigin {
  origin: string;
  localStorage: StorageStateLocalStorageEntry[];
  indexedDB?: unknown[];
}

export interface StorageStatePayload {
  cookies: StorageStateCookie[];
  origins: StorageStateOrigin[];
}

export interface StorageStateSummary {
  domains: string[];
  cookieCount: number;
  originCount: number;
}

export interface ImportSummary extends StorageStateSummary {
  ok: true;
  persona: string;
}

export interface BuildDockerExecArgsOptions {
  readonly sshHost?: string;
  readonly composeDir?: string;
  readonly tokenEnv?: string;
}

export interface DockerExecCommand {
  readonly cmd: string;
  readonly args: string[];
}

export type ExecRunner = (
  cmd: string,
  args: readonly string[],
  stdin: string,
  timeoutMs: number,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface PushStorageStateOptions {
  readonly persona: string;
  readonly storageState: StorageStatePayload;
  readonly sshHost?: string;
  readonly composeDir?: string;
  readonly tokenEnv?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly runExec?: ExecRunner;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateCookie(raw: unknown, index: number): StorageStateCookie {
  if (!isPlainObject(raw)) {
    throw new Error(`cookies[${index}] 必须是对象`);
  }
  if (typeof raw["name"] !== "string" || raw["name"].length === 0) {
    throw new Error(`cookies[${index}].name 必须是非空字符串`);
  }
  if (typeof raw["value"] !== "string") {
    throw new Error(`cookies[${index}].value 必须是字符串`);
  }
  if (typeof raw["domain"] !== "string" || raw["domain"].trim().length === 0) {
    throw new Error(`cookies[${index}].domain 必须是非空字符串`);
  }
  if (raw["path"] !== undefined && typeof raw["path"] !== "string") {
    throw new Error(`cookies[${index}].path 必须是字符串`);
  }
  if (
    raw["expires"] !== undefined &&
    (typeof raw["expires"] !== "number" || !Number.isFinite(raw["expires"]))
  ) {
    throw new Error(`cookies[${index}].expires 必须是有限数字`);
  }
  return raw as unknown as StorageStateCookie;
}

function validateOrigin(raw: unknown, index: number): StorageStateOrigin {
  if (!isPlainObject(raw)) {
    throw new Error(`origins[${index}] 必须是对象`);
  }
  if (typeof raw["origin"] !== "string" || raw["origin"].trim().length === 0) {
    throw new Error(`origins[${index}].origin 必须是非空字符串`);
  }

  const rawLocalStorage = raw["localStorage"];
  if (rawLocalStorage !== undefined && !Array.isArray(rawLocalStorage)) {
    throw new Error(`origins[${index}].localStorage 必须是数组`);
  }
  const localStorage: StorageStateLocalStorageEntry[] = [];
  if (Array.isArray(rawLocalStorage)) {
    for (let j = 0; j < rawLocalStorage.length; j += 1) {
      const entry = rawLocalStorage[j];
      if (!isPlainObject(entry)) {
        throw new Error(`origins[${index}].localStorage[${j}] 必须是对象`);
      }
      if (typeof entry["name"] !== "string" || typeof entry["value"] !== "string") {
        throw new Error(`origins[${index}].localStorage[${j}] 必须包含字符串 name 与 value`);
      }
      localStorage.push({ name: entry["name"], value: entry["value"] });
    }
  }

  const rawIndexedDb = raw["indexedDB"];
  if (rawIndexedDb !== undefined) {
    if (!Array.isArray(rawIndexedDb)) {
      throw new Error(`origins[${index}].indexedDB 必须是数组`);
    }
    for (let j = 0; j < rawIndexedDb.length; j += 1) {
      if (!isPlainObject(rawIndexedDb[j])) {
        throw new Error(`origins[${index}].indexedDB[${j}] 必须是对象`);
      }
    }
  }

  return {
    origin: raw["origin"],
    localStorage,
    ...(rawIndexedDb !== undefined ? { indexedDB: rawIndexedDb } : {}),
  };
}

/**
 * 校验 Playwright `storageState({ indexedDB: true })` 结构，拒绝畸形数据且不在异常中泄露敏感值。
 */
export function validateStorageState(raw: unknown): StorageStatePayload {
  if (!isPlainObject(raw)) {
    throw new Error("storageState 必须是 JSON 对象");
  }
  if (!Array.isArray(raw["cookies"])) {
    throw new Error("storageState.cookies 必须是数组");
  }
  if (raw["origins"] !== undefined && !Array.isArray(raw["origins"])) {
    throw new Error("storageState.origins 必须是数组");
  }

  const cookies = raw["cookies"].map((c, idx) => validateCookie(c, idx));
  const origins = Array.isArray(raw["origins"])
    ? raw["origins"].map((o, idx) => validateOrigin(o, idx))
    : [];

  return { cookies, origins };
}

/**
 * 提取非敏感统计摘要（去重域名、Cookie 数量、Origin 数量），绝不触碰任何敏感明文值。
 */
export function summarizeStorageState(state: StorageStatePayload): StorageStateSummary {
  const domains = new Set<string>();

  for (const cookie of state.cookies) {
    const clean = cookie.domain.trim().replace(/^\./, "").toLowerCase();
    if (clean) domains.add(clean);
  }
  for (const originEntry of state.origins) {
    try {
      const host = new URL(originEntry.origin).hostname.toLowerCase();
      if (host) domains.add(host);
    } catch {
      // 忽略无法解析为 URL 的 origin
    }
  }

  return {
    domains: Array.from(domains).sort(),
    cookieCount: state.cookies.length,
    originCount: state.origins.length,
  };
}

/**
 * 将摘要格式化为终端可读文本（仅含人格名、域名列表与计数，零明文泄露）。
 */
export function formatStorageStateSummary(
  summary: StorageStateSummary & { readonly persona?: string },
): string {
  const lines: string[] = [];
  if (summary.persona) {
    lines.push(`人格: ${summary.persona}`);
  }
  lines.push(`域名 (${summary.domains.length}): ${summary.domains.length ? summary.domains.join(", ") : "无"}`);
  lines.push(`Cookie 数量: ${summary.cookieCount}`);
  lines.push(`Origin 数量: ${summary.originCount}`);
  return lines.join("\n");
}

function buildContainerBridgeScript(tokenEnv: string): string {
  // 故意不使用单引号、反引号或 $，使单引号包裹传入 ssh 远程 shell 时无歧义且零转义风险。
  return [
    "(async () => {",
    "  const chunks = [];",
    "  for await (const c of process.stdin) chunks.push(c);",
    '  const body = Buffer.concat(chunks).toString("utf8");',
    `  const token = process.env["${tokenEnv}"] || "";`,
    '  const headers = { "content-type": "application/json" };',
    '  if (token) headers["authorization"] = "Bearer " + token;',
    '  const port = process.env["BROWSER_PORT"] || "9333";',
    '  const res = await fetch("http://127.0.0.1:" + port + "/profile/import-storage-state", {',
    '    method: "POST",',
    "    headers,",
    "    body,",
    "  });",
    "  const text = await res.text();",
    "  process.stdout.write(JSON.stringify({ status: res.status, body: text }));",
    "})().catch((err) => {",
    '  process.stderr.write((err && err.message) ? err.message : String(err));',
    "  process.exit(1);",
    "});",
  ].join(" ");
}

function formatRemoteComposeFile(composeDir: string): string {
  const cleanDir = composeDir.trim().replace(/\/+$/, "");
  if (!cleanDir || /[\u0000-\u001F\u007F]/.test(cleanDir)) {
    throw new Error("composeDir 非法");
  }
  if (cleanDir.startsWith("~")) {
    if (!SAFE_TILDE_DIR_RE.test(cleanDir)) {
      throw new Error(`远端 composeDir 包含不安全字符: ${cleanDir}`);
    }
    return `${cleanDir}/compose.yaml`;
  }
  const file = `${cleanDir}/compose.yaml`;
  if (SAFE_PLAIN_PATH_RE.test(file)) {
    return file;
  }
  if (file.includes("'")) {
    throw new Error("composeDir 不能包含单引号");
  }
  return `'${file}'`;
}

/**
 * 构造本机或远端 SSH 执行 `docker compose exec -T browser node -e ...` 的命令与参数。
 * 所有凭据均由容器环境变量读取，业务载荷由 stdin 传入，命令行参数不含任何敏感信息。
 */
export function buildDockerExecArgs(opts: BuildDockerExecArgsOptions = {}): DockerExecCommand {
  const tokenEnv = (opts.tokenEnv ?? DEFAULT_TOKEN_ENV).trim();
  if (!SAFE_ENV_NAME_RE.test(tokenEnv)) {
    throw new Error(`非法环境变量名: ${tokenEnv}`);
  }

  const script = buildContainerBridgeScript(tokenEnv);
  const sshHost = opts.sshHost?.trim();

  if (sshHost) {
    if (!SAFE_SSH_HOST_RE.test(sshHost)) {
      throw new Error(`非法 sshHost: ${sshHost}`);
    }
    const composeFile = formatRemoteComposeFile(opts.composeDir ?? DEFAULT_REMOTE_COMPOSE_DIR);
    return {
      cmd: "ssh",
      args: [
        sshHost,
        "--",
        "docker",
        "compose",
        "-f",
        composeFile,
        "exec",
        "-T",
        "browser",
        "node",
        "-e",
        `'${script}'`,
      ],
    };
  }

  const localComposeArgs: string[] = ["compose"];
  if (opts.composeDir?.trim()) {
    const cleanDir = opts.composeDir.trim().replace(/\/+$/, "");
    localComposeArgs.push("-f", `${cleanDir}/compose.yaml`);
  }
  localComposeArgs.push("exec", "-T", "browser", "node", "-e", script);

  return {
    cmd: "docker",
    args: localComposeArgs,
  };
}

function defaultExecRunner(
  cmd: string,
  args: readonly string[],
  stdin: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      reject(new Error(`执行 ${cmd} 超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    child.stdin.on("error", () => {
      // 进程提前退出时忽略 EPIPE，交给 close 事件处理
    });
    child.stdin.end(stdin, "utf8");
  });
}

/**
 * 将校验后的 `storageState` 通过 stdin 推送到运行中的 `browser` 容器并合并持久化。
 */
export async function pushStorageStateToContainer(
  opts: PushStorageStateOptions,
): Promise<ImportSummary> {
  const safePersona = sanitizePersonaDirName(opts.persona);
  const validState = validateStorageState(opts.storageState);
  const payload = JSON.stringify({ persona: safePersona, storageState: validState });

  if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new Error("登录态载荷超过 20MB 上限，请清理无关站点后重试");
  }

  const { cmd, args } = buildDockerExecArgs({
    sshHost: opts.sshHost,
    composeDir: opts.composeDir,
    tokenEnv: opts.tokenEnv,
  });

  const runner = opts.runExec ?? defaultExecRunner;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const result = await runner(cmd, args, payload, timeoutMs);

  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
    throw new Error(`向 browser 容器同步登录态失败：${detail}`);
  }

  let envelope: { status?: number; body?: string };
  try {
    envelope = JSON.parse(result.stdout) as { status?: number; body?: string };
  } catch {
    throw new Error("browser 容器返回格式异常（无法解析桥接响应 JSON）");
  }

  const status = typeof envelope.status === "number" ? envelope.status : 0;
  let parsedBody: Record<string, unknown> = {};
  if (typeof envelope.body === "string" && envelope.body.trim()) {
    try {
      const candidate = JSON.parse(envelope.body) as unknown;
      if (isPlainObject(candidate)) parsedBody = candidate;
    } catch {
      // 保留空对象，走统一状态码分支处理
    }
  }

  if (status === 409) {
    throw new Error(
      "浏览器侧车当前正忙（HTTP 409 busy：有活跃浏览任务正在执行），请等待当前任务完成后重试",
    );
  }
  if (status === 401) {
    const tokenEnv = opts.tokenEnv ?? DEFAULT_TOKEN_ENV;
    throw new Error(
      `浏览器侧车鉴权失败（HTTP 401），请确认宿主 .env 与 browser 容器内的 ${tokenEnv} 一致并已重建/重启容器`,
    );
  }
  if (status < 200 || status >= 300 || parsedBody["ok"] !== true) {
    const errText =
      typeof parsedBody["error"] === "string"
        ? parsedBody["error"]
        : `HTTP ${status || "unknown"}`;
    throw new Error(`导入登录态被 browser 容器拒绝：${errText}`);
  }

  const domains = Array.isArray(parsedBody["domains"])
    ? parsedBody["domains"].filter((d): d is string => typeof d === "string")
    : [];
  const cookieCount =
    typeof parsedBody["cookieCount"] === "number" ? parsedBody["cookieCount"] : 0;
  const originCount =
    typeof parsedBody["originCount"] === "number" ? parsedBody["originCount"] : 0;

  return {
    ok: true,
    persona: typeof parsedBody["persona"] === "string" ? parsedBody["persona"] : safePersona,
    domains,
    cookieCount,
    originCount,
  };
}
