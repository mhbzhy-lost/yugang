# 隔离浏览器预登录参考手册

## 命令与参数参考

```bash
# 有头 Playwright 模式
npm run browser:login -- --persona <人格名> [--domains d1,d2] [--url <起始网址>] [--proxy http://127.0.0.1:7897] [--channel chrome] [--fish | --ssh <host>]
npm run browser:login -- --shared [--domains d1,d2] [--url <起始网址>] [--proxy http://127.0.0.1:7897] [--channel chrome] [--fish | --ssh <host>]

# 外部 Cookie 导入模式（不启动浏览器）
npm run browser:login -- --shared --from-clipboard [--domains d1,d2] [--fish | --ssh <host>]
npm run browser:login -- --persona <人格名> --from-file <path> [--delete-file] [--domains d1,d2] [--fish | --ssh <host>]

# 只读查询与公共池撤销
npm run browser:login -- --list [--fish | --ssh <host>]
npm run browser:login -- --shared --revoke <domain> [--fish | --ssh <host>]
```

- `--persona <name>`：对应 `var/browser-profiles/<name>`（如 `qwen`、`默认`），与 `--shared` 互斥（保留名 `_shared` 不可作为人格名）。
- `--shared`：操作公共凭据池（`/profiles/_shared/`）。
- `--domains <d1,d2>`：仅导出并导入命中任一指定域名及其子域的条目（逗号分隔或多次传入，多域名取并集）；仅当过滤后整份总命中数为 0 时跳过推送。
- `--list`：只读查询公共池与各人格元数据摘要（域名、revision、同步版本、更新时间）。
- `--revoke <domain>`：搭配 `--shared`，从公共池清理该域名及其子域并递增 revision，各人格下次冷启自动清理（不动私有域名）。
- `--url <startUrl>` / `--proxy <url>` / `--channel <name>`：仅 Playwright 模式；`--channel` 限 1..32 位 `[a-zA-Z0-9_-]`；无本地仓库 `playwright` 时可用 `PLAYWRIGHT_MODULE_PATH=<包路径>` 加载外部包。
- `--from-file <path>` / `--from-clipboard`：外部 Cookie 导入，互斥，须配 `--shared` 或 `--persona`，不可与 `--url`/`--proxy`/`--channel`/`--list`/`--revoke` 混用。
- `--delete-file`：仅配 `--from-file`，导入**成功**后删除源文件；失败（含 `409 busy`）保留以便重试。`--from-clipboard` 仅支持 macOS（`pbpaste`/`pbcopy`），在读取后、推送前立即清空剪贴板（清空失败则中止导入；若后续遇 `409 busy` 失败需重新复制导出）。
- `--fish` / `--ssh <host>`：远端投递通道，互斥（`--compose-dir` 默认 `~/yugang`）。

### 外部导入支持的三种格式

| 格式 | 来源 | 说明 |
| --- | --- | --- |
| Playwright `storageState` JSON | `context.storageState()` | `{ cookies: [...], origins?: [...] }`，保留 `localStorage`/`indexedDB` |
| Cookie-Editor JSON 数组 | 开源版 `cgagnier/Moustachauve`「Export as JSON」 | 顶层数组；`sameSite: no_restriction` 在 `secure` 时归一为 `None`，否则降为 `Lax` |
| Netscape `cookies.txt` | Get cookies.txt LOCALLY 等扩展 | 支持 `#HttpOnly_` 前缀，按 Tab 切 7 列 |

`expirationDate` 向下取整，缺失或 `<= 0` 记 `-1`，容器侧自动将新登录会话 Cookie 提升为 +90 天持久化。

## 线上实测验收脚本（macmini `home_exec(target="mac")`）

每次验收使用新的 `runId`（匹配 `^[a-z0-9-]{8,64}$`，避免复用到已退役 `stale_run`），并在 `finally` 中确保调用 `/session/close` 释放独占会话：

```bash
cd ~/yugang && /usr/local/bin/docker compose exec -T browser node -e '
(async () => {
  const base = "http://127.0.0.1:" + (process.env.BROWSER_PORT || "9333");
  const headers = { "content-type": "application/json", authorization: "Bearer " + (process.env.BROWSER_SERVER_TOKEN || "") };
  const persona = "默认";
  const url = "https://e-hentai.org/home.php";
  const runId = "verify-login-" + Date.now();
  const post = (path, body) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const res = await post("/session/action", { persona, runId, step: 0, action: "navigate", params: { url } });
    const data = await res.json();
    console.log(JSON.stringify({ httpStatus: res.status, ok: data.ok, navStatus: data.status, finalUrl: data.finalUrl, title: data.title, error: data.error, textHead: String(data.text || "").slice(0, 200) }));
  } finally {
    const closed = await post("/session/close", { persona }).catch(() => null);
    if (closed) console.log(JSON.stringify({ closeStatus: closed.status, close: await closed.json() }));
  }
  const list = await (await fetch(base + "/profile/list", { headers })).json();
  console.log(JSON.stringify({ sharedRevision: list.shared.revision, personas: list.personas.map((p) => ({ name: p.name, syncedSharedRevision: p.syncedSharedRevision })) }));
})().catch((err) => { console.error(err.message); process.exit(1); });
' </dev/null
```

## 设计原理与安全契约

- **离线水合与增量合并**：`POST /profile/import-storage-state` 通过离线拦截桩页面将 `storageState` 写入 Linux profile（零外网请求、不留明文状态文件）；Cookie 按 `(domain, path, name)` 覆盖，`localStorage`/`indexedDB` 按 `name` 增量合并，保留既有站点登录态。
- **公共凭据池与私有优先**：`--shared` 写入 `/profiles/_shared/` 并递增 `.yugang-shared-meta.json`（`0600`，零凭据值）中的 `revision`。各人格首次打开会话且 `syncedSharedRevision < shared.revision` 时，在安装 SSRF 守卫前先清理被撤销域名再增量水合；`--persona` 导入的域名记入 `privateDomains`，不会被公共池更新或撤销覆盖。
- **零明文泄露**：载荷仅经 `stdin` 进入容器，容器内读 `process.env.BROWSER_SERVER_TOKEN` 鉴权，命令行参数、日志与错误提示均零明文。
- **镜像部署提示**：`browser-server/` 由 `docker/Dockerfile.browser` 打包进镜像而非 bind mount，升级侧车代码后须 `docker compose build browser && docker compose up -d`。

## 常见故障

- **`HTTP 409 busy`**：鱼正在执行浏览任务，等数十秒后直接重试（`--from-file --delete-file` 失败时不删源文件）。
- **`HTTP 401`**：核对宿主机 `.env` 与容器 `BROWSER_SERVER_TOKEN` 一致，必要时 `docker compose up -d --force-recreate browser`。
- **`--fish` 找不到 `connect.sh`**：通过 `HOME_CONNECT=<路径>` 显式指定 home-connect 的 `connect.sh`。
- **`--ssh macmini` 报 `docker: command not found`**：确认远端 `~/.zshenv` 的 `PATH` 含 `/usr/local/bin`。
- **审计核验**：`npm run ops -- browser --persona <人格名> --days 7`。
