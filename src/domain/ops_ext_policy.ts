export const REQUIRED_COMPOSE_SERVICES =
  "fish,sixty,dailyhot,cliproxyapi,sandbox,renderer,browser".split(",");
export const REQUIRED_COMPOSE_NETWORKS = ["default", "sandbox-net"] as const;

const EXPECTED_NETS: Readonly<Record<string, readonly string[]>> = {
  fish: ["default", "sandbox-net"],
  sixty: ["default"],
  dailyhot: ["default"],
  cliproxyapi: ["default"],
  sandbox: ["sandbox-net"],
  renderer: ["sandbox-net"],
  browser: ["default"],
};
const FISH_DEPS = "sixty,dailyhot,cliproxyapi,sandbox,renderer,browser".split(",");

interface ParsedSvc {
  networks: string[];
  dependsOn: string[];
  environment: Record<string, string>;
  volumes: string[];
}

const unq = (v: string): string => {
  const t = v.trim();
  const q = t[0];
  return (q === '"' || q === "'") && t.endsWith(q) ? t.slice(1, -1) : t;
};
const stripComment = (line: string): string => {
  let sq = false;
  let dq = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !dq) sq = !sq;
    else if (ch === '"' && !sq) dq = !dq;
    else if (ch === "#" && !sq && !dq) return line.slice(0, i);
  }
  return line;
};
const flowList = (raw: string): string[] =>
  raw.trim().slice(1, -1).split(",").map(unq).filter(Boolean);
const keyOf = (s: string): string | undefined => /^([a-zA-Z0-9_.-]+):/.exec(s)?.[1];

function parseComposeSubset(yamlText: string) {
  const services = new Map<string, ParsedSvc>();
  const networks = new Map<string, { internal: boolean }>();
  const namedVolumes: string[] = [];
  let top = "";
  let item = "";
  let sub = "";

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const clean = stripComment(rawLine).trimEnd();
    if (!clean.trim()) continue;
    const indent = clean.length - clean.trimStart().length;
    const text = clean.trim();
    const k = keyOf(text);
    if (indent === 0) {
      top = k ?? top;
      item = "";
      sub = "";
    } else if (top === "volumes" && indent === 2 && k) {
      namedVolumes.push(k);
    } else if (top === "networks") {
      if (indent === 2 && k) {
        item = k;
        networks.set(item, { internal: false });
      } else if (item && indent >= 4 && /^internal:\s*true$/i.test(text)) {
        networks.set(item, { internal: true });
      }
    } else if (top === "services") {
      if (indent === 2 && k) {
        item = k;
        services.set(item, { networks: [], dependsOn: [], environment: {}, volumes: [] });
        sub = "";
        continue;
      }
      const svc = services.get(item);
      if (!svc) continue;
      if (indent === 4) {
        const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(text);
        if (!m?.[1]) continue;
        sub = m[1];
        const val = (m[2] ?? "").trim();
        if (val.startsWith("[") && val.endsWith("]")) {
          if (sub === "networks") svc.networks.push(...flowList(val));
          else if (sub === "depends_on") svc.dependsOn.push(...flowList(val));
        }
      } else if (indent > 4) {
        if (sub === "networks" || sub === "depends_on") {
          const dst = sub === "networks" ? svc.networks : svc.dependsOn;
          if (text.startsWith("- ")) dst.push(unq(text.slice(2)));
          else if (indent === 6 && k) dst.push(k);
        } else if (sub === "volumes" && text.startsWith("- ")) {
          svc.volumes.push(unq(text.slice(2)));
        } else if (sub === "environment") {
          const isList = text.startsWith("- ");
          const entry = isList ? text.slice(2).trim() : text;
          const idx = entry.indexOf(isList ? "=" : ":");
          if (idx > 0) svc.environment[entry.slice(0, idx).trim()] = unq(entry.slice(idx + 1));
        }
      }
    }
  }
  return { services, networks, namedVolumes };
}

export interface ComposeTopologyValidation {
  ok: boolean;
  errors: string[];
  summary: { services: string[]; networks: string[]; namedVolumes: string[] };
}

const isBind = (spec: string): boolean => {
  const s = spec.split(":")[0] ?? "";
  return s === "." || s === ".." || /^(?:\.\/|\.\.\/|\/|~)/.test(s);
};

export function validateComposeTopology(yamlText: string): ComposeTopologyValidation {
  const { services, networks, namedVolumes } = parseComposeSubset(yamlText);
  const errors: string[] = [];
  const svcNames = [...services.keys()];
  for (const n of REQUIRED_COMPOSE_SERVICES) if (!services.has(n)) errors.push(`缺少服务：${n}`);
  for (const n of svcNames) {
    if (!REQUIRED_COMPOSE_SERVICES.includes(n)) errors.push(`多余服务：${n}`);
  }
  for (const n of REQUIRED_COMPOSE_NETWORKS) if (!networks.has(n)) errors.push(`缺少网络：${n}`);
  if (networks.get("sandbox-net")?.internal === false) {
    errors.push("sandbox-net 必须声明 internal: true");
  }
  if (namedVolumes.length > 0) errors.push(`禁止声明 named volume：${namedVolumes.join(", ")}`);
  for (const [name, svc] of services) {
    const exp = EXPECTED_NETS[name];
    const actual = new Set(svc.networks);
    if (exp && (actual.size !== exp.length || !exp.every((n) => actual.has(n)))) {
      errors.push(`服务 ${name} 网络应为 [${exp.join(", ")}]`);
    }
    if (svc.environment.TZ !== "Asia/Shanghai") errors.push(`服务 ${name} 缺少 TZ=Asia/Shanghai`);
    for (const v of svc.volumes) if (!isBind(v)) errors.push(`服务 ${name} 非 bind mount：${v}`);
  }
  const fish = services.get("fish");
  if (fish) {
    if (!fish.environment.NO_PROXY) errors.push("服务 fish 缺少 NO_PROXY");
    const deps = new Set(fish.dependsOn);
    for (const d of FISH_DEPS) if (!deps.has(d)) errors.push(`服务 fish depends_on 缺少 ${d}`);
  }
  return {
    ok: errors.length === 0,
    errors,
    summary: { services: svcNames, networks: [...networks.keys()], namedVolumes },
  };
}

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
    if (argv[i] === "--force") force = true;
    else if (argv[i] === "--from" && argv[i + 1]) from = argv[++i];
    else return { ok: false, error: `creds import 不支持参数：${String(argv[i])}` };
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
    } else if (arg === "--from-file" && val) {
      if (mode === "clipboard") return { ok: false, error: "--from-clipboard 与 --from-file 互斥" };
      if (/\.txt$/i.test(val)) return { ok: false, error: "不支持 cookies.txt，仅接受 JSON" };
      mode = "file";
      opts.fromFile = val;
      i++;
    } else if (
      val &&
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
