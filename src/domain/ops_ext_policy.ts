export {
  REQUIRED_COMPOSE_NETWORKS,
  REQUIRED_COMPOSE_SERVICES,
  validateComposeTopology,
  type ComposeTopologyValidation,
} from "./compose_topology.ts";

export type CredsCliArgs =
  | { ok: true; command: "show" | "clear" }
  | { ok: true; command: "import"; from?: string; force: boolean }
  | { ok: false; error: string };

export function parseCredsArgs(argv: readonly string[]): CredsCliArgs {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "show")) {
    return { ok: true, command: "show" };
  }
  if (argv.length === 1 && argv[0] === "clear") return { ok: true, command: "clear" };
  if (argv[0] !== "import") {
    return { ok: false, error: "用法：creds [show | import [--from <path>] [--force] | clear]" };
  }
  let from: string | undefined;
  let force = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--force") force = true;
    else if (arg === "--from" && next && !next.startsWith("--")) from = argv[++i];
    else return { ok: false, error: `creds import 不支持参数：${String(arg)}` };
  }
  return from !== undefined
    ? { ok: true, command: "import", from, force }
    : { ok: true, command: "import", force };
}

export type QuotaCliArgs =
  | { ok: true; provider?: string; json: boolean }
  | { ok: false; error: string };

export function parseQuotaArgs(argv: readonly string[]): QuotaCliArgs {
  let provider: string | undefined;
  let json = false;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("-")) return { ok: false, error: `未知参数：${arg}` };
    else if (!provider) provider = arg;
    else return { ok: false, error: `多余参数：${arg}` };
  }
  return provider !== undefined ? { ok: true, provider, json } : { ok: true, json };
}

export type TtsCliArgs =
  | { ok: true; command: "status" | "up" | "down" }
  | { ok: false; error: string };

export function parseTtsArgs(argv: readonly string[]): TtsCliArgs {
  const cmd = argv[0];
  if (argv.length === 0 || (argv.length === 1 && cmd === "status")) {
    return { ok: true, command: "status" };
  }
  if (argv.length === 1 && (cmd === "up" || cmd === "down")) return { ok: true, command: cmd };
  return { ok: false, error: "用法：tts [status | up | down]" };
}

export type BrowserLoginArgs =
  | {
      ok: true;
      mode: "interactive" | "clipboard" | "file";
      url?: string;
      proxy?: string;
      channel?: string;
      fromFile?: string;
      deleteFile?: boolean;
      replace: boolean;
      ssh?: string;
    }
  | { ok: false; error: string };

export function parseBrowserLoginArgs(argv: readonly string[]): BrowserLoginArgs {
  let mode: "interactive" | "clipboard" | "file" = "interactive";
  let replace = false;
  let deleteFile = false;
  const opts: { url?: string; proxy?: string; channel?: string; fromFile?: string; ssh?: string } =
    {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const val = argv[i + 1];
    if (arg === "--replace") replace = true;
    else if (arg === "--delete-file") deleteFile = true;
    else if (arg === "--from-clipboard") {
      if (mode === "file") return { ok: false, error: "--from-clipboard 与 --from-file 互斥" };
      mode = "clipboard";
    } else if (arg === "--from-file" && val && !val.startsWith("--")) {
      if (mode === "clipboard") return { ok: false, error: "--from-clipboard 与 --from-file 互斥" };
      if (/\.txt$/i.test(val)) return { ok: false, error: "不支持 cookies.txt，仅接受 JSON" };
      mode = "file";
      opts.fromFile = val;
      i++;
    } else if (
      val &&
      !val.startsWith("--") &&
      (arg === "--url" || arg === "--proxy" || arg === "--channel" || arg === "--ssh")
    ) {
      opts[arg.slice(2) as "url" | "proxy" | "channel" | "ssh"] = val;
      i++;
    } else return { ok: false, error: `未知或缺少值的参数：${String(arg)}` };
  }
  return { ok: true, mode, replace, ...opts, ...(deleteFile ? { deleteFile } : {}) };
}

export interface CredProviderStatus {
  provider: string;
  hasKey: boolean;
  length: number;
  source: string;
}

export function formatCredsReport(
  entries: readonly CredProviderStatus[],
  corruptFiles: readonly string[] = [],
): string {
  const lines = entries.map(
    (e) => `${e.provider}: ${e.hasKey ? `已配置 (len=${e.length})` : "未配置"} [${e.source}]`,
  );
  for (const file of corruptFiles) lines.push(`凭据文件损坏：${file}`);
  return lines.join("\n");
}

export interface QuotaEntry {
  provider: string;
  status: "ok" | "unsupported" | "unconfigured" | "error";
  detail?: string;
  balance?: string;
}

export function formatQuotaReport(
  entries: readonly QuotaEntry[],
  asJson: boolean,
): { output: string; exitCode: 0 | 1 } {
  const clean = entries.map((e) => ({
    provider: e.provider,
    status: e.status,
    ...(e.balance !== undefined ? { balance: e.balance } : {}),
    ...(e.detail !== undefined ? { detail: e.detail } : {}),
  }));
  const hasError = clean.some((e) => e.status === "error");
  const output = asJson
    ? JSON.stringify(clean, null, 2)
    : clean
        .map(
          (e) =>
            `${e.provider}: ${e.status}${e.balance ? ` (${e.balance})` : ""}${e.detail ? ` - ${e.detail}` : ""}`,
        )
        .join("\n");
  return { output, exitCode: hasError ? 1 : 0 };
}
