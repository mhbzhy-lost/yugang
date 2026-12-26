/**
 * aria2 sidecar 无依赖启动入口：
 * - 将配置与 rpc-secret 写入 `/tmp/aria2.conf`（0600），绝不把密钥暴露到 `/proc/cmdline`；
 * - 未配 `ARIA2_RPC_SECRET` 时仅监听 127.0.0.1 并生成临时强随机密钥，不暴露无鉴权 RPC、不重启循环；
 * - 持久化 DHT 与 session 到 `/config`，转发 SIGTERM/SIGINT 给子进程优雅退出。
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const CONF_PATH = "/tmp/aria2.conf";
const SESSION_PATH = "/config/aria2.session";
const DHT_PATH = "/config/dht.dat";
const ARIA2_NO_PROXY =
  "localhost,127.0.0.1,::1,fish,aria2,sandbox,browser,renderer,sixty,dailyhot,cliproxyapi,host.docker.internal";

function parseAria2Proxy(raw) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:none|direct)$/i.test(trimmed)) return undefined;
  if (/[\r\n\s]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export function buildAria2Conf(env = process.env, opts = {}) {
  const rawSecret = typeof env.ARIA2_RPC_SECRET === "string" ? env.ARIA2_RPC_SECRET.trim() : "";
  const secretConfigured = rawSecret.length > 0;
  const secret = secretConfigured ? rawSecret : randomBytes(24).toString("hex");
  const sessionExists = opts.sessionExists ?? existsSync(SESSION_PATH);
  const proxy = parseAria2Proxy(env.ARIA2_PROXY);

  const lines = [
    "dir=/downloads",
    "enable-rpc=true",
    `rpc-listen-all=${secretConfigured ? "true" : "false"}`,
    "rpc-listen-port=6800",
    `rpc-secret=${secret}`,
    ...(proxy ? [`all-proxy=${proxy}`, `no-proxy=${ARIA2_NO_PROXY}`] : []),
    "continue=true",
    "auto-file-renaming=true",
    "max-connection-per-server=8",
    "split=8",
    "min-split-size=4M",
    "file-allocation=none",
    `save-session=${SESSION_PATH}`,
    "save-session-interval=60",
    ...(sessionExists ? [`input-file=${SESSION_PATH}`] : []),
    "enable-dht=true",
    `dht-file-path=${DHT_PATH}`,
    "dht-entry-point=dht.transmissionbt.com:6881",
    "bt-enable-lpd=false",
    "seed-time=0",
    "max-concurrent-downloads=5",
    "follow-torrent=mem",
    "bt-save-metadata=false",
  ];

  return { confText: `${lines.join("\n")}\n`, secretConfigured, proxy };
}

function main() {
  const { confText, secretConfigured } = buildAria2Conf(process.env);
  if (!secretConfigured) {
    console.warn("[aria2] ARIA2_RPC_SECRET 未设置：仅监听 127.0.0.1 并启用临时随机密钥");
  }
  writeFileSync(CONF_PATH, confText, { encoding: "utf8", mode: 0o600 });

  const child = spawn("aria2c", [`--conf-path=${CONF_PATH}`], {
    stdio: "inherit",
  });

  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));

  child.on("exit", (code, signal) => {
    if (signal) process.exit(128);
    process.exit(code ?? 0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
