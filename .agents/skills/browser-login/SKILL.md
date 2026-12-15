---
name: browser-login
description: Use when syncing website login sessions into yugang's isolated agent-browser container, handling Cloudflare or Turnstile login verification loops, checking the single-profile storage-state file, or diagnosing login state not taking effect. 触发词：预登录、浏览器登录、browser 登录态、同步 cookie、导入 cookie、给鱼缸登录网站、人机验证循环、登录态失效、storage-state.json。
---

# 隔离浏览器预登录同步（单 profile）

`yugang-browser` 是容器内无头 Chromium sidecar（agent-browser 控制面，**单 profile `default/`**）。登录态由本机开发机采集后，直接原子写到
`var/browser-profiles/default/storage-state.json`（严格 `0600`，本机直写或 `--ssh <host>` 远端 stdin 落盘），全程不落明文临时文件、不依赖容器内任何 HTTP 端口。
下一轮 `browser` 子代理新 daemon 启动时会自动 `state load` 热生效，**无需重启容器**。

## 快速决策

1. **选登录方式**：
   - **普通站点** → 有头 Playwright 模式（需翻墙站点传 `--proxy http://127.0.0.1:7897`；仓库未装 `playwright` 时设 `PLAYWRIGHT_MODULE_PATH` + `--channel chrome` 复用系统 Chrome，禁止改 `package.json`）：
     ```bash
     npm run browser:login -- --url <起始网址> [--proxy http://127.0.0.1:7897] --ssh macmini
     ```
   - **强反自动化盾站点**（Cloudflare Turnstile 无限循环，如 `e-hentai.org`）→ 让用户在**日常浏览器**登录，用开源版 **Cookie-Editor**（`cgagnier/Moustachauve`）点 **Export as JSON** 后导入（剪贴板模式读完即清空；文件模式仅导入成功后删源文件）：
     ```bash
     # 推荐：剪贴板导入（macOS，自动清空）
     npm run browser:login -- --from-clipboard --ssh macmini

     # 备选：0600 临时文件导入
     npm run browser:login -- --from-file /tmp/yugang-cookies.json --delete-file --ssh macmini
     ```
   - **只改某个站点、保留其它站点登录态** → 默认即合并写（按 `(domain, path, name)` 覆盖 Cookie、按 origin 合并 localStorage），不用额外参数。
   - **整份重置** → 加 `--replace` 覆盖写（跳过合并，远端也不读旧文件）。

2. **选落盘目标**：
   - **线上 macmini（默认）**：`--ssh <host>`（如 `--ssh macmini`，需 `~/.ssh/config` 别名；仓库目录非 `~/yugang` 时加 `--compose-dir`）。
   - **本机联调**：省略 `--ssh`，落本机 `var/browser-profiles/default/storage-state.json`。

## 死路与红线（直接规避）

| 禁止做法 | 原因 | 正确做法 |
| --- | --- | --- |
| 读取 macOS 磁盘 `~/Library/Application Support/Google/Chrome/*/Cookies` | 内核 / TCC 直接 `EPERM` 且无弹窗，且 Keychain 加密跨平台不可解 | 日常浏览器 + Cookie-Editor 导出 JSON，走 `--from-clipboard` / `--from-file` |
| 用 `scp` / `home_copy` 整文件覆盖远端 profile | 会覆盖其它站点登录态且半截写入即损坏 | 一律 `--ssh` 走脚本内置的「先读合并 → stdin → `umask 077` + `tmp` + `mv`」原子落盘 |
| 在 Playwright 窗口硬刷或尝试绕过 Turnstile / 验证码 | 违反安全红线且必然死循环 | 切到日常浏览器登录 + 外部导入 |
| 用 Hotcleaner（闭源）带密码加密导出 `cookies.json` | 私有加密格式无法解析 | 改用开源版 Cookie-Editor（`cgagnier/Moustachauve`）导出标准明文 JSON |
| 导入 Netscape `cookies.txt` 纯文本（Get cookies.txt LOCALLY 等） | 会话 Cookie 与字段无法可靠表达，已拒绝解析 | 改用 Cookie-Editor「Export as JSON」或 Playwright `storageState` |
| 让用户把 Cookie 明文粘贴进聊天记录 | 凭据留痕于对话历史 | 只走 `--from-clipboard` 或 `0600` 临时文件 `--delete-file` |
| 为联调把 `playwright` 写入 `package.json` | 污染仓库并破坏轻量容器镜像 | `PLAYWRIGHT_MODULE_PATH` + `--channel chrome`（或外部导入免装） |
| 手工 `vim` / `cat >` 改远端 `storage-state.json` | 权限与半截写入风险，且不同步合并 | 一律经 `npm run browser:login` |
| 试图用 `--persona` / `--shared` / `--domains` / `--list` / `--revoke` / `--fish` | 多人格 profile 与公共凭据池已随 agent-browser 迁移整体删除 | 见下文参数表；查询现状用 `ssh <host> ls -l` |

## 导入后必做验收

1. 核对落盘权限与域名：脚本结尾会打印 `目标:` 路径、`域名 (N)`、`Cookie 数量`、`Origin 数量`（绝不含任何 cookie 值）；线上再核一眼权限：
   ```bash
   ssh macmini -- ls -l ~/yugang/var/browser-profiles/default/storage-state.json   # 期望 -rw-------（0600）
   ```
2. 让鱼在群里触发一次访问该站点登录专属页的 `browser` 任务（或主人私聊让它打开），然后查审计：
   ```bash
   .agents/skills/ops/scripts/fish.sh browser --days 1 --limit 5
   ```
   核对该次 `navigate` 的 `status` 为 200、`finalUrl` 停在登录后页面、Markdown 正文含已登录文案。
3. `e-hentai.org` / `exhentai.org` 特例：只需导入 `.e-hentai.org` 的 `ipb_member_id` + `ipb_pass_hash`，首次访问 `https://exhentai.org/` 会自动经表站签发 `igneous`，表里双站共用；`eh_browse` 工具同样读这份 `storage-state.json`。
4. **何时生效**：每轮 `browser` 工具结束时 `finally` 必 `close` daemon，下一轮新 daemon 首次启动若文件存在即 `state load`——所以导入后**下一次**浏览任务自动生效，不要为此重启 `yugang-browser` 容器（重启会丢 `tmpfs` 但不影响 profile）。

完整参数表、远端脚本、故障排查见 [references/reference.md](references/reference.md)。
