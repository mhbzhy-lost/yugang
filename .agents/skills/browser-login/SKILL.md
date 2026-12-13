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
npm run browser:login -- --persona <人格名> [--domains d1,d2] [--url <起始网址>] [--proxy http://127.0.0.1:7897]
```

### 2. 同步到线上生产容器（macmini `~/yugang`）

```bash
npm run browser:login -- --persona <人格名> [--domains d1,d2] [--url <起始网址>] [--proxy http://127.0.0.1:7897] --ssh macmini
```

### 3. 导入多人格共享的公共凭据池（`_shared`）

```bash
npm run browser:login -- --shared --url <起始网址> [--domains d1,d2] [--proxy http://127.0.0.1:7897] [--ssh macmini]
```

### 4. 查看容器内公共池与各人格凭据状态（不启动浏览器）

```bash
npm run browser:login -- --list [--ssh macmini]
```

### 5. 从公共凭据池撤销指定域名及其子域（不启动浏览器）

```bash
npm run browser:login -- --shared --revoke <domain> [--ssh macmini]
```

- `--persona <name>`：对应 `var/browser-profiles/<name>`（如 `qwen`、`claude`、`爱莉希雅`），与 `--shared` 互斥（保留名 `_shared` 不可作为人格名）。
- `--shared`：操作所有人格共享的公共凭据池（`/profiles/_shared/`）。
- `--domains <d1,d2>`：可选，仅导出并导入指定域名及其子域（可逗号分隔或多次传入，如 `--domains github.com,bilibili.com`）；过滤后若无命中数据则自动跳过推送。
- `--list`：可选，只读查询容器内公共凭据池与各人格的非敏感元数据摘要（域名、revision、同步版本、更新时间）。
- `--revoke <domain>`：必须与 `--shared` 搭配，从公共池清理指定域名及其子域并递增 revision，各人格下次冷启动时自动清理（不影响该人格的私有域名）。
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
- **公共凭据池（`/profiles/_shared/`）与惰性水合机制**：
  - 使用 `--shared` 导入的登录态存储在容器内公共 profile 目录 `/profiles/_shared/`，并在非敏感元数据 `.yugang-shared-meta.json` / `.yugang-profile-meta.json`（权限 `0600`，仅记录版本号、域名与合法 origin 列表，绝不落盘任何凭据值）中递增 `revision`。
  - 各人格在首次打开浏览会话且 `syncedSharedRevision < shared.revision` 时，侧车在安装 SSRF 路由守卫前离线惰性同步：先清理新近被 `--shared --revoke` 撤销的域名，再增量水合公共凭据池中未被人格覆盖的域名。
  - **`privateDomains` 私有优先规则与老旧人格兼容**：通过 `--persona <名>` 导入的域名会登记到该人格的 `privateDomains`，后续公共池更新或撤销均不会覆盖或清除这些私有域名；当人格目录下已存在旧版 `.yugang-profile-meta.json` 且缺少 `privateDomains` 字段时，侧车读取时会自动继承其中既有的 `domains` 作为 `privateDomains`；若目录无元数据文件，则视作新人格（`privateDomains` 为空）。
  - **单端登录 / 一次性轮换 Refresh Token 站点注意事项**：多人格共享公共凭据本质上是复制同一份会话状态，对于强单端登录（互踢下线）或使用一次性轮换 Refresh Token 的站点，仍建议通过 `--persona <人格名>` 为各人格分别导入独立账号。
- **鉴权与零明文泄露**：
  - `storageState` 仅通过 `stdin` 管道进入 `docker compose exec -T browser node -e ...`；容器内直接读取 `process.env.BROWSER_SERVER_TOKEN` 鉴权，**绝不将 token、Cookie 或 localStorage 放进命令行参数**。
  - 终端只打印人格名、去重域名列表与 Cookie/Origin 计数摘要，严禁打印任何凭据明文。
- **侧车镜像部署提示**：
  - `browser-server/` 由 `docker/Dockerfile.browser`（`COPY browser-server/ /srv/`）打包进镜像而非 bind mount，升级侧车代码后须执行 `docker compose build browser && docker compose up -d` 生效。

## 常见问题与验证

- **遇到 `HTTP 409 busy`**：说明当前 `browser` 侧车正在执行鱼发起的浏览任务（独占锁激活中）。等待数十秒待当前浏览任务结束后，直接重新执行同一条 `npm run browser:login` 命令即可。
- **遇到 `HTTP 401` 鉴权失败**：确认宿主机 `.env` 与 `yugang-browser` 容器环境变量中的 `BROWSER_SERVER_TOKEN` 一致，必要时 `docker compose up -d --force-recreate browser`。
- **远端 `ssh macmini` 报 `docker: command not found`**：确认 `macmini` 非交互 shell PATH（如 `~/.zshenv`）包含 `/usr/local/bin` 或 OrbStack CLI 路径。
- **审计核验**：导入完成并让鱼使用 `browser` 工具后，可用只读审计命令查看运行记录与状态：

```bash
npm run ops -- browser --persona <人格名> --days 7
```
