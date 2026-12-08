/**
 * 微信（官方 iLink）登录 / 状态 / 登出。botToken 只落 config/auth.json 的 wechat 键（0600），
 * 命令行只报「有没有、多长、谁的」，绝不打印明文。
 *
 *   npm run wechat login      # 取二维码 → 终端渲染（装了 qrcode-terminal 时）+ 打印链接 → 长轮询扫码状态 → 落盘
 *   npm run wechat status     # 已登录 / 未登录、ilink 用户、接口地址、token 长度、文件权限
 *   npm run wechat logout     # 删掉 wechat 键（其他 provider 的 key 原样保留）
 *
 * 扫码链接本质是 https://liteapp.weixin.qq.com/q/... 的 URL：终端渲染不出二维码时，在手机微信里打开该链接
 * 同样可以完成登录。改了登录态要重启鱼（客户端在启动时读 token）。
 */
import { AUTH_PATH } from "../src/paths.ts";
import { existsSync, statSync } from "node:fs";
import { IlinkClient, IlinkTimeoutError } from "../src/adapters/wechat/ilink-client.ts";
import { IlinkStateStore, type IlinkAuthRecord } from "../src/adapters/wechat/ilink-state.ts";

const DEFAULT_API_BASE = "https://ilinkai.weixin.qq.com";
/** 二维码过期后的重取次数上限。 */
const MAX_QR_REFRESH = 5;
/** 整个登录流程的上限（扫码慢也不能挂一整天）。 */
const LOGIN_DEADLINE_MS = 10 * 60 * 1000;

const [command = "status", ...rest] = process.argv.slice(2);
const flags = parseFlags(rest);
const apiBase = (flags["base"] ?? process.env.WECHAT_API_BASE ?? DEFAULT_API_BASE).replace(/\/+$/, "");
const store = new IlinkStateStore({ authPath: AUTH_PATH });

if (command === "login") {
  await login();
} else if (command === "status") {
  status();
} else if (command === "logout") {
  logout();
} else {
  console.error(`不认识的命令：${command}（login / status / logout）`);
  process.exit(1);
}

async function login(): Promise<void> {
  const existing = store.loadAuth();
  if (existing && flags["force"] !== "true") {
    console.log(`已经登录（ilink 用户 ${existing.ilinkUserId || "?"}，更新于 ${new Date(existing.updatedAt).toLocaleString("zh-CN")}）；重新登录请加 --force`);
    process.exit(0);
  }
  let client = new IlinkClient({ apiBase });
  const deadline = Date.now() + LOGIN_DEADLINE_MS;
  for (let round = 1; round <= MAX_QR_REFRESH; round++) {
    if (Date.now() > deadline) break;
    const qr = await client.getBotQrcode();
    if (!qr.qrcode || !qr.qrcodeImgContent) {
      console.error("取二维码失败：服务端没返回 qrcode / 链接");
      process.exit(1);
    }
    console.log(`\n[微信] 第 ${round}/${MAX_QR_REFRESH} 张二维码，请用微信扫描（10 分钟内有效）：\n`);
    await displayQrcode(qr.qrcodeImgContent);
    console.log(`\n[微信] 终端没显示二维码时，在手机微信里打开这个链接同样可以登录：\n${qr.qrcodeImgContent}\n`);

    let printedScanned = false;
    while (Date.now() < deadline) {
      let status;
      try {
        status = await client.getQrcodeStatus(qr.qrcode);
      } catch (error) {
        if (error instanceof IlinkTimeoutError) continue; // 长轮询超时 = 还在等
        console.warn(`[微信] 查询扫码状态失败，稍后重试：${error instanceof Error ? error.message : String(error)}`);
        await sleep(2_000);
        continue;
      }
      if (status.status === "scaned" && !printedScanned) {
        printedScanned = true;
        console.log("[微信] 已扫码，请在手机上确认");
      } else if (status.status === "confirmed") {
        if (!status.botToken) {
          console.error("[微信] 服务端确认登录但没给 botToken，请重试");
          process.exit(1);
        }
        const userId = status.ilinkUserId ?? "";
        // 会话键 / 记忆主体按 `wechat:<ilinkUserId>` 派生，含 # 或 : 的 id 会让地址模型拒解
        if (userId.length === 0 || userId.includes("#") || userId.includes(":")) {
          console.error(`[微信] ilink 用户 id 非法（空或含 # / :），拒绝落盘：${JSON.stringify(userId)}`);
          process.exit(1);
        }
        // bot id 是传输层 start 的登录凭证（selfId 为空 = 未登录），服务端确认登录却不给就是异常，不落盘
        const botId = status.ilinkBotId ?? "";
        if (botId.length === 0) {
          console.error("[微信] 服务端确认登录但没给 ilink_bot_id，拒绝落盘（auth.json 只收完整凭据），请重试");
          process.exit(1);
        }
        const record: IlinkAuthRecord = {
          botToken: status.botToken,
          ilinkBotId: botId,
          ilinkUserId: userId,
          apiBase: status.baseUrl ? status.baseUrl.replace(/\/+$/, "") : apiBase,
          updatedAt: Date.now(),
        };
        store.saveAuth(record);
        console.log(`\n[微信] ✓ 已登录：ilink 用户 ${record.ilinkUserId}，bot ${record.ilinkBotId}，接口 ${record.apiBase}，botToken ${record.botToken.length} 字符（已写入 ${AUTH_PATH}，权限 0600）`);
        console.log(`[微信] 把这个用户填进 .env 的 MASTER_WECHAT=${record.ilinkUserId} 才算主人；改完重启鱼`);
        process.exit(0);
      } else if (status.status === "expired") {
        console.log("[微信] 二维码已过期，重新获取…");
        break;
      } else if (status.status === "scaned_but_redirect" && status.redirectHost) {
        // IDC 重定向：换到服务端指定的主机继续轮询
        client = new IlinkClient({ apiBase: `https://${status.redirectHost}` });
      }
    }
  }
  console.error("[微信] 登录超时或二维码多次过期，请重跑 npm run wechat login");
  process.exit(1);
}

