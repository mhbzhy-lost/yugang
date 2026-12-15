/**
 * 本机预登录同步脚本：在本机拉起有头 Chromium 供主人手工完成站点登录，
 * 按回车后内存导出 `storageState({ indexedDB: true })` 并原子落到单 profile 登录态文件
 * `var/browser-profiles/default/storage-state.json`（本机直写或 `--ssh <host>` 远端 stdin 落盘，严格 `0600`）。
 *
 * 也支持不启动浏览器、直接导入外部 Cookie 导出 JSON（Playwright storageState / 开源 Cookie-Editor JSON 数组），
 * 用于强反自动化盾站点：用户在日常浏览器登录后导出，再经本脚本同步。Netscape cookies.txt 纯文本不再支持。
 *
 *   npm run browser:login -- [--url <startUrl>] [--proxy <url>] [--channel chrome] [--replace] [--ssh <host>]
 *   npm run browser:login -- --from-clipboard [--replace] [--ssh <host>]
 *   npm run browser:login -- --from-file <path> [--delete-file] [--replace] [--ssh <host>]
 *
 * 零明文红线：Cookie 值与导入正文只经内存、原子写与 stdin 管道，绝不进入命令行参数、日志或错误提示。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  formatStorageStateSummary,
  parseExternalCookiesJson,
  pushStorageStateOverSsh,
  summarizeStorageState,
  validateStorageState,
  writeSharedStorageState,
  type StorageStatePayload,
} from "../src/browser/login-sync.ts";

const SAFE_CHANNEL_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/;
const SAFE_TILDE_DIR_RE = /^~(\/[a-zA-Z0-9._-]+)+$/;
const SAFE_PLAIN_PATH_RE = /^\/[a-zA-Z0-9_./-]+$/;
const DEFAULT_COMPOSE_DIR = "~/yugang";

export interface BrowserLoginCliOptions {
  readonly help: boolean;
  /** 覆盖写：跳过与既有登录态合并。 */
  readonly replace: boolean;
  /** 有头登录起始页（仅 Playwright 模式）。 */
  readonly url?: string;
  /** 有头登录代理（仅 Playwright 模式）。 */
  readonly proxy?: string;
  /** 有头登录浏览器 channel（仅 Playwright 模式，如 chrome / msedge）。 */
  readonly channel?: string;
  /** 远端 `ssh` 目标（主机别名 / user@host）；缺省落本机 `var/browser-profiles/`。 */
  readonly sshHost?: string;
  /** 远端仓库目录（仅 `--ssh` 模式），缺省 `~/yugang`；profile 根目录派生自 `<compose-dir>/var/browser-profiles`。 */
  readonly composeDir?: string;
  readonly fromFile?: string;
  readonly fromClipboard: boolean;
  readonly deleteFile: boolean;
}

const USAGE_TEXT = [
  "用法:",
  "  # 有头 Chromium 登录（普通站点）",
  "  npm run browser:login -- [--url <起始网址>] [--proxy http://127.0.0.1:7897] [--channel chrome] [--replace] [--ssh <host>] [--compose-dir <dir>]",
  "  # 外部 Cookie 导出 JSON 导入（强反自动化站点：Cookie-Editor「Export as JSON」或 Playwright storageState）",
  "  npm run browser:login -- --from-clipboard [--replace] [--ssh <host>]",
  "  npm run browser:login -- --from-file <path> [--delete-file] [--replace] [--ssh <host>]",
  "",
  "说明:",
  "  登录态一律落到单 profile：var/browser-profiles/default/storage-state.json（0600）。",
  "  非 --replace 时先与既有登录态合并（保留其它站点）；--replace 直接覆盖。",
  "  缺省落本机 var/browser-profiles/；--ssh <host> 时经 stdin 在远端 umask 077 + tmp + mv 原子落盘。",
  "  下轮 browser 子代理新 daemon 启动时自动 state load 热生效，无需重启容器。",
].join("\n");

function requireFlagValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value === "") {
    throw new Error(`${flag} 需要一个值`);
  }
  return value;
}

function parseOptionalUrl(raw: string, flag: string, allowedProtocols: readonly string[]): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${flag} 不能为空`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${flag} 不是合法 URL: ${trimmed}`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`${flag} 仅支持协议 ${allowedProtocols.join(" / ")}: ${parsed.protocol}`);
  }
  return parsed.href;
}

function parseSshHost(raw: string): string {
  const trimmed = raw.trim();
  if (!SAFE_SSH_HOST_RE.test(trimmed)) {
    throw new Error("--ssh 仅允许主机别名或 user@host（字母数字 . _ @ -，≤128 字符）");
  }
  return trimmed;
}

