/**
 * 隔离浏览器侧车登录态同步模块。
 *
 * 将本机 Playwright 导出的 `storageState({ indexedDB: true })` 通过 stdin 管道
 * 推送到本机或远端 (`ssh macmini`) 的 `browser` 容器 `/profile/import-storage-state`。
 * 容器内直接读取 `process.env.BROWSER_SERVER_TOKEN` 鉴权，命令行参数与日志零明文泄露。
 */
import { spawn } from "node:child_process";
// @ts-ignore 纯 JS sidecar 模块无 .d.ts，复用唯一事实源避免重复实现
import { filterStorageStateByDomains as rawFilterStorageStateByDomains } from "../../browser-server/storage-merge.mjs";
import { normalizeDomainRule, sanitizePersonaDirName } from "./ssrf.ts";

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
  persona?: string;
  shared?: true;
  revision?: number;
}

export type BrowserProfileEndpoint =
  | "/profile/import-storage-state"
  | "/profile/shared/revoke"
  | "/profile/list";

export interface BuildDockerExecArgsOptions {
  readonly sshHost?: string;
  readonly composeDir?: string;
  readonly tokenEnv?: string;
  readonly method?: "GET" | "POST";
  readonly endpoint?: BrowserProfileEndpoint;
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
  readonly persona?: string;
  readonly shared?: boolean;
  readonly storageState: StorageStatePayload;
  readonly sshHost?: string;
  readonly composeDir?: string;
  readonly tokenEnv?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly runExec?: ExecRunner;
}

export interface RevokeSharedDomainOptions {
  readonly domain: string;
  readonly sshHost?: string;
  readonly composeDir?: string;
  readonly tokenEnv?: string;
  readonly timeoutMs?: number;
  readonly runExec?: ExecRunner;
}

export interface RevokeSharedDomainResult {
  readonly ok: true;
  readonly domain: string;
  readonly revision: number;
  readonly removedCookies: number;
  readonly removedOrigins: number;
  readonly remainingDomains: string[];
}

export interface ListProfilesOptions {
  readonly sshHost?: string;
  readonly composeDir?: string;
  readonly tokenEnv?: string;
  readonly timeoutMs?: number;
  readonly runExec?: ExecRunner;
}

export interface SharedProfileSummary {
  readonly exists: boolean;
  readonly revision: number;
  readonly domains: string[];
  readonly revokedDomains: Record<string, number>;
  readonly updatedAt: string | null;
}

export interface PersonaProfileSummary {
  readonly name: string;
  readonly privateDomains: string[];
  readonly syncedSharedRevision: number;
  readonly updatedAt: string | null;
}

export interface ProfileListResult {
  readonly ok: true;
  readonly shared: SharedProfileSummary;
  readonly personas: PersonaProfileSummary[];
}

/**
 * 按域名白名单过滤 storageState（复用 browser-server/storage-merge.mjs 唯一事实源）。
 */
