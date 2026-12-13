/**
 * 本机预登录同步脚本：在本机拉起有头 Chromium 供主人手工完成站点登录，
 * 按回车后内存导出 `storageState({ indexedDB: true })` 并推送到运行中的 `browser` 容器。
 *
 *   npm run browser:login -- --persona <name> [--url <startUrl>] [--proxy <url>] [--ssh macmini]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  filterStorageStateByDomains,
  formatProfileListSummary,
  formatStorageStateSummary,
  listProfilesInContainer,
  pushStorageStateToContainer,
  revokeSharedDomainInContainer,
  summarizeStorageState,
  validateStorageState,
} from "../src/browser/login-sync.ts";
import { normalizeDomainRule, sanitizePersonaDirName } from "../src/browser/ssrf.ts";

export interface BrowserLoginCliOptions {
  readonly help: boolean;
  readonly shared: boolean;
  readonly list: boolean;
  readonly persona?: string;
  readonly revoke?: string;
  readonly domains?: string[];
  readonly url?: string;
  readonly proxy?: string;
  readonly sshHost?: string;
  readonly composeDir?: string;
}

const USAGE_TEXT = [
  "用法:",
  "  npm run browser:login -- --persona <人格名> [--domains d1,d2] [--url <startUrl>] [--proxy <url>] [--ssh macmini]",
  "  npm run browser:login -- --shared [--domains d1,d2] [--url <startUrl>] [--proxy <url>] [--ssh macmini]",
  "  npm run browser:login -- --list [--ssh macmini]",
  "  npm run browser:login -- --shared --revoke <domain> [--ssh macmini]",
  "",
  "选项:",
  "  --persona <name>        目标人格名（对应 var/browser-profiles/<name>，与 --shared 互斥）",
  "  --shared                操作所有人格共享的公共凭据池 (_shared)",
  "  --domains <d1,d2>       仅导出并导入指定域名及其子域（可多次指定或逗号分隔）",
  "  --list                  查看容器内公共凭据池与各人格元数据摘要（不启动浏览器）",
  "  --revoke <domain>       与 --shared 搭配，从公共池撤销指定域名及其子域（不启动浏览器）",
  "  --url <startUrl>        启动后自动打开的初始 http(s) 网址",
  "  --proxy <url>           本机 Chromium 使用的代理（如 http://127.0.0.1:7897）",
  "  --ssh <host>            通过 SSH 同步到远端主机容器（如 --ssh macmini）",
  "  --compose-dir <dir>     远端或本机 compose.yaml 所在目录（--ssh 默认 ~/yugang）",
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
  let persona: string | undefined;
  let revoke: string | undefined;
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

  if (!help) {
    if (list && (shared || persona || revoke || domains || url || proxy)) {
      throw new Error("--list 不能与 --shared / --persona / --revoke / --domains / --url / --proxy 同时使用");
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
    if (!list && !shared && !persona) {
      throw new Error("必须指定 --persona <人格名>、--shared 或 --list");
    }
  }

  return { help, shared, list, persona, revoke, domains, url, proxy, sshHost, composeDir };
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
  try {
    return (await import("playwright")) as unknown as PlaywrightModuleLike;
  } catch {
    console.error("[browser:login] 未检测到 playwright 依赖（本机按需安装，不写入 dependencies）。");
    console.error("请先执行：");
    console.error("  npm i -D playwright@1.52.0 && npx playwright install chromium");
    process.exit(1);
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
      sshHost: opts.sshHost,
      composeDir: opts.composeDir,
    });
    console.log(formatProfileListSummary(listed));
    return;
  }

  if (opts.shared && opts.revoke) {
    const revoked = await revokeSharedDomainInContainer({
      domain: opts.revoke,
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

  const playwright = await loadPlaywright();
  const userDataDir = mkdtempSync(join(tmpdir(), "yugang-browser-login-"));
  let context: Awaited<ReturnType<PlaywrightModuleLike["chromium"]["launchPersistentContext"]>> | null = null;
  let rl: ReturnType<typeof createInterface> | null = null;

  try {
    context = await playwright.chromium.launchPersistentContext(userDataDir, {
      headless: false,
      viewport: { width: 1280, height: 800 },
      ...(opts.proxy ? { proxy: { server: opts.proxy } } : {}),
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

    const targetLabel = opts.sshHost
      ? `SSH ${opts.sshHost} (${opts.composeDir ?? "~/yugang"})`
      : `本机 docker compose${opts.composeDir ? ` (${opts.composeDir})` : ""}`;
    console.log(`[browser:login] 已打开临时有头 Chromium`);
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