function parseComposeDir(raw: string): string {
  const trimmed = raw.trim();
  if (!SAFE_TILDE_DIR_RE.test(trimmed) && !SAFE_PLAIN_PATH_RE.test(trimmed)) {
    throw new Error("--compose-dir 仅允许 ~/path 或 /path 形式（不允许空白、引号或 shell 元字符）");
  }
  return trimmed.replace(/\/+$/, "");
}

export function parseBrowserLoginArgs(argv: readonly string[]): BrowserLoginCliOptions {
  let help = false;
  let replace = false;
  let fromClipboard = false;
  let deleteFile = false;
  let channel: string | undefined;
  let fromFile: string | undefined;
  let url: string | undefined;
  let proxy: string | undefined;
  let sshHost: string | undefined;
  let composeDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--replace") {
      replace = true;
      continue;
    }
    if (arg === "--from-clipboard") {
      fromClipboard = true;
      continue;
    }
    if (arg === "--delete-file") {
      deleteFile = true;
      continue;
    }
    if (arg === "--from-file") {
      if (fromFile !== undefined) {
        throw new Error("--from-file 只能指定一次");
      }
      const value = requireFlagValue(argv, i, arg).trim();
      if (!value.startsWith("/")) {
        throw new Error("--from-file 仅接受绝对路径");
      }
      fromFile = value;
      i += 1;
      continue;
    }
    if (arg === "--url") {
      url = parseOptionalUrl(requireFlagValue(argv, i, arg), "--url", ["http:", "https:"]);
      i += 1;
      continue;
    }
    if (arg === "--proxy") {
      proxy = parseOptionalUrl(requireFlagValue(argv, i, arg), "--proxy", ["http:", "https:", "socks5:"]);
      i += 1;
      continue;
    }
    if (arg === "--channel") {
      channel = requireFlagValue(argv, i, arg).trim();
      if (!SAFE_CHANNEL_RE.test(channel)) {
        throw new Error("--channel 仅允许 1..32 位字母 / 数字 / 下划线 / 连字符（如 chrome、msedge）");
      }
      i += 1;
      continue;
    }
    if (arg === "--ssh") {
      if (sshHost !== undefined) {
        throw new Error("--ssh 只能指定一次");
      }
      sshHost = parseSshHost(requireFlagValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--compose-dir") {
      if (composeDir !== undefined) {
        throw new Error("--compose-dir 只能指定一次");
      }
      composeDir = parseComposeDir(requireFlagValue(argv, i, arg));
      i += 1;
      continue;
    }
    throw new Error(`未知参数: ${arg}（单 profile 架构已移除 --persona / --shared / --domains / --list / --revoke / --fish）`);
  }

  if (help) {
    return {
      help: true,
      replace,
      url,
      proxy,
      channel,
      sshHost,
      composeDir,
      fromFile,
      fromClipboard,
      deleteFile,
    };
  }

  if (fromFile !== undefined && fromClipboard) {
    throw new Error("--from-file 与 --from-clipboard 不能同时指定");
  }
  if (deleteFile && fromFile === undefined) {
    throw new Error("--delete-file 必须搭配 --from-file");
  }
  const externalImport = fromFile !== undefined || fromClipboard;
  if (externalImport && url !== undefined) {
    throw new Error("--from-file / --from-clipboard 不可与 --url 混用");
  }
  if (externalImport && proxy !== undefined) {
    throw new Error("--from-file / --from-clipboard 不可与 --proxy 混用");
  }
  if (externalImport && channel !== undefined) {
    throw new Error("--from-file / --from-clipboard 不可与 --channel 混用");
  }
  if (composeDir !== undefined && sshHost === undefined) {
    throw new Error("--compose-dir 必须搭配 --ssh");
  }

  return {
    help: false,
    replace,
    url,
    proxy,
    channel,
    sshHost,
    composeDir,
    fromFile,
    fromClipboard,
    deleteFile,
  };
}

interface PlaywrightModuleLike {
  chromium: {
    launchPersistentContext(
      userDataDir: string,
      options: Record<string, unknown>,
    ): Promise<{
      pages(): Array<{ goto(url: string, opts?: Record<string, unknown>): Promise<unknown> }>;
      newPage(): Promise<{ goto(url: string, opts?: Record<string, unknown>): Promise<unknown> }>;
      storageState(opts: { indexedDB: boolean }): Promise<unknown>;
      close(): Promise<void>;
    }>;
  };
}

