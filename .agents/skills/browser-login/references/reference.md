# 隔离浏览器预登录参考手册（单 profile）

## 命令与参数参考

```bash
# 有头 Playwright 模式（普通站点）
npm run browser:login -- [--url <起始网址>] [--proxy http://127.0.0.1:7897] [--channel chrome] [--replace] [--ssh <host> [--compose-dir <dir>]]

# 外部 Cookie 导入模式（不启动浏览器；只接受 JSON）
npm run browser:login -- --from-clipboard [--replace] [--ssh <host>]
npm run browser:login -- --from-file <path> [--delete-file] [--replace] [--ssh <host>]
```

| 参数 | 作用 | 约束 |
| --- | --- | --- |
| `--url <startUrl>` | 有头登录起始页 | 仅 `http:` / `https:`；与 `--from-*` 互斥 |
| `--proxy <url>` | 有头登录代理 | 仅 `http:` / `https:` / `socks5:`；与 `--from-*` 互斥 |
| `--channel <name>` | 有头登录浏览器 channel（如 `chrome`、`msedge`） | 1..32 位 `[a-zA-Z0-9_-]`；与 `--from-*` 互斥；无本地 `playwright` 时配 `PLAYWRIGHT_MODULE_PATH=<包路径>` |
| `--from-file <path>` / `--from-clipboard` | 外部 Cookie JSON 导入，二者互斥 | `--from-file` 仅绝对路径；`--from-clipboard` 仅 macOS（`pbpaste`/`pbcopy`），读取后、写入前立即清空剪贴板（清空失败则中止） |
| `--delete-file` | 导入**成功**后删除 `--from-file` 源文件 | 必须搭配 `--from-file`；失败时保留以便重试 |
| `--replace` | 覆盖写：跳过与既有登录态合并（远端也跳过读取） | 缺省合并写 |
| `--ssh <host>` | 远端落盘目标（主机别名 / `user@host`） | 字母数字 `. _ @ -`，≤128 字符；缺省落本机 |
| `--compose-dir <dir>` | 远端仓库目录 | 必须搭配 `--ssh`；缺省 `~/yugang`；profile 根目录 = `<compose-dir>/var/browser-profiles` |

**已删除、传入即报「未知参数」**：`--persona` / `--shared` / `--domains` / `--list` / `--revoke` / `--fish`（多人格 profile、公共凭据池与 `fish.sh` 透传通道随 agent-browser 迁移整体下线）。

### 外部导入支持的格式

| 格式 | 来源 | 说明 |
| --- | --- | --- |
| Playwright `storageState` JSON | `context.storageState()` | `{ cookies: [...], origins?: [...] }`，保留 `localStorage` / `indexedDB`；Cookie 项可含 `expirationDate` 与任意大小写 `sameSite` |
| Cookie-Editor JSON 数组 | 开源版 `cgagnier/Moustachauve`「Export as JSON」 | 顶层数组；`sameSite: no_restriction` 在 `secure` 时归一为 `None`，否则降为 `Lax`；`hostOnly` / `session` / `storeId` 不透传 |

- Netscape `cookies.txt` 纯文本**不再支持**（解析直接报错并提示改用 JSON）。
- `expirationDate` / `expires` 向下取整，缺失或 `<= 0` 记 `-1`（会话 Cookie 原样保留，由 agent-browser `state load` 按 Playwright 语义回放，不再做 +90 天提升）。

## 落盘契约

- **路径**：`var/browser-profiles/default/storage-state.json`（本机 `BROWSER_PROFILES_ROOT` 缺省 `<DATA_HOME>/browser-profiles`；容器内挂载为 `/profiles`）。
- **本机直写**：`writeJsonAtomic`（`wx` 独占 `.tmp` → `rename`，`fileMode 0600` / `dirMode 0700`），不留 `.tmp`；既有文件被放宽权限时写后钉回 `0600`。
- **远端 `--ssh`**（两步）：
  1. 非 `--replace`：`ssh <host> -- cat <root>/default/storage-state.json` 读取既有登录态到内存合并（stderr 含 `No such file` 视为空；其它失败直接抛错不写入；内容损坏 fail closed 提示 `--replace`）。
  2. 写入：`ssh <host> -- sh -c '<固定脚本>' sh <root>/default`，载荷只经 `stdin`：
     ```sh
     umask 077 && mkdir -p "$1" && f="$1/storage-state.json" && t="$f.tmp.$$" && cat > "$t" && mv -f "$t" "$f" && chmod 600 "$f"
     ```
     `umask 077` 保证目录 `0700` / 文件 `0600`，同目录 `.tmp.$$` 写完 `mv -f` 原子替换，半截写入不会污染正式文件。
- **合并语义**：Cookie 按 `(domain, path, name)` 新值覆盖、其它站点保留；`origins` 按 `origin` 合并，`localStorage` / `indexedDB` 按 `name` 覆盖。摘要只含去重域名与计数，绝不含任何 cookie / localStorage 值。
- **生效时机**：`browser-server` 每轮任务结束 `close` daemon；下一轮新 daemon 首次启动若文件存在，带完整代理与安全参数执行 `state load`。无需重启容器。

## 线上验收脚本

```bash
# 1) 权限与存在性（期望 -rw------- 且属主为运行 compose 的用户）
ssh macmini -- ls -l ~/yugang/var/browser-profiles/default/storage-state.json

# 2) 让鱼跑一次 browser 任务后查审计（navigate 的 status / finalUrl / Markdown 正文）
.agents/skills/ops/scripts/fish.sh browser --days 1 --limit 5
```

## 设计原理与安全契约

- **单 profile**：多个人格 profile 与 `_shared` 公共凭据池已删除；`default/` 是唯一 profile，`eh_browse` 工具与 `browser` 子代理共用同一份登录态。
- **零明文泄露**：载荷只经内存、原子写或 `stdin` 进入远端；命令行参数、日志、错误提示与摘要均零明文（校验错误按下标定位字段，不回显值）。
- **不依赖容器端口**：落盘走宿主文件系统而非 `docker compose exec` / `:9333`，鱼正在浏览时也能安全写入（下一次新 daemon 才会读取）。
- **镜像部署提示**：`browser-server/` 由 `docker/Dockerfile.browser` 打包进镜像而非 bind mount，升级侧车代码后须 `docker compose build browser && docker compose up -d`；`var/browser-profiles` 为 bind mount，登录态随宿主 Time Machine 备份。

## 常见故障

- **`未知参数: --shared`（或 `--persona` / `--list` …）**：旧语法已删除，按上表改用单 profile 参数。
- **`现有登录态文件无法解析 … 请确认后用 --replace 覆盖`**：目标文件损坏（常见于手工编辑或半截写入），确认无需保留后加 `--replace`。
- **`读取远端登录态失败` / `写入远端登录态失败`**：按尾部 stderr 排查；`ssh: connect to host … timed out` 多为不在家中网络，确认 home-connect / Tailscale 连通后重试。
- **`--ssh macmini` 报 `sh: No such file or directory`**：远端仓库目录不在 `~/yugang`，加 `--compose-dir <dir>`。
- **导入后页面仍是未登录**：等下一轮浏览任务（新 daemon 才 `state load`）；仍不行则核对摘要里的域名是否包含站点主域（如 `.e-hentai.org`），Cookie-Editor 导出时需在站点页面内操作。
- **审计核验**：`npm run ops -- browser --days 7`。
