import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  OneBotTransport,
  OpsEnvironmentPort,
  OpsProbeResult,
  OpsProcessInfo,
  OutboxRecord,
  OutboxSendOutcome,
} from "../domain/ports.ts";
import { parseSessionKey } from "../domain/session_key.ts";

export function readTextOrNull(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function getMtimeOrNull(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

function sanitizeWsUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.searchParams.has("access_token")) u.searchParams.set("access_token", "***");
    return u.toString();
  } catch {
    return rawUrl.replace(/(access_token=)[^&\s]+/gi, "$1***");
  }
}

function buildOutboxMessage(payload: Record<string, unknown>): string | Record<string, unknown>[] {
  const text = typeof payload.text === "string" ? payload.text : "";
  const replyTo = typeof payload.replyTo === "string" ? payload.replyTo : "";
  const mentions = Array.isArray(payload.mentions)
    ? payload.mentions.filter((m): m is string => typeof m === "string" && m.length > 0)
    : [];
  const imagePath = typeof payload.imagePath === "string" ? payload.imagePath : "";
  const voicePath = typeof payload.voicePath === "string" ? payload.voicePath : "";
  const filePath = typeof payload.filePath === "string" ? payload.filePath : "";
  if (!replyTo && mentions.length === 0 && !imagePath && !voicePath && !filePath) return text;
  const segs: Record<string, unknown>[] = [];
  if (replyTo) segs.push({ type: "reply", data: { id: replyTo } });
  for (const qq of mentions) segs.push({ type: "at", data: { qq } });
  if (imagePath) segs.push({ type: "image", data: { file: imagePath } });
  if (voicePath) segs.push({ type: "record", data: { file: voicePath } });
  if (filePath) segs.push({ type: "file", data: { file: filePath } });
  if (text) segs.push({ type: "text", data: { text } });
  return segs;
}

export async function sendOutboxViaTransport(
  transport: OneBotTransport,
  record: OutboxRecord,
): Promise<OutboxSendOutcome> {
  const parsed = parseSessionKey(record.sessionKey);
  if (!parsed) return { kind: "not_sent", reason: "invalid_session_key" };
  if (!transport.isConnected()) return { kind: "not_sent", reason: "连接未建立" };
  const message = buildOutboxMessage(record.payload);
  const action = parsed.kind === "group" ? "send_group_msg" : "send_private_msg";
  const targetKey = parsed.kind === "group" ? "group_id" : "user_id";
  const targetId = /^\d+$/.test(parsed.id) ? Number(parsed.id) : parsed.id;
  try {
    await transport.callAction(action, { [targetKey]: targetId, message });
    return { kind: "sent" };
  } catch (err) {
    return { kind: "uncertain", reason: err instanceof Error ? err.message : String(err) };
  }
}
export interface NodeOpsEnvOptions {
  readonly baseDir?: string;
  readonly env?: Record<string, string | undefined>;
  readonly writeStdout?: (line: string) => void;
  readonly writeStderr?: (line: string) => void;
}
function execFileText(
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<OpsProbeResult> {
  return new Promise((resolve) => {
    execFile(cmd, [...args], { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const detail = stderr.trim() || err.message.trim() || `${cmd} 执行失败`;
        resolve({ ok: false, detail: detail.split(/\r?\n/)[0] ?? detail });
        return;
      }
      const firstLine = (stdout.trim() || stderr.trim()).split(/\r?\n/)[0] ?? "ok";
      resolve({ ok: true, detail: firstLine });
    });
  });
}

function loadDotEnv(baseDir: string): Record<string, string> {
  const envPath = path.join(baseDir, ".env");
  if (!fs.existsSync(envPath)) return {};
  let raw: string;
  try {
    raw = fs.readFileSync(envPath, "utf8");
  } catch {
    return {};
  }
  const parsed: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    parsed[key] = val;
  }
  return parsed;
}