export function filterStorageStateByDomains(
  state: StorageStatePayload,
  domains: readonly string[],
): StorageStatePayload {
  return rawFilterStorageStateByDomains(state, domains) as StorageStatePayload;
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
 * 将摘要格式化为终端可读文本（仅含目标、域名列表与计数，零明文泄露）。
 */
export function formatStorageStateSummary(
  summary: StorageStateSummary & {
    readonly persona?: string;
    readonly shared?: boolean;
    readonly revision?: number;
  },
): string {
  const lines: string[] = [];
  if (summary.shared) {
    lines.push(
      summary.revision !== undefined
        ? `目标: 公共凭据池 (_shared, rev=${summary.revision})`
        : "目标: 公共凭据池 (_shared)",
    );
  } else if (summary.persona) {
    lines.push(`人格: ${summary.persona}`);
  }
  lines.push(`域名 (${summary.domains.length}): ${summary.domains.length ? summary.domains.join(", ") : "无"}`);
  lines.push(`Cookie 数量: ${summary.cookieCount}`);
  lines.push(`Origin 数量: ${summary.originCount}`);
  return lines.join("\n");
}

const ALLOWED_BRIDGE_ENDPOINTS: ReadonlyMap<BrowserProfileEndpoint, "GET" | "POST"> = new Map([
  ["/profile/import-storage-state", "POST"],
  ["/profile/shared/revoke", "POST"],
  ["/profile/list", "GET"],
]);

function buildContainerBridgeScript(
  tokenEnv: string,
  method: "GET" | "POST",
  endpoint: BrowserProfileEndpoint,
): string {
  // 故意不使用单引号、反引号或 $，使单引号包裹传入 ssh 远程 shell 时无歧义且零转义风险。
  const lines = ["(async () => {"];
  if (method === "POST") {
    lines.push("  const chunks = [];");
    lines.push("  for await (const c of process.stdin) chunks.push(c);");
    lines.push('  const body = Buffer.concat(chunks).toString("utf8");');
  }
  lines.push(`  const token = process.env["${tokenEnv}"] || "";`);
  lines.push(
    method === "POST"
      ? '  const headers = { "content-type": "application/json" };'
      : "  const headers = {};",
  );
  lines.push('  if (token) headers["authorization"] = "Bearer " + token;');
  lines.push('  const port = process.env["BROWSER_PORT"] || "9333";');
  lines.push(`  const res = await fetch("http://127.0.0.1:" + port + "${endpoint}", {`);
  lines.push(`    method: "${method}",`);
  lines.push("    headers,");
  if (method === "POST") {
    lines.push("    body,");
  }
  lines.push("  });");
  lines.push("  const text = await res.text();");
  lines.push("  process.stdout.write(JSON.stringify({ status: res.status, body: text }));");
  lines.push("})().catch((err) => {");
  lines.push('  process.stderr.write((err && err.message) ? err.message : String(err));');
  lines.push("  process.exit(1);");
  lines.push("});");
  return lines.join(" ");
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

  const endpoint: BrowserProfileEndpoint = opts.endpoint ?? "/profile/import-storage-state";
  const expectedMethod = ALLOWED_BRIDGE_ENDPOINTS.get(endpoint);
  if (!expectedMethod) {
    throw new Error(`不允许的容器桥接端点: ${String(endpoint)}`);
  }
  const method = opts.method ?? expectedMethod;
  if (method !== expectedMethod) {
    throw new Error(`端点 ${endpoint} 仅支持 ${expectedMethod}，收到 ${method}`);
  }

  const script = buildContainerBridgeScript(tokenEnv, method, endpoint);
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

async function invokeContainerBridge(opts: {
  readonly method: "GET" | "POST";
  readonly endpoint: BrowserProfileEndpoint;
  readonly stdin: string;
  readonly actionLabel: string;
  readonly sshHost?: string;
  readonly composeDir?: string;
  readonly tokenEnv?: string;
  readonly timeoutMs?: number;
  readonly runExec?: ExecRunner;
}): Promise<Record<string, unknown>> {
  const { cmd, args } = buildDockerExecArgs({
    sshHost: opts.sshHost,
    composeDir: opts.composeDir,
    tokenEnv: opts.tokenEnv,
    method: opts.method,
    endpoint: opts.endpoint,
  });

  const runner = opts.runExec ?? defaultExecRunner;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const result = await runner(cmd, args, opts.stdin, timeoutMs);

  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
    throw new Error(`${opts.actionLabel}失败：${detail}`);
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
    throw new Error(`${opts.actionLabel}被 browser 容器拒绝：${errText}`);
  }

  return parsedBody;
}

/**
 * 将校验后的 `storageState` 通过 stdin 推送到运行中的 `browser` 容器并合并持久化。
 */
export async function pushStorageStateToContainer(
  opts: PushStorageStateOptions,
): Promise<ImportSummary> {
  const isShared = opts.shared === true;
  if (isShared && opts.persona) {
    throw new Error("shared 与 persona 不能同时指定");
  }
  const safePersona = isShared ? undefined : sanitizePersonaDirName(opts.persona ?? "");
  const validState = validateStorageState(opts.storageState);
  const payload = JSON.stringify(
    isShared
      ? { shared: true, storageState: validState }
      : { persona: safePersona, storageState: validState },
  );

  if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new Error("登录态载荷超过 20MB 上限，请清理无关站点后重试");
  }

  const parsedBody = await invokeContainerBridge({
    method: "POST",
    endpoint: "/profile/import-storage-state",
    stdin: payload,
    actionLabel: isShared ? "导入公共登录态" : "向 browser 容器同步登录态",
    sshHost: opts.sshHost,
    composeDir: opts.composeDir,
    tokenEnv: opts.tokenEnv,
    timeoutMs: opts.timeoutMs,
    runExec: opts.runExec,
  });

  const domains = Array.isArray(parsedBody["domains"])
    ? parsedBody["domains"].filter((d): d is string => typeof d === "string")
    : [];
  const cookieCount =
    typeof parsedBody["cookieCount"] === "number" ? parsedBody["cookieCount"] : 0;
  const originCount =
    typeof parsedBody["originCount"] === "number" ? parsedBody["originCount"] : 0;

  if (isShared) {
    return {
      ok: true,
      shared: true,
      ...(typeof parsedBody["revision"] === "number" ? { revision: parsedBody["revision"] } : {}),
      domains,
      cookieCount,
      originCount,
    };
  }

  return {
    ok: true,
    persona: typeof parsedBody["persona"] === "string" ? parsedBody["persona"] : safePersona,
    domains,
    cookieCount,
    originCount,
  };
}

/**
 * 从容器公共凭据池撤销指定域名（支持子域匹配），并递增值班 revision。
 */
