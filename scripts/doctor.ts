/**
 * 体检：把启动需要的东西挨个查一遍，缺什么直接说怎么补。
 *   npm run doctor
 */
import { AUTH_PATH, DATA_HOME as HOME, REPO_ROOT } from "../src/paths.ts";
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { newsTargetGroup, sixtyHealth, dailyhotHealth, effectiveNewsTopics, needsDailyhotSource, needsSixtySource, serviceBaseUrl } from "./lib/deps.ts";
import { DEFAULT_DAILYHOT_API_ROOT, DEFAULT_60S_API_ROOT } from "../src/external/news-services.ts";
import { IlinkStateStore } from "../src/adapters/wechat/ilink-state.ts";


const rows: [boolean, string, string][] = [];

function check(ok: boolean, label: string, fix: string): void {
  rows.push([ok, label, ok ? "" : fix]);
}

check(Number(process.versions.node.split(".")[0]) >= 22, `Node ${process.versions.node}`, "需要 Node 22+");
check(existsSync("node_modules"), "Node 依赖", "npm install");
const inContainer = process.env.YUGANG_CONTAINER === "1";
// 容器形态：env 由 compose env_file 注入，容器内**不存在 .env 文件**——那不是缺配置。
check(inContainer || existsSync(".env"), inContainer ? "env 已注入（compose env_file）" : ".env 存在", "cp .env.example .env");

// 平台开关：QQ 默认开（显式 false 才关），微信默认开前必须先扫码登录
const qqEnabled = process.env.QQ_ENABLED !== "false";
const wechatEnabled = process.env.WECHAT_ENABLED === "true";
if (!qqEnabled && !wechatEnabled) {
  check(false, "至少启用一个平台", "QQ_ENABLED / WECHAT_ENABLED 都关了，鱼没有可服务的平台");
}

// ── QQ（OneBot v11）──────────────────────────────────────────
if (qqEnabled) {
  const required = ["ONEBOT_WS_URL", "MASTER_QQ", "GROUPS"] as const;
  for (const name of required) {
    check(Boolean(process.env[name]), `env ${name}`, "在 .env 里填上");
  }
  check(Boolean(process.env.ONEBOT_TOKEN), "env ONEBOT_TOKEN", "没设 token 也能跑，但本机其它进程能连进来");

  // 容器形态：协议端是兄弟容器，本地没有 napcat 包；下面的 WS 可达性已覆盖它。
  if (!inContainer) {
    const protocol = join(HOME, "protocol", "napcat");
    check(existsSync(join(protocol, "napcat.mjs")) || Boolean(process.env.PROTOCOL_CMD), "协议端安装", "npm run protocol install");
  }

  if (process.platform === "darwin") {
    check(existsSync("/Applications/QQ.app"), "QQ.app", "brew install --cask qq");
  }

  const ws = process.env.ONEBOT_WS_URL ?? "ws://127.0.0.1:3001";
  check(await reachable(ws), `协议端 ${ws} 可达`, "先把协议端起起来并扫码登录");
}

// ── 微信（官方 iLink）──────────────────────────────────────
if (wechatEnabled) {
  const auth = new IlinkStateStore({ authPath: AUTH_PATH }).loadAuth();
  check(auth !== undefined, "微信登录态（config/auth.json 的 wechat 键）", "npm run wechat login 扫码后重启鱼");
  if (existsSync(AUTH_PATH)) {
    check((statSync(AUTH_PATH).mode & 0o777) === 0o600, "config/auth.json 权限 600", "chmod 600 config/auth.json");
  }
  check(Boolean(process.env.MASTER_WECHAT), "env MASTER_WECHAT", "把登录成功时打印的 ilink 用户 id 填进 .env，否则微信私聊都是陌生人");
  if (auth && process.env.MASTER_WECHAT) {
    check(auth.ilinkUserId === process.env.MASTER_WECHAT, "MASTER_WECHAT 与登录用户一致", `登录用户是 ${auth.ilinkUserId}；不一致就重新登录或改 .env`);
  }
  const apiBase = auth?.apiBase || process.env.WECHAT_API_BASE || "https://ilinkai.weixin.qq.com";
  check(await httpReachable(`${apiBase}/ilink/bot/get_bot_qrcode?bot_type=3`), `iLink 接口 ${apiBase} 可达`, "查网络 / 代理（容器内检查 NO_PROXY 与出站代理）");
}

const models = resolve("config/models.json");
check(existsSync(models), "config/models.json", "cp config/models.example.json config/models.json（本机配置，gitignore）");
check(existsSync(resolve("config/auth.json")), "config/auth.json", "npm run creds import");