function status(): void {
  if (!existsSync(AUTH_PATH)) {
    console.log(`未登录：没有凭据文件 ${AUTH_PATH}`);
    process.exit(1);
  }
  const mode = (statSync(AUTH_PATH).mode & 0o777).toString(8);
  const record = store.loadAuth();
  if (!record) {
    console.log(`未登录：${AUTH_PATH} 里没有 wechat 条目`);
    console.log(`  跑 npm run wechat login 扫码`);
    if (mode !== "600") console.log(`  ⚠ 凭据文件权限 ${mode}，应为 600`);
    process.exit(1);
  }
  console.log(`已登录：${AUTH_PATH}（权限 ${mode}）`);
  console.log(`  ilink 用户 ${record.ilinkUserId}`);
  console.log(`  bot ${record.ilinkBotId || "?"}`);
  console.log(`  接口 ${record.apiBase}`);
  console.log(`  更新于 ${new Date(record.updatedAt).toLocaleString("zh-CN")}，botToken ${record.botToken.length} 字符`);
  if (mode !== "600") console.log("  ⚠ 凭据文件权限应为 600：chmod 600 config/auth.json");
  if (process.env.MASTER_WECHAT !== record.ilinkUserId) {
    console.log(`  ⚠ .env 的 MASTER_WECHAT（${process.env.MASTER_WECHAT || "未设"}）与登录用户不一致，私聊不会认主人`);
  }
}

function logout(): void {
  if (!store.loadAuth()) {
    console.log("本来就没登录");
    process.exit(0);
  }
  store.clearAuth();
  console.log(`✓ 已登出微信（只删 wechat 条目，其他 provider 的 key 原样保留）：${AUTH_PATH}`);
  console.log("  容器 / 宿主鱼在跑的话请重启，登录态在启动时读取");
}

/** 终端渲染二维码：有 qrcode-terminal 就画，没有就只靠链接（不为此新增依赖）。 */
async function displayQrcode(content: string): Promise<void> {
  try {
    const module = (await import("qrcode-terminal" as string)) as { default?: { generate: (text: string, options?: unknown) => void }; generate?: (text: string, options?: unknown) => void };
    const generate = module.generate ?? module.default?.generate;
    if (typeof generate !== "function") throw new Error("qrcode-terminal 形态不符");
    generate(content, { small: true });
  } catch {
    console.log("（未安装 qrcode-terminal，终端不渲染二维码；用下面的链接登录，或 npm i qrcode-terminal 后重跑）");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg?.startsWith("--")) continue;
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[name] = next;
      i++;
    } else {
      out[name] = "true";
    }
  }
  return out;
}