async function loadPlaywright(): Promise<PlaywrightModuleLike> {
  // PLAYWRIGHT_MODULE_PATH：指向本机已安装的 playwright（目录或入口文件），避免为了联调污染仓库 package.json
  const customPath = process.env.PLAYWRIGHT_MODULE_PATH?.trim();
  try {
    if (customPath) {
      const require = createRequire(import.meta.url);
      return require(customPath) as PlaywrightModuleLike;
    }
    return (await import("playwright")) as unknown as PlaywrightModuleLike;
  } catch {
    console.error("[browser:login] 未检测到可用的 playwright 依赖（本机按需安装，不写入 dependencies）。");
    console.error("请任选其一：");
    console.error("  npm i -D playwright@1.52.0 && npx playwright install chromium");
    console.error(
      customPath
        ? `  检查 PLAYWRIGHT_MODULE_PATH=${customPath} 是否指向有效的 playwright 包`
        : "  PLAYWRIGHT_MODULE_PATH=<本机 playwright 包路径> 指向已安装的 playwright，并加 --channel chrome 复用系统 Chrome",
    );
    process.exit(1);
  }
}

function warnIfCookieFileWorldReadable(filePath: string): void {
  try {
    const mode = statSync(filePath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      console.warn(
        `[browser:login] 提示：Cookie 文件权限为 ${mode.toString(8).padStart(3, "0")}（组 / 其他用户可读），建议 chmod 600 并在导入后删除或加 --delete-file。`,
      );
    }
  } catch {
    // stat 失败交给 readFileSync 统一报错
  }
}

/**
 * 读取 macOS 剪贴板并立即清空；任一步失败都中止（清空失败时绝不继续导入，避免凭据残留）。
 */
function readClipboardAndClear(): string {
  if (process.platform !== "darwin") {
    throw new Error("--from-clipboard 仅支持 macOS（依赖 pbpaste / pbcopy）；其它系统请改用 --from-file <path>");
  }
  let text: string;
  try {
    text = execFileSync("pbpaste", [], { encoding: "utf8" });
  } catch {
    throw new Error("读取剪贴板失败（pbpaste 不可用）；请改用 --from-file <path>");
  }
  try {
    execFileSync("pbcopy", [], { input: "" });
  } catch {
    throw new Error(
      "读取后清空剪贴板失败（pbcopy 不可用）：为避免凭据残留已中止导入，请手动清空剪贴板后改用 --from-file <path>",
    );
  }
  console.log("[browser:login] 已读取剪贴板并立即清空（pbcopy 写入空串）。");
  return text;
}

function detectExternalSourceKind(raw: string): string {
  // 调用时正文已解析成功，只需按顶层形态区分两种受支持格式
  const head = raw.replace(/^\uFEFF/, "").trimStart();
  if (head.startsWith("[")) return "Cookie-Editor JSON 数组";
  return "JSON 对象（Playwright storageState）";
}

function describeTarget(opts: BrowserLoginCliOptions): string {
  const composeDir = opts.composeDir ?? DEFAULT_COMPOSE_DIR;
  return opts.sshHost ? `ssh ${opts.sshHost}:${composeDir}/var/browser-profiles/default/storage-state.json` : "本机 var/browser-profiles/default/storage-state.json";
}

/**
 * 落盘登录态：`--ssh` 时经 stdin 远端原子落盘（非 `--replace` 先读合并），否则本机原子写 `0600`。
 */
async function persistStorageState(
  storageState: StorageStatePayload,
  opts: BrowserLoginCliOptions,
): Promise<{ target: string; summaryText: string }> {
  if (opts.sshHost) {
    const pushed = await pushStorageStateOverSsh(storageState, {
      sshTarget: opts.sshHost,
      remoteRoot: join(opts.composeDir ?? DEFAULT_COMPOSE_DIR, "var", "browser-profiles"),
      replace: opts.replace,
    });
    return {
      target: describeTarget(opts),
      summaryText: formatStorageStateSummary({ target: describeTarget(opts), ...pushed.summary }),
    };
  }
  const written = writeSharedStorageState(storageState, { replace: opts.replace });
  return {
    target: written.path,
    summaryText: formatStorageStateSummary({ target: written.path, ...written.summary }),
  };
}