// 新闻：只有配置了 targetGroup 才查（开发机不需要）。按当前生效 topics 实际引用的源按需探活：
// 缺省 topic 以 DailyHotApi 为主，既不漏检 dailyhot，也不在纯 DailyHot 配置下误报 60s。
if (newsTargetGroup().length > 0) {
  const topics = effectiveNewsTopics();
  if (needsDailyhotSource(topics)) {
    const base = serviceBaseUrl(process.env.DAILYHOT_BASE_URL, DEFAULT_DAILYHOT_API_ROOT);
    check(await dailyhotHealth(base), `dailyhot 新闻服务 ${base} 可达`, "docker compose up -d dailyhot（compose.yaml 侧车），或核对 DAILYHOT_BASE_URL");
  }
  if (needsSixtySource(topics)) {
    const base = serviceBaseUrl(process.env.SIXTY_BASE_URL, DEFAULT_60S_API_ROOT);
    check(await sixtyHealth(base), `60s 新闻服务 ${base} 可达`, "npm run deps，或按 runbook 起 60s 容器");
  }
}

// 视频抽帧依赖（可缺省：缺了只是没有画面描述，元信息仍可用）
check(spawnSync("ffmpeg", ["-version"]).status === 0, "ffmpeg（视频抽帧）", inContainer ? "镜像里装 ffmpeg" : "brew install ffmpeg");
const videoPython = process.env.VIDEO_PYTHON ?? join(process.env.HOME ?? "", "tts", ".venv-video", "bin", "python");
check(existsSync(videoPython), "video python（PyAV）", `装 venv 或设 VIDEO_PYTHON（当前 ${videoPython}）`);

// 图像后端：macOS 用系统 sips，其它平台（含容器）用 sharp worker。
// 缺了会**静默丢图**——模型看不到任何图片且不报错，所以必须体检。
if (process.platform === "darwin") {
  check(spawnSync("sips", ["--help"]).status === 0, "sips（图像压缩）", "macOS 自带，异常请检查系统");
} else {
  const sharpOk = spawnSync(process.execPath, ["-e", "require('sharp')"], { cwd: REPO_ROOT }).status === 0;
  check(sharpOk, "sharp（图像压缩）", "npm install sharp");
}

if (inContainer) {
  // comfy 端点只认 loopback（防 SSRF 的安全不变量），容器内靠 socat 转发到宿主机隧道。
  check(spawnSync("socat", ["-V"]).status === 0, "socat（ComfyUI 转发）", "镜像里装 socat");
  // HEIC 解码：sharp 预编译包没有 libde265，必须靠系统 heif-convert。
  // 缺了只会丢 iPhone 原图（HEIC），其它格式正常——正是需要体检才能发现的那类缺口。
  check(spawnSync("sh", ["-c", "command -v heif-convert"]).status === 0, "heif-convert（HEIC 解码）", "镜像里装 libheif-examples + libheif-plugin-libde265");
  // 功能级而非 TCP：socat 无条件 accept，上游隧道断了 TCP 也连得上（旧实现因此假绿）。
  // 必须经转发拿到真实 HTTP 应答，才说明 Windows 那侧的 ComfyUI 真的活着。
  check(await comfyAlive("http://127.0.0.1:18190"), "ComfyUI 经 socat→宿主隧道可用", "查宿主 SSH 隧道与 Windows 侧 ComfyUI（socat 在听不代表上游通）");
  if (process.env.LOCAL_DRAW_LLM_URL) {
    check(await localDrawLlmAlive(process.env.LOCAL_DRAW_LLM_URL), "Local Draw LLM 经 socat→宿主隧道可用", "查宿主 SSH 隧道与 WSL 侧 llama-server（/health）");
  }
}

for (const [ok, label, fix] of rows) {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ← ${fix}`}`);
}

const failed = rows.filter(([ok, , fix]) => !ok && fix).length;
console.log(failed === 0 ? "\n全都齐了，npm start" : `\n还有 ${failed} 项要补`);

/** ComfyUI 功能级探活：必须拿到真实 HTTP 应答，TCP 连得上不算（socat 无条件 accept）。 */
async function comfyAlive(base: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return false;
    const body = await res.json() as { system?: { comfyui_version?: string } };
    return typeof body?.system?.comfyui_version === "string";
  } catch {
    return false;
  }
}

async function localDrawLlmAlive(raw: string): Promise<boolean> {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" || u.hostname !== "127.0.0.1") return false;
    const res = await fetch(`${u.origin}/health`, { signal: AbortSignal.timeout(6000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function reachable(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const done = (ok: boolean) => {
      try {
        ws.close();
      } catch {}
      resolve(ok);
    };
    ws.addEventListener("open", () => done(true), { once: true });
    ws.addEventListener("error", () => done(false), { once: true });
    setTimeout(() => done(false), 2500).unref?.();
  });
}

/** HTTP 可达性：拿到任意应答（含 4xx）即算网络通，只排除连不上 / DNS / TLS 失败。 */
async function httpReachable(url: string): Promise<boolean> {
  try {
    await fetch(url, { method: "GET", signal: AbortSignal.timeout(6000) });
    return true;
  } catch {
    return false;
  }
}