export class NodeOpsEnv implements OpsEnvironmentPort {
  readonly nodeVersion: string;
  readonly env: Record<string, string | undefined>;
  private readonly baseDir: string;
  private readonly stdoutFn: (line: string) => void;
  private readonly stderrFn: (line: string) => void;

  constructor(options: NodeOpsEnvOptions = {}) {
    this.baseDir = options.baseDir ?? process.cwd();
    this.nodeVersion = process.version;
    const dotEnv = options.env ? {} : loadDotEnv(this.baseDir);
    this.env = options.env ? { ...options.env } : { ...dotEnv, ...process.env };
    this.stdoutFn = options.writeStdout ?? ((line) => process.stdout.write(`${line}\n`));
    this.stderrFn = options.writeStderr ?? ((line) => process.stderr.write(`${line}\n`));
  }

  readText(filePath: string): string | null {
    const resolved = this.resolve(filePath);
    try {
      return fs.readFileSync(resolved, "utf8");
    } catch {
      return null;
    }
  }

  exists(filePath: string): boolean {
    return fs.existsSync(this.resolve(filePath));
  }

  probeWs(url: string, timeoutMs: number): Promise<OpsProbeResult> {
    return new Promise((resolve) => {
      let settled = false;
      let ws: WebSocket | null = null;
      const finish = (res: OpsProbeResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ws) {
          ws.onopen = ws.onerror = ws.onclose = null;
          try {
            ws.close();
          } catch {
            // ignore close errors
          }
          ws = null;
        }
        resolve(res);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, detail: `连接超时（${timeoutMs}ms）` });
      }, timeoutMs);
      try {
        ws = new WebSocket(url);
      } catch (err) {
        finish({ ok: false, detail: err instanceof Error ? err.message : String(err) });
        return;
      }
      const safeUrl = sanitizeWsUrl(url);
      ws.onopen = () => finish({ ok: true, detail: safeUrl });
      ws.onerror = () => finish({ ok: false, detail: `无法连接 ${safeUrl}` });
      ws.onclose = () => finish({ ok: false, detail: "连接在握手完成前关闭" });
    });
  }

  probeCommand(cmd: string, args: readonly string[], timeoutMs: number): Promise<OpsProbeResult> {
    return execFileText(cmd, args, timeoutMs);
  }

  async detectRunningProcesses(): Promise<readonly OpsProcessInfo[]> {
    const results: OpsProcessInfo[] = [];
    const fullPs = await new Promise<string>((resolve) => {
      execFile(
        "ps",
        ["-eo", "pid=,ppid=,args="],
        { timeout: 2000, maxBuffer: 10 * 1024 * 1024 },
        (err, out) => resolve(err ? "" : out),
      );
    });
    for (const line of fullPs.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m?.[1] || !m[2] || !m[3]) continue;
      const pid = Number.parseInt(m[1], 10);
      const args = m[3];
      if (pid === process.pid || pid === process.ppid) continue;
      if (/\bgrep\b/.test(args)) continue;
      if (/(?:^|[\s/'"])(?:cli\.ts|yugang)["']?\s+start\b/.test(args)) {
        results.push({ kind: "host", pid, label: "host-fish" });
      }
    }

    const dockerOut = await new Promise<string>((resolve) => {
      execFile(
        "docker",
        ["ps", "--format", "{{.Names}}\t{{.Image}}"],
        { timeout: 2000, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout) => resolve(err ? "" : stdout),
      );
    });
    for (const line of dockerOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [name = "", image = ""] = trimmed.split("\t");
      if (/^(?:yugang[-_])?fish(?:[-_]\d+)?$/i.test(name) || /yugang[-_]fish\b/i.test(image)) {
        results.push({ kind: "container", label: `docker:${name}` });
      }
    }

    return results;
  }

  writeStdout(line: string): void {
    this.stdoutFn(line);
  }

  writeStderr(line: string): void {
    this.stderrFn(line);
  }

  private resolve(filePath: string): string {
    return path.isAbsolute(filePath) ? filePath : path.resolve(this.baseDir, filePath);
  }
}