export async function revokeSharedDomainInContainer(
  opts: RevokeSharedDomainOptions,
): Promise<RevokeSharedDomainResult> {
  const domain = normalizeDomainRule(opts.domain);
  const parsedBody = await invokeContainerBridge({
    method: "POST",
    endpoint: "/profile/shared/revoke",
    stdin: JSON.stringify({ domain }),
    actionLabel: "撤销公共凭据域名",
    sshHost: opts.sshHost,
    composeDir: opts.composeDir,
    tokenEnv: opts.tokenEnv,
    timeoutMs: opts.timeoutMs,
    runExec: opts.runExec,
  });

  const remainingRaw = Array.isArray(parsedBody["remainingDomains"])
    ? parsedBody["remainingDomains"]
    : Array.isArray(parsedBody["domains"])
      ? parsedBody["domains"]
      : [];

  return {
    ok: true,
    domain:
      typeof parsedBody["domain"] === "string"
        ? parsedBody["domain"]
        : typeof parsedBody["revoked"] === "string"
          ? parsedBody["revoked"]
          : domain,
    revision: typeof parsedBody["revision"] === "number" ? parsedBody["revision"] : 0,
    removedCookies:
      typeof parsedBody["removedCookies"] === "number" ? parsedBody["removedCookies"] : 0,
    removedOrigins:
      typeof parsedBody["removedOrigins"] === "number" ? parsedBody["removedOrigins"] : 0,
    remainingDomains: remainingRaw.filter((d): d is string => typeof d === "string"),
  };
}

/**
 * 查询容器内公共凭据池与各人格 profile 的非敏感元数据摘要。
 */
export async function listProfilesInContainer(
  opts: ListProfilesOptions = {},
): Promise<ProfileListResult> {
  const parsedBody = await invokeContainerBridge({
    method: "GET",
    endpoint: "/profile/list",
    stdin: "",
    actionLabel: "查询 browser profile 列表",
    sshHost: opts.sshHost,
    composeDir: opts.composeDir,
    tokenEnv: opts.tokenEnv,
    timeoutMs: opts.timeoutMs,
    runExec: opts.runExec,
  });

  const rawShared = isPlainObject(parsedBody["shared"]) ? parsedBody["shared"] : {};
  const rawRevoked = isPlainObject(rawShared["revokedDomains"]) ? rawShared["revokedDomains"] : {};
  const revokedDomains: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawRevoked)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      revokedDomains[k] = v;
    }
  }

  const shared: SharedProfileSummary = {
    exists: rawShared["exists"] === true,
    revision: typeof rawShared["revision"] === "number" ? rawShared["revision"] : 0,
    domains: Array.isArray(rawShared["domains"])
      ? rawShared["domains"].filter((d): d is string => typeof d === "string")
      : [],
    revokedDomains,
    updatedAt: typeof rawShared["updatedAt"] === "string" ? rawShared["updatedAt"] : null,
  };

  const personas: PersonaProfileSummary[] = [];
  if (Array.isArray(parsedBody["personas"])) {
    for (const item of parsedBody["personas"]) {
      if (!isPlainObject(item)) continue;
      const personaName =
        typeof item["persona"] === "string"
          ? item["persona"]
          : typeof item["name"] === "string"
            ? item["name"]
            : null;
      if (!personaName) continue;
      personas.push({
        name: personaName,
        privateDomains: Array.isArray(item["privateDomains"])
          ? item["privateDomains"].filter((d): d is string => typeof d === "string")
          : [],
        syncedSharedRevision:
          typeof item["syncedSharedRevision"] === "number" ? item["syncedSharedRevision"] : 0,
        updatedAt: typeof item["updatedAt"] === "string" ? item["updatedAt"] : null,
      });
    }
  }

  return { ok: true, shared, personas };
}

/**
 * 格式化 profile 列表为终端可读文本（仅含域名、版本号与更新时间，零明文凭据）。
 */
export function formatProfileListSummary(list: ProfileListResult): string {
  const lines: string[] = [];
  lines.push(
    `公共凭据池 (_shared): ${list.shared.exists ? `已初始化 (rev=${list.shared.revision})` : "未初始化"}`,
  );
  lines.push(
    `  生效域名 (${list.shared.domains.length}): ${list.shared.domains.length ? list.shared.domains.join(", ") : "无"}`,
  );
  const revokedEntries = Object.entries(list.shared.revokedDomains).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (revokedEntries.length > 0) {
    lines.push(
      `  已撤销域名 (${revokedEntries.length}): ${revokedEntries.map(([d, rev]) => `${d}@r${rev}`).join(", ")}`,
    );
  }
  if (list.shared.updatedAt) {
    lines.push(`  更新时间: ${list.shared.updatedAt}`);
  }

  lines.push(`人格 Profile (${list.personas.length}):`);
  if (list.personas.length === 0) {
    lines.push("  无");
  } else {
    for (const p of list.personas) {
      const priv = p.privateDomains.length ? p.privateDomains.join(", ") : "无";
      lines.push(
        `  - ${p.name}: syncedRev=${p.syncedSharedRevision}, 私有域名 (${p.privateDomains.length}): ${priv}`,
      );
    }
  }

  return lines.join("\n");
}
