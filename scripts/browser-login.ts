/**
 * 本机预登录同步脚本：在本机拉起有头 Chromium 供主人手工完成站点登录，
 * 按回车后内存导出 `storageState({ indexedDB: true })` 并推送到运行中的 `browser` 容器。
 *
 * 也支持不启动浏览器、直接导入外部 Cookie 导出（Playwright storageState / 开源 Cookie-Editor JSON /
 * Netscape cookies.txt），用于强反自动化盾站点：用户在日常浏览器登录后导出，再经本脚本同步。
 *
 *   npm run browser:login -- --persona <name> [--url <startUrl>] [--proxy <url>] [--fish | --ssh macmini]
 *   npm run browser:login -- --shared --from-clipboard [--domains d1,d2] [--fish]
 *   npm run browser:login -- --persona <name> --from-file <path> [--delete-file] [--fish]
 *
 * 零明文红线：Cookie 值与导入正文只经内存与 stdin 管道，绝不进入命令行参数、日志或错误提示。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  filterStorageStateByDomains,
  formatProfileListSummary,
  formatStorageStateSummary,
  listProfilesInContainer,
  parseExternalCookiesInput,
  pushStorageStateToContainer,
  revokeSharedDomainInContainer,
  summarizeStorageState,
  validateStorageState,
  type StorageStatePayload,
} from "../src/browser/login-sync.ts";
import { normalizeDomainRule, sanitizePersonaDirName } from "../src/browser/ssrf.ts";

const SAFE_CHANNEL_RE = /^[a-zA-Z0-9_-]{1,32}$/;

export interface BrowserLoginCliOptions {
  readonly help: boolean;
  readonly shared: boolean;
  readonly list: boolean;
  readonly persona?: string;
  readonly revoke?: string;
  readonly domains?: string[];
  readonly url?: string;
  readonly proxy?: string;
  readonly channel?: string;
  readonly sshHost?: string;
  readonly viaFish: boolean;
  readonly composeDir?: string;
  readonly fromFile?: string;
  readonly fromClipboard: boolean;
  readonly deleteFile: boolean;
}

const USAGE_TEXT = [
  "用法:",
  "  # 有头 Playwright 模式：本机拉起临时 Chromium 手工登录后按 Enter 导出同步",
  "  npm run browser:login -- --persona <人格名> [--domains d1,d2] [--url <startUrl>] [--proxy <url>] [--channel chrome] [--fish | --ssh <host>]",
  "  npm run browser:login -- --shared [--domains d1,d2] [--url <startUrl>] [--proxy <url>] [--channel chrome] [--fish | --ssh <host>]",
  "",
  "  # 外部 Cookie 导入模式（不启动浏览器）：来源可为 Playwright storageState / 开源 Cookie-Editor JSON / Netscape cookies.txt",
  "  npm run browser:login -- --shared --from-clipboard [--domains d1,d2] [--fish | --ssh <host>]",
  "  npm run browser:login -- --persona <人格名> --from-file <path> [--delete-file] [--domains d1,d2] [--fish | --ssh <host>]",
  "",
  "  # 只读管理",
  "  npm run browser:login -- --list [--fish | --ssh <host>]",
  "  npm run browser:login -- --shared --revoke <domain> [--fish | --ssh <host>]",
  "",
  "选项:",
  "  --persona <name>        目标人格名（对应 var/browser-profiles/<name>，与 --shared 互斥）",
  "  --shared                操作所有人格共享的公共凭据池 (_shared)",
  "  --domains <d1,d2>       仅导出并导入指定域名及其子域（可多次指定或逗号分隔）",
  "  --list                  查看容器内公共凭据池与各人格元数据摘要（不启动浏览器）",
  "  --revoke <domain>       与 --shared 搭配，从公共池撤销指定域名及其子域（不启动浏览器）",
  "  --url <startUrl>        启动后自动打开的初始 http(s) 网址",
  "  --proxy <url>           本机 Chromium 使用的代理（如 http://127.0.0.1:7897）",
  "  --channel <name>        本机 Playwright 复用系统浏览器通道（如 chrome；需本机已装对应浏览器）",
  "  --from-file <path>      从本地文件导入 Cookie（不启动浏览器；导入成功后可用 --delete-file 删除源文件）",
  "  --from-clipboard        从 macOS 剪贴板导入 Cookie（pbpaste 读取后立即 pbcopy 清空；不启动浏览器）",
  "  --delete-file           仅搭配 --from-file：导入成功后删除源文件（导入失败不删，可重试）",
  "  --fish                  经 .agents/skills/ops/scripts/fish.sh → home-connect 同步到 macmini 线上容器（默认 ~/yugang）",
  "  --ssh <host>            通过 SSH 直连别名同步到远端主机容器（如 --ssh macmini；与 --fish 互斥）",
  "  --compose-dir <dir>     远端或本机 compose.yaml 所在目录（--ssh 默认 ~/yugang；--fish 省略时沿用 fish.sh 的 cd ~/yugang）",
  "  -h, --help              显示此帮助",
].join("\n");

function requireFlagValue(argv: readonly string[], index: number, flag: string): string {
  const val = argv[index + 1];
  if (val === undefined || val.startsWith("-")) {
    throw new Error(`参数 ${flag} 缺少取值`);
  }
  return val;
}

function validateOptionalUrl(raw: string, flag: string, allowedProtocols: readonly string[]): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${flag} 不是合法 URL: ${raw}`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`${flag} 仅支持协议 ${allowedProtocols.join(" / ")}: ${parsed.protocol}`);
  }
  return parsed.href;
}

export function parseBrowserLoginArgs(argv: readonly string[]): BrowserLoginCliOptions {
  let help = false;
  let shared = false;
  let list = false;
  let viaFish = false;
  let fromClipboard = false;
  let deleteFile = false;
  let persona: string | undefined;
  let revoke: string | undefined;
  let channel: string | undefined;
  let fromFile: string | undefined;
  const domainSet = new Set<string>();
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
    if (arg === "--shared") {
      shared = true;
      continue;
    }
    if (arg === "--list") {
      list = true;
      continue;
    }
    if (arg === "--fish") {
      viaFish = true;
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
    if (arg === "--persona") {
      persona = sanitizePersonaDirName(requireFlagValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--revoke") {
      if (revoke !== undefined) {
        throw new Error("--revoke 只能指定一次");
      }
      revoke = normalizeDomainRule(requireFlagValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--domains") {
      const rawList = requireFlagValue(argv, i, arg);
      const parts = rawList
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length === 0) {
        throw new Error("--domains 不能为空");
      }
      for (const part of parts) {
        domainSet.add(normalizeDomainRule(part));
      }
      i += 1;
      continue;
    }
    if (arg === "--url") {
      url = validateOptionalUrl(requireFlagValue(argv, i, arg), "--url", ["http:", "https:"]);
      i += 1;
      continue;
    }
    if (arg === "--proxy") {
      proxy = validateOptionalUrl(
        requireFlagValue(argv, i, arg),
        "--proxy",
        ["http:", "https:", "socks5:"],
      );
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
    if (arg === "--from-file") {
      if (fromFile !== undefined) {
        throw new Error("--from-file 只能指定一次");
      }
      fromFile = requireFlagValue(argv, i, arg).trim();
      if (!fromFile) throw new Error("--from-file 不能为空");
      i += 1;
      continue;
    }
    if (arg === "--ssh") {
      sshHost = requireFlagValue(argv, i, arg).trim();
      if (!sshHost) throw new Error("--ssh 不能为空");
      i += 1;
      continue;
    }
    if (arg === "--compose-dir") {
      composeDir = requireFlagValue(argv, i, arg).trim();
      if (!composeDir) throw new Error("--compose-dir 不能为空");
      i += 1;
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }

  const domains = domainSet.size > 0 ? Array.from(domainSet).sort() : undefined;
  const externalImport = fromFile !== undefined || fromClipboard;

  if (!help) {
    if (viaFish && sshHost) {
      throw new Error("--fish 与 --ssh 不能同时指定");
    }
    if (fromFile !== undefined && fromClipboard) {
      throw new Error("--from-file 与 --from-clipboard 不能同时指定");
    }
    if (deleteFile && fromFile === undefined) {
      throw new Error("--delete-file 必须搭配 --from-file 使用");
    }
    if (list && (shared || persona || revoke || domains || url || proxy)) {
      throw new Error("--list 不能与 --shared / --persona / --revoke / --domains / --url / --proxy 同时使用");
    }
    if (list && externalImport) {
      throw new Error("--from-file / --from-clipboard 不能与 --list 同时使用");
    }
    if (list && channel) {
      throw new Error("--channel 不能与 --list / --revoke 同时使用");
    }
    if (shared && persona) {
      throw new Error("--shared 与 --persona 不能同时指定");
    }
    if (revoke && !shared) {
      throw new Error("--revoke 必须与 --shared 搭配使用");
    }
    if (revoke && (domains || url || proxy)) {
      throw new Error("--revoke 不能与 --domains / --url / --proxy 同时使用");
    }
    if (revoke && externalImport) {
      throw new Error("--from-file / --from-clipboard 不能与 --revoke 同时使用");
    }
    if (revoke && channel) {
      throw new Error("--channel 不能与 --list / --revoke 同时使用");
    }
    if (externalImport) {
      if (url || proxy || channel) {
        throw new Error("--from-file / --from-clipboard 不能与 --url / --proxy / --channel 同时使用（外部导入不启动浏览器）");
      }
      if (!shared && !persona) {
        throw new Error("--from-file / --from-clipboard 必须搭配 --shared 或 --persona <人格名>");
      }
    }
    if (!list && !shared && !persona) {
      throw new Error("必须指定 --persona <人格名>、--shared 或 --list");
    }
  }

  return {
    help,
    shared,
    list,
    persona,
    revoke,
    domains,
    url,
    proxy,
    channel,
    sshHost,
    viaFish,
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
  // 调用时正文已解析成功，只需按顶层形态区分三种受支持格式
  const head = raw.replace(/^\uFEFF/, "").trimStart();
  if (head.startsWith("[")) return "Cookie-Editor JSON 数组";
  if (head.startsWith("{")) return "JSON 对象（Playwright storageState）";
  return "Netscape cookies.txt";
}

async function runExternalImport(opts: BrowserLoginCliOptions): Promise<void> {
  const target = opts.shared ? { shared: true } : { persona: opts.persona };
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
      storageState = parseExternalCookiesInput(raw);
    } catch (err) {
      console.error(`[browser:login] ✗ ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("外部 Cookie 导入正文解析失败（未推送任何数据）");
    }
    if (opts.domains?.length) {
      storageState = filterStorageStateByDomains(storageState, opts.domains);
    }
    const localSummary = summarizeStorageState(storageState);

    console.log(`[browser:login] 外部导入来源: ${sourceLabel}（格式: ${detectExternalSourceKind(raw)}，不启动浏览器）`);
    console.log("[browser:login] 本次解析摘要（不含任何凭据明文）：");
    console.log(
      formatStorageStateSummary({
        ...target,
        ...localSummary,
      }),
    );

    if (localSummary.cookieCount === 0 && localSummary.originCount === 0) {
      console.log(
        opts.domains?.length
          ? `[browser:login] 未解析到命中 --domains (${opts.domains.join(", ")}) 的 Cookie 或 Origin 数据，跳过推送${opts.deleteFile ? "（源文件未删除）" : ""}。`
          : `[browser:login] 未解析到 Cookie 或 Origin 数据，跳过推送${opts.deleteFile ? "（源文件未删除）" : ""}。`,
      );
      return;
    }

    console.log("[browser:login] 正在增量合并并导入到 browser 容器...");
    let imported: Awaited<ReturnType<typeof pushStorageStateToContainer>>;
    try {
      imported = await pushStorageStateToContainer({
        ...target,
        storageState,
        viaFish: opts.viaFish,
        sshHost: opts.sshHost,
        composeDir: opts.composeDir,
      });
    } catch (err) {
      if (opts.deleteFile && opts.fromFile) {
        console.error(`[browser:login] 导入失败，源文件保留未删除（修正后可重试，或手工删除）: ${opts.fromFile}`);
      }
      throw err;
    }

    console.log("[browser:login] ✓ 登录态已合并持久化到容器 profile：");
    console.log(formatStorageStateSummary(imported));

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

  if (opts.list) {
    const listed = await listProfilesInContainer({
      viaFish: opts.viaFish,
      sshHost: opts.sshHost,
      composeDir: opts.composeDir,
    });
    console.log(formatProfileListSummary(listed));
    return;
  }

  if (opts.shared && opts.revoke) {
    const revoked = await revokeSharedDomainInContainer({
      domain: opts.revoke,
      viaFish: opts.viaFish,
      sshHost: opts.sshHost,
      composeDir: opts.composeDir,
    });
    console.log(`[browser:login] ✓ 已从公共凭据池撤销域名: ${revoked.domain} (rev=${revoked.revision})`);
    console.log(`  清理 Cookie: ${revoked.removedCookies}，清理 Origin: ${revoked.removedOrigins}`);
    console.log(
      `  剩余公共域名 (${revoked.remainingDomains.length}): ${revoked.remainingDomains.length ? revoked.remainingDomains.join(", ") : "无"}`,
    );
    return;
  }

  if (!opts.shared && !opts.persona) {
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

    const targetLabel = opts.viaFish
      ? `fish.sh → macmini (~/yugang${opts.composeDir ? ` / ${opts.composeDir}` : ""})`
      : opts.sshHost
        ? `SSH ${opts.sshHost} (${opts.composeDir ?? "~/yugang"})`
        : `本机 docker compose${opts.composeDir ? ` (${opts.composeDir})` : ""}`;
    console.log(`[browser:login] 已打开临时有头 Chromium${opts.channel ? `（channel: ${opts.channel}）` : ""}`);
    console.log(`  目标: ${opts.shared ? "公共凭据池 (_shared)" : `人格 ${opts.persona}`}`);
    if (opts.domains?.length) {
      console.log(`  域名过滤: ${opts.domains.join(", ")}`);
    }
    console.log(`  同步目标: ${targetLabel}`);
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
    let storageState = validateStorageState(rawState);
    if (opts.domains?.length) {
      storageState = filterStorageStateByDomains(storageState, opts.domains);
    }
    const localSummary = summarizeStorageState(storageState);

    await context.close();
    context = null;

    console.log("[browser:login] 本次采集摘要（不含任何凭据明文）：");
    console.log(
      formatStorageStateSummary({
        ...(opts.shared ? { shared: true } : { persona: opts.persona }),
        ...localSummary,
      }),
    );

    if (localSummary.cookieCount === 0 && localSummary.originCount === 0) {
      console.log(
        opts.domains?.length
          ? `[browser:login] 未采集到命中 --domains (${opts.domains.join(", ")}) 的 Cookie 或 Origin 数据，跳过推送。`
          : "[browser:login] 未采集到 Cookie 或 Origin 数据，跳过推送。",
      );
      return;
    }

    console.log("[browser:login] 正在增量合并并导入到 browser 容器...");
    const imported = await pushStorageStateToContainer({
      ...(opts.shared ? { shared: true } : { persona: opts.persona }),
      storageState,
      viaFish: opts.viaFish,
      sshHost: opts.sshHost,
      composeDir: opts.composeDir,
    });

    console.log("[browser:login] ✓ 登录态已合并持久化到容器 profile：");
    console.log(formatStorageStateSummary(imported));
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
