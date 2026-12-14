---
name: browser-login
description: Use when syncing website login sessions into yugang's isolated browser container, handling Cloudflare or Turnstile login verification loops, checking or revoking shared browser credentials, or diagnosing 409 busy or 401 auth errors. 触发词：预登录、浏览器登录、browser 登录态、同步 cookie、导入 cookie、给鱼缸登录网站、人机验证循环、409 busy、登录态失效。
---

# 隔离浏览器预登录同步

`yugang-browser` 是容器内无头 Chromium sidecar（按 `/profiles/<persona>` 持久化，公共池在 `/profiles/_shared/`）。登录态由本机开发机采集后，经 `stdin` 管道送入容器离线水合，全程不落明文文件。

## 快速决策

1. **选通道（先查现状）**：
   - **线上 macmini（默认）**：`--fish`（走 `.agents/skills/ops/scripts/fish.sh` → `home-connect`，LAN 与中继均可用，不依赖 `~/.ssh/config`）。
   - **本机联调**：省略通道参数。
   - **已配直连 SSH 别名**：`--ssh <host>`（与 `--fish` 互斥）。
   - 先查现状：
     ```bash
     npm run browser:login -- --list --fish
     ```

2. **选登录方式**：
   - **普通站点** → 有头 Playwright 模式（需翻墙站点传 `--proxy http://127.0.0.1:7897`；仓库未装 `playwright` 时设 `PLAYWRIGHT_MODULE_PATH` + `--channel chrome` 复用系统 Chrome，禁止改 `package.json`）：
     ```bash
     npm run browser:login -- --shared --url <起始网址> --domains <d1,d2> [--proxy http://127.0.0.1:7897] --fish
     ```
   - **强反自动化盾站点**（Cloudflare Turnstile 无限循环，如 `e-hentai.org`）→ 让用户在**日常浏览器**登录，用开源版 **Cookie-Editor**（`cgagnier/Moustachauve`）点 **Export as JSON** 后导入（剪贴板模式读完即清空，遇 `409 busy` 失败需重新导出；文件模式仅导入成功后删源文件）：
     ```bash
     # 推荐：剪贴板导入（macOS，自动清空）
     npm run browser:login -- --shared --from-clipboard --domains <d1,d2> --fish

     # 备选：0600 临时文件导入
     npm run browser:login -- --shared --from-file /tmp/yugang-cookies.json --delete-file --domains <d1,d2> --fish
     ```
   - 单端登录 / 一次性轮换 Refresh Token 站点改用 `--persona <人格名>` 替代 `--shared`。

## 死路与红线（直接规避）

| 禁止做法 | 原因 | 正确做法 |
| --- | --- | --- |
| 读取 macOS 磁盘 `~/Library/Application Support/Google/Chrome/*/Cookies` | 内核 / TCC 直接 `EPERM` 且无弹窗，且 Keychain 加密跨平台不可解 | 日常浏览器 + Cookie-Editor 导出，走 `--from-clipboard` / `--from-file` |
| 用 `home_copy(target="mac", direction="put")` 传 Cookie 文件 | 外出中继不可用且违背凭据不落盘红线 | 一律走 `--fish` 经 `stdin` 管道推送 |
| 在 Playwright 窗口硬刷或尝试绕过 Turnstile / 验证码 | 违反安全红线且必然死循环 | 切到日常浏览器登录 + 外部导入 |
| 用 Hotcleaner（闭源）带密码加密导出 `cookies.json` | 私有加密格式无法解析 | 改用开源版 Cookie-Editor（`cgagnier/Moustachauve`）导出标准明文 JSON |
| 让用户把 Cookie 明文粘贴进聊天记录 | 凭据留痕于对话历史 | 只走 `--from-clipboard` 或 `0600` 临时文件 `--delete-file` |
| 为联调把 `playwright` 写入 `package.json` | 污染仓库并破坏轻量容器镜像 | `PLAYWRIGHT_MODULE_PATH` + `--channel chrome`（或外部导入免装） |

## 导入后必做验收

1. 运行 `npm run browser:login -- --list --fish`，对比导入前基线确认 `_shared` 的 `revision` 递增且目标域名在 `生效域名` 中。
2. 在鱼空闲时，于 macmini `yugang-browser` 容器内发一次只读 `/session/action`（每次使用新的 `runId`，匹配 `^[a-z0-9-]{8,64}$`，如 `verify-login-<时间戳>`）访问站点登录专属页，核对 `HTTP 200` 与已登录页面文案；在 `finally` 中**必定调 `/session/close` 释放会话**；再查 `/profile/list` 确认**本次验收的人格** `syncedSharedRevision` 已追平（其他未冷启的人格保持旧版本号属正常惰性同步）。
3. `e-hentai.org` / `exhentai.org` 特例：只需导入 `.e-hentai.org` 的 `ipb_member_id` + `ipb_pass_hash`（`--domains` 按并集过滤，只要命中任一域名即推送），首次访问 `https://exhentai.org/` 会自动经表站签发 `igneous`，表里双站共用。

完整参数表、验收脚本模板、设计原理与 `409 busy` / `401` 排障见 [references/reference.md](references/reference.md)。