async function runExternalImport(opts: BrowserLoginCliOptions): Promise<void> {
  let sourceLabel: string;

  let raw: string;
  if (opts.fromClipboard) {
    raw = readClipboardAndClear();
    sourceLabel = "剪贴板";
  } else {
    const filePath = opts.fromFile as string;
    warnIfCookieFileWorldReadable(filePath);
    raw = readFileSync(filePath, "utf8");
    sourceLabel = filePath;
  }

  try {
    let storageState: StorageStatePayload;
    try {
      storageState = parseExternalCookiesJson(raw);
    } catch (err) {
      console.error(`[browser:login] ✗ ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("外部 Cookie 导入正文解析失败（未写入任何数据）");
    }
    const localSummary = summarizeStorageState(storageState);

    console.log(`[browser:login] 外部导入来源: ${sourceLabel}（格式: ${detectExternalSourceKind(raw)}，不启动浏览器）`);
    console.log("[browser:login] 本次解析摘要（不含任何凭据明文）：");
    console.log(formatStorageStateSummary({ target: describeTarget(opts), ...localSummary }));

    if (localSummary.cookieCount === 0 && localSummary.originCount === 0) {
      console.log(`[browser:login] 未解析到 Cookie 或 Origin 数据，跳过写入${opts.deleteFile ? "（源文件未删除）" : ""}。`);
      return;
    }

    console.log(`[browser:login] 正在${opts.replace ? "覆盖" : "合并"}写入单 profile 登录态...`);
    let persisted: Awaited<ReturnType<typeof persistStorageState>>;
    try {
      persisted = await persistStorageState(storageState, opts);
    } catch (err) {
      if (opts.deleteFile && opts.fromFile) {
        console.error(`[browser:login] 写入失败，源文件保留未删除（修正后可重试，或手工删除）: ${opts.fromFile}`);
      }
      throw err;
    }

    console.log("[browser:login] ✓ 登录态已原子落盘（0600）：");
    console.log(persisted.summaryText);

    if (opts.deleteFile && opts.fromFile) {
      rmSync(opts.fromFile, { force: true });
      console.log(`[browser:login] 已删除源文件: ${opts.fromFile}`);
    }
  } catch (err) {
    if (opts.fromClipboard) {
      console.error("[browser:login] 剪贴板已在读取后清空；如需重试请重新在 Cookie-Editor 中导出复制。");
    }
    throw err;
  }
}

async function main(): Promise<void> {
  let opts: BrowserLoginCliOptions;
  try {
    opts = parseBrowserLoginArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[browser:login] ${err instanceof Error ? err.message : String(err)}`);
    console.error(`\n${USAGE_TEXT}`);
    process.exit(1);
  }

  if (opts.help) {
    console.log(USAGE_TEXT);
    return;
  }

  if (opts.fromFile !== undefined || opts.fromClipboard) {
    await runExternalImport(opts);
    return;
  }

  const playwright = await loadPlaywright();
  const userDataDir = mkdtempSync(join(tmpdir(), "yugang-browser-login-"));
  let context: Awaited<ReturnType<PlaywrightModuleLike["chromium"]["launchPersistentContext"]>> | null = null;
  let rl: ReturnType<typeof createInterface> | null = null;

  try {
    context = await playwright.chromium.launchPersistentContext(userDataDir, {
      headless: false,
      viewport: { width: 1280, height: 800 },
      ...(opts.proxy ? { proxy: { server: opts.proxy } } : {}),
      ...(opts.channel ? { channel: opts.channel } : {}),
    });

    const page = context.pages()[0] ?? (await context.newPage());
    if (opts.url) {
      try {
        await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      } catch (err) {
        console.warn(
          `[browser:login] 初始页面打开未完成（可直接在浏览器中手动导航）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    console.log(`[browser:login] 已打开临时有头 Chromium${opts.channel ? `（channel: ${opts.channel}）` : ""}`);
    console.log(`  同步目标: ${describeTarget(opts)}${opts.replace ? "（--replace 覆盖）" : "（与既有登录态合并）"}`);
    console.log("请在 Chromium 中完成登录；完成后回到本终端按 Enter 导出并同步登录态（输入 q 回车取消）：");

    rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question("> ");
    rl.close();
    rl = null;

    const trimmed = answer.trim().toLowerCase();
    if (trimmed === "q" || trimmed === "quit" || trimmed === "cancel") {
      console.log("[browser:login] 已取消，未同步任何登录态。");
      return;
    }

    const rawState = await context.storageState({ indexedDB: true });
    const storageState = validateStorageState(rawState);
    const localSummary = summarizeStorageState(storageState);

    await context.close();
    context = null;

    console.log("[browser:login] 本次采集摘要（不含任何凭据明文）：");
    console.log(formatStorageStateSummary({ target: describeTarget(opts), ...localSummary }));

    if (localSummary.cookieCount === 0 && localSummary.originCount === 0) {
      console.log("[browser:login] 未采集到 Cookie 或 Origin 数据，跳过写入。");
      return;
    }

    console.log(`[browser:login] 正在${opts.replace ? "覆盖" : "合并"}写入单 profile 登录态...`);
    const persisted = await persistStorageState(storageState, opts);

    console.log("[browser:login] ✓ 登录态已原子落盘（0600）：");
    console.log(persisted.summaryText);
  } finally {
    rl?.close();
    if (context) {
      try {
        await context.close();
      } catch {
        // 忽略关闭异常
      }
    }
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[browser:login] ✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
