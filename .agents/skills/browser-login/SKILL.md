---
name: browser-login
description: Use when pre-logging into websites on a local workstation and syncing persistent login sessions (`storageState` with `indexedDB`) into the isolated `browser` sidecar container (local or via `--ssh macmini`), handling `409 busy` retries, or troubleshooting browser profile logins. 触发词：预登录、浏览器登录、browser 登录态、同步 cookie、给鱼缸登录网站、browser-login、409 busy、登录态失效。
---

# 隔离浏览器预登录同步

## Overview

`yugang-browser` 是运行在容器内的无头隔离浏览器 sidecar（按人格目录 `/profiles/<persona>` 持久化）。当站点需要人类扫码、滑块验证或两步认证时，在**本机开发机**拉起临时有头 Chromium 完成登录，再将跨平台登录态同步进容器，由侧车离线写入容器 Chromium profile。

## 前置依赖（仅本机开发机按需安装）

`playwright` **绝不写入 `package.json` 的 `dependencies`**（保证容器 `fish` 镜像保持轻量、无浏览器依赖）。在本机首次执行前安装与 `docker/Dockerfile.browser` 严格一致的版本：

```bash
npm i -D playwright@1.52.0 && npx playwright install chromium
```

## 标准命令

### 1. 同步到本机容器（本地联调）

```bash
npm run browser:login -- --persona <人格名> [--url <起始网址>] [--proxy http://127.0.0.1:7897]
```

### 2. 同步到线上生产容器（macmini `~/yugang`）

```bash
npm run browser:login -- --persona <人格名> [--url <起始网址>] [--proxy http://127.0.0.1:7897] --ssh macmini
```

- `--persona <name>`：必填，对应 `var/browser-profiles/<name>`（如 `qwen`、`claude`、`爱莉希雅`）。
- `--url <startUrl>`：可选，启动 Chromium 后自动打开的初始 `http(s)` 地址。
- `--proxy <url>`：可选，本机临时有头浏览器的代理（如需要翻墙登录站点时传 `http://127.0.0.1:7897`）。
- `--ssh <host>`：可选，通过 SSH 将载荷投递到远端主机（例如 `--ssh macmini`）。
- `--compose-dir <dir>`：可选，指定 `compose.yaml` 所在目录（`--ssh` 模式默认 `~/yugang`）。

操作步骤：命令启动临时有头 Chromium 后，在窗口内完成登录 → 回到终端按 `Enter` → 自动导出并同步（输入 `q` 回车取消，临时 `userDataDir` 在 `finally` 中自动清理）。

## 设计原理与关键行为

- **为什么用 `storageState({ indexedDB: true })` 而不是直接复制 macOS Chromium profile 目录**：
  - macOS 版 Chromium 使用系统 Keychain（`Safe Storage`）加密 Cookie，Linux 容器无法解密，跨平台直接拷贝 LevelDB/SQLite 二进制文件也会损坏或失效。
  - 内存导出 `context.storageState({ indexedDB: true })` 会把 Cookie、`localStorage` 与 `indexedDB` 序列化为跨平台 JSON，再由容器内 `POST /profile/import-storage-state` 通过离线拦截桩页面水合进 Linux profile（零真实外网请求，不留明文状态文件在磁盘）。
- **增量合并与会话 Cookie 持久化**：
  - 多次为同一人格登录不同网站时，会保留已导入站点的 Cookie 与 Origin，仅按 `(domain, path, name)` 覆盖同键 Cookie，并按 `name` 增量合并 `localStorage` 与 `indexedDB`。
  - 来自新登录的会话 Cookie（`expires <= 0`）会自动提升为 +90 天持久化过期时间，避免容器重启后登录态丢失。
- **鉴权与零明文泄露**：
  - `storageState` 仅通过 `stdin` 管道进入 `docker compose exec -T browser node -e ...`；容器内直接读取 `process.env.BROWSER_SERVER_TOKEN` 鉴权，**绝不将 token、Cookie 或 localStorage 放进命令行参数**。
  - 终端只打印人格名、去重域名列表与 Cookie/Origin 计数摘要，严禁打印任何凭据明文。

## 常见问题与验证

- **遇到 `HTTP 409 busy`**：说明当前 `browser` 侧车正在执行鱼发起的浏览任务（独占锁激活中）。等待数十秒待当前浏览任务结束后，直接重新执行同一条 `npm run browser:login` 命令即可。
- **遇到 `HTTP 401` 鉴权失败**：确认宿主机 `.env` 与 `yugang-browser` 容器环境变量中的 `BROWSER_SERVER_TOKEN` 一致，必要时 `docker compose up -d --force-recreate browser`。
- **远端 `ssh macmini` 报 `docker: command not found`**：确认 `macmini` 非交互 shell PATH（如 `~/.zshenv`）包含 `/usr/local/bin` 或 OrbStack CLI 路径。
- **审计核验**：导入完成并让鱼使用 `browser` 工具后，可用只读审计命令查看运行记录与状态：

```bash
npm run ops -- browser --persona <人格名> --days 7
```
