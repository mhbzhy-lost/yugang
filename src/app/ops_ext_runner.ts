import {
  type CredProviderStatus,
  type QuotaEntry,
  formatCredsReport,
  formatQuotaReport,
  parseBrowserLoginArgs,
  parseCredsArgs,
  parseQuotaArgs,
  parseTtsArgs,
} from "../domain/ops_ext_policy.ts";
import type { OpsExtEnvPort } from "../domain/ports_ext.ts";

export const DEFAULT_AUTH_PATH = "config/auth.json";
export const DEFAULT_IMPORT_AUTH_PATH = "config/auth.import.json";
export const DEFAULT_FISH_CONFIG_PATH = "fish.config.json";
export const DEFAULT_STORAGE_STATE_PATH = "var/browser-profiles/default/storage-state.json";
export const TTS_PROBE_TIMEOUT_MS = 500;
export const TTS_POLL_INTERVAL_MS = 2_000;
export const TTS_UP_MAX_WAIT_MS = 90_000;

const KNOWN_PROVIDERS = [
  ["deepseek", "DEEPSEEK_API_KEY"],
  ["zai-coding-cn", "ZAI_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["qwen", "QWEN_API_KEY"],
] as const;
const QUOTA_SUPPORTED = new Set(["deepseek", "zai-coding-cn"]);
const QUOTA_UNSUPPORTED = new Set(["openai", "qwen", "gemini", "anthropic"]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const parseObj = (raw: string): Record<string, unknown> | null => {
  try {
    const p: unknown = JSON.parse(raw);
    return isObj(p) ? p : null;
  } catch {
    return null;
  }
};

function keyOf(entry: unknown): string | null {
  if (typeof entry === "string" && entry.length > 0) return entry;
  if (!isObj(entry)) return null;
  for (const f of ["apiKey", "key", "token", "access"]) {
    if (typeof entry[f] === "string" && entry[f].length > 0) return entry[f];
  }
  return null;
}

const loadAuth = (env: OpsExtEnvPort, path: string) => {
  const raw = env.readText(path);
  if (raw === null) return { map: {} as Record<string, unknown>, bad: false };
  const parsed = parseObj(raw);
  return parsed ? { map: parsed, bad: false } : { map: {} as Record<string, unknown>, bad: true };
};

export interface CredsCliOptions {
  authPath?: string;
  defaultImportPath?: string;
}

export function runCredsCli(
  argv: readonly string[],
  env: OpsExtEnvPort,
  opts: CredsCliOptions = {},
): 0 | 1 {
  const parsed = parseCredsArgs(argv);
  if (!parsed.ok) {
    env.writeStderr(parsed.error);
    return 1;
  }
  const authPath = opts.authPath ?? DEFAULT_AUTH_PATH;
  if (parsed.command === "clear") {
    if (env.exists(authPath)) env.remove(authPath);
    env.writeStdout(`已处理凭据清除：${authPath}`);
    return 0;
  }
  if (parsed.command === "import") {
    const from = parsed.from ?? opts.defaultImportPath ?? DEFAULT_IMPORT_AUTH_PATH;
    if (env.exists(authPath) && !parsed.force) {
      env.writeStderr(`目标凭据文件已存在，请加 --force 覆盖：${authPath}`);
      return 1;
    }
    const raw = env.readText(from);
    if (raw === null) {
      env.writeStderr(`未找到待导入凭据文件：${from}`);
      return 1;
    }
    const obj = parseObj(raw);
    if (!obj) {
      env.writeStderr(`凭据文件损坏：${from}`);
      return 1;
    }
    env.writeText(authPath, `${JSON.stringify(obj, null, 2)}\n`, 0o600);
    env.writeStdout(`已导入凭据至：${authPath}（权限 0600）`);
    return 0;
  }
  const { map, bad } = loadAuth(env, authPath);
  const entries: CredProviderStatus[] = [];
  const seen = new Set<string>();
  for (const [provider, envKey] of KNOWN_PROVIDERS) {
    seen.add(provider);
    const fk = keyOf(map[provider]);
    const ek = env.env[envKey];
    const key = fk ?? (ek && ek.length > 0 ? ek : null);
    const source = fk ? "file" : key ? "env" : "none";
    entries.push({ provider, hasKey: Boolean(key), length: key ? key.length : 0, source });
  }
  for (const [provider, val] of Object.entries(map)) {
    if (seen.has(provider)) continue;
    const k = keyOf(val);
    entries.push({
      provider,
      hasKey: Boolean(k),
      length: k?.length ?? 0,
      source: k ? "file" : "none",
    });
  }
  env.writeStdout(formatCredsReport(entries, bad ? [authPath] : []));
  return bad ? 1 : 0;
}

export interface QuotaCliOptions {
  authPath?: string;
  timeoutMs?: number;
}

async function fetchQuota(
  provider: string,
  apiKey: string,
  env: OpsExtEnvPort,
  timeoutMs: number,
): Promise<QuotaEntry> {
  const url =
    provider === "deepseek"
      ? "https://api.deepseek.com/user/balance"
      : "https://open.bigmodel.cn/api/monitor/usage/quota";
  const res = await env.probeHttp(url, timeoutMs, { Authorization: `Bearer ${apiKey}` });
  if (!res.ok) return { provider, status: "error", detail: `HTTP ${res.status}` };
  if (provider === "deepseek") {
    const body = parseObj(res.body);
    const infos = Array.isArray(body?.balance_infos) ? body.balance_infos : [];
    const first = infos[0];
    if (isObj(first) && typeof first.total_balance === "string") {
      const cur = typeof first.currency === "string" ? first.currency : "";
      return { provider, status: "ok", balance: `${first.total_balance}${cur ? ` ${cur}` : ""}` };
    }
  }
  return { provider, status: "ok", detail: "已查询" };
}

export async function runQuotaCli(
  argv: readonly string[],
  env: OpsExtEnvPort,
  opts: QuotaCliOptions = {},
): Promise<0 | 1> {
  const parsed = parseQuotaArgs(argv);
  if (!parsed.ok) {
    env.writeStderr(parsed.error);
    return 1;
  }
  const authPath = opts.authPath ?? DEFAULT_AUTH_PATH;
  const { map, bad } = loadAuth(env, authPath);
  if (bad) {
    env.writeStderr(`凭据文件损坏：${authPath}`);
    return 1;
  }
  const targets = parsed.provider
    ? [parsed.provider]
    : [...new Set([...KNOWN_PROVIDERS.map(([p]) => p), ...Object.keys(map)])];
  const entries: QuotaEntry[] = [];
  for (const provider of targets) {
    const known =
      QUOTA_SUPPORTED.has(provider) ||
      QUOTA_UNSUPPORTED.has(provider) ||
      Object.hasOwn(map, provider);
    if (parsed.provider && !known) {
      entries.push({ provider, status: "error", detail: "未知 provider" });
      continue;
    }
    const spec = KNOWN_PROVIDERS.find(([p]) => p === provider);
    const rawEnvKey = spec ? env.env[spec[1]] : undefined;
    const key = keyOf(map[provider]) ?? (rawEnvKey && rawEnvKey.length > 0 ? rawEnvKey : null);
    if (!QUOTA_SUPPORTED.has(provider)) {
      entries.push({
        provider,
        status: key ? "unsupported" : "unconfigured",
        detail: key ? "无额度查询接口" : "未配置凭据",
      });
      continue;
    }
    if (!key) {
      entries.push({ provider, status: "unconfigured", detail: "未配置凭据" });
      continue;
    }
    try {
      entries.push(await fetchQuota(provider, key, env, opts.timeoutMs ?? 5_000));
    } catch {
      entries.push({ provider, status: "error", detail: "查询失败" });
    }
  }
  const report = formatQuotaReport(entries, parsed.json);
  env.writeStdout(report.output);
  return report.exitCode;
}

export interface TtsCliOptions {
  configPath?: string;
  probeTimeoutMs?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function extractTtsUrls(raw: string): string[] | null {
  const cfg = parseObj(raw);
  if (!cfg) return null;
  const list = Array.isArray(cfg.voices)
    ? cfg.voices
    : isObj(cfg.voices)
      ? Object.values(cfg.voices)
      : [];
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!isObj(item) || typeof item.url !== "string") continue;
    const url = item.url.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

const portOf = (url: string): string => {
  try {
    const u = new URL(url);
    return u.port || (u.protocol === "https:" ? "443" : "80");
  } catch {
    return "?";
  }
};

async function probeOk(env: OpsExtEnvPort, url: string, timeoutMs: number): Promise<boolean> {
  try {
    return (await env.probeHttp(url, timeoutMs)).ok;
  } catch {
    return false;
  }
}

export async function runTtsCli(
  argv: readonly string[],
  env: OpsExtEnvPort,
  opts: TtsCliOptions = {},
): Promise<0 | 1> {
  const parsed = parseTtsArgs(argv);
  if (!parsed.ok) {
    env.writeStderr(parsed.error);
    return 1;
  }
  const configPath = opts.configPath ?? DEFAULT_FISH_CONFIG_PATH;
  const raw = env.readText(configPath);
  if (raw === null) {
    if (parsed.command === "down") {
      env.writeStderr(`未找到配置文件，拒绝执行 tts down：${configPath}`);
      return 1;
    }
    env.writeStdout(`未找到配置文件 ${configPath}，无活跃 TTS 实例。`);
    return 0;
  }
  const urls = extractTtsUrls(raw);
  if (!urls) {
    env.writeStderr(`配置文件损坏：${configPath}`);
    return 1;
  }
  const probeMs = opts.probeTimeoutMs ?? TTS_PROBE_TIMEOUT_MS;
  const pollMs = opts.pollIntervalMs ?? TTS_POLL_INTERVAL_MS;
  const maxWaitMs = opts.maxWaitMs ?? TTS_UP_MAX_WAIT_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());

  if (parsed.command === "status") {
    let bad = false;
    const lines = ["PORT\tURL\tSTATUS"];
    for (const url of urls) {
      const ok = await probeOk(env, url, probeMs);
      if (!ok) bad = true;
      lines.push(`${portOf(url)}\t${url}\t${ok ? "ok" : "down"}`);
    }
    env.writeStdout(lines.join("\n"));
    return bad ? 1 : 0;
  }
  if (parsed.command === "down") {
    let failed = false;
    for (const url of urls) {
      const res = (await env.runLocalServiceCmd?.("down", url)) ?? { ok: true, detail: "ok" };
      if (!res.ok) {
        failed = true;
        env.writeStderr(`停止失败 ${url}：${res.detail}`);
      } else env.writeStdout(`已停止 ${url}`);
    }
    return failed ? 1 : 0;
  }
  let failed = false;
  for (const url of urls) {
    const startMs = now();
    let ok = await probeOk(env, url, probeMs);
    if (!ok) {
      const started = (await env.runLocalServiceCmd?.("up", url)) ?? { ok: true, detail: "ok" };
      if (!started.ok) {
        failed = true;
        env.writeStderr(`启动失败 ${url}：${started.detail}`);
        continue;
      }
    }
    while (!ok && now() - startMs < maxWaitMs) {
      await sleep(pollMs);
      ok = await probeOk(env, url, probeMs);
    }
    if (ok) env.writeStdout(`已就绪 ${url}`);
    else {
      failed = true;
      env.writeStderr(`等待就绪超时 ${url}`);
    }
  }
  return failed ? 1 : 0;
}

export interface BrowserLoginCliOptions {
  storageStatePath?: string;
  readClipboard?: () => string | null;
  captureInteractive?: (o: { url?: string; proxy?: string; channel?: string }) => Promise<string>;
  writeRemoteSsh?: (host: string, payloadJson: string) => Promise<{ ok: boolean; detail?: string }>;
}

export async function runBrowserLoginCli(
  argv: readonly string[],
  env: OpsExtEnvPort,
  opts: BrowserLoginCliOptions = {},
): Promise<0 | 1> {
  const parsed = parseBrowserLoginArgs(argv);
  if (!parsed.ok) {
    env.writeStderr(parsed.error);
    return 1;
  }
  const target = opts.storageStatePath ?? DEFAULT_STORAGE_STATE_PATH;
  if (!parsed.ssh && env.exists(target) && !parsed.replace) {
    env.writeStderr(`目标 storage-state 已存在，请加 --replace 覆盖：${target}`);
    return 1;
  }
  let raw: string | null = null;
  if (parsed.mode === "file") raw = env.readText(parsed.fromFile ?? "");
  else if (parsed.mode === "clipboard") raw = opts.readClipboard?.() ?? null;
  else if (opts.captureInteractive) {
    raw = await opts.captureInteractive({
      ...(parsed.url !== undefined ? { url: parsed.url } : {}),
      ...(parsed.proxy !== undefined ? { proxy: parsed.proxy } : {}),
      ...(parsed.channel !== undefined ? { channel: parsed.channel } : {}),
    });
  }
  if (raw === null) {
    env.writeStderr("无法获取 storageState 内容");
    return 1;
  }
  const obj = parseObj(raw);
  if (!obj) {
    env.writeStderr("storageState 不是合法的 JSON 对象");
    return 1;
  }
  const serialized = `${JSON.stringify(obj, null, 2)}\n`;
  if (parsed.ssh) {
    if (!opts.writeRemoteSsh || !(await opts.writeRemoteSsh(parsed.ssh, serialized)).ok) {
      env.writeStderr(`远端写入失败：${parsed.ssh}`);
      return 1;
    }
    env.writeStdout(`已通过 SSH stdin 写入远端 storage-state（${parsed.ssh}，权限 0600）`);
  } else {
    const tmp = `${target}.tmp`;
    env.writeText(tmp, serialized, 0o600);
    env.writeText(target, serialized, 0o600);
    if (env.exists(tmp)) env.remove(tmp);
    env.writeStdout(`已原子写入 ${target}（权限 0600）`);
  }
  if (
    parsed.mode === "file" &&
    parsed.deleteFile &&
    parsed.fromFile &&
    env.exists(parsed.fromFile)
  ) {
    env.remove(parsed.fromFile);
  }
  return 0;
}
