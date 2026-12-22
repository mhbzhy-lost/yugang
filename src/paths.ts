/**
 * 仓库根与各目录的**唯一解析点**（2026-11-05）。
 *
 * 背景：代码按文件位置推路径，文件一搬家就会静默漂（runtime 从 src/ 挪进 src/app/ 后，
 * 数据目录从 `仓库/var` 漂成 `src/var`，线上跑了两小时空库，而 scripts/ 自算路径还在读旧库，
 * 把问题整个盖住）。所以这里只有一份实现，src/ 与 scripts/ 都从这里取，谁也不许再自己拼。
 *
 * 解析顺序：
 * - `YUGANG_ROOT`：仓库根（推荐在 .env 里显式写死；不写则按本文件位置推导 —— src/paths.ts 的上一级）
 * - `YUGANG_HOME`：只覆盖数据目录（历史开关，保留）；不写 = `<仓库根>/var`
 * - 其余（media / workspace / prompt / agents / 配置文件）都从上面两个派生，单项目录仍可用同名环境变量覆盖
 *
 * 常量在进程启动时求值：改环境变量要重启进程（与 .env 的语义一致）。
 */
import { join, resolve } from "node:path";

/** 仓库根：`YUGANG_ROOT` 优先，否则按本文件位置（src/paths.ts）推。 */
export const REPO_ROOT = resolve(process.env.YUGANG_ROOT ?? join(import.meta.dirname, ".."));

/** 数据目录（fish.db / chatlog / media / usage / sent.json 都在这里）。 */
export const DATA_HOME = resolve(process.env.YUGANG_HOME ?? join(REPO_ROOT, "var"));

/** 热梗百科库（与 fish.db 物理隔离，由 node:sqlite 独占）。 */
export const SLANG_DB_PATH = resolve(process.env.SLANG_DB_PATH ?? join(DATA_HOME, "slang.db"));

/** 热梗百科同步历史日志（定时 / 手动 --sync 每次一行 JSON，含 LLM 与 embedding token 消耗）。 */
export const SLANG_SYNC_LOG_PATH = resolve(process.env.SLANG_SYNC_LOG_PATH ?? join(DATA_HOME, "slang-sync.jsonl"));

/** 群聊发言策略（Planner）决策审计日志目录：按本地日一文件 `<YYYY-MM-DD>.jsonl`（decision / outcome 两类记录），只追加。 */
export const PLANNER_LOG_DIR = resolve(process.env.PLANNER_LOG_DIR ?? join(DATA_HOME, "planner-log"));

/** 群 notice 事件流水（按本地日一目录 `<day>/qq_group_<groupId>.jsonl`，只追加；仅纯数字群号、仅白名单群）。 */
export const EVENTS_DIR = join(DATA_HOME, "events");

/** 原话簿（按本地日一目录 `<day>/<chatKey 转义>.jsonl`，只追加）；recall_messages 的历史检索源。 */
export const CHATLOG_DIR = join(DATA_HOME, "chatlog");

/** 消息撤回墓碑账本（与原话簿同目录结构，只追加）；recall_messages 回溯时据此剔除已撤回原话。 */
export const RECALL_TOMBSTONES_DIR = join(DATA_HOME, "chatlog-recalled");

/** 每日低频群快照（按本地日一目录 `<day>/<groupId>.json`，原子写；成员 / 精华 / 相册三项只读采集）。 */
export const SNAPSHOTS_DIR = join(DATA_HOME, "snapshots");

/** 长期记忆语义向量缓存（与 fish.db 物理隔离，按内容哈希增量维护）。 */
export const MEMORY_VECTORS_PATH = join(DATA_HOME, "memory-vectors.json");

/** 人格 Lorebook 语义向量缓存（与 memory-vectors.json 及 fish.db 物理隔离）。 */
export const PERSONA_LORE_VECTORS_PATH = join(DATA_HOME, "persona-lore-vectors.json");

/** 媒体根（全局长期静态资产：memes / meme-inbox / personas；旧临时子目录仅作升级过渡只读回退与 7 天清扫）。 */
export const MEDIA_ROOT = resolve(process.env.MEDIA_ROOT ?? join(DATA_HOME, "media"));

/** 按会话持久化的统一沙盒根目录（`<SANDBOX_ROOT>/<chatDir>/`），fish 与 yugang-sandbox 共享绑定挂载。 */
export const SANDBOX_ROOT = resolve(process.env.SANDBOX_ROOT ?? join(DATA_HOME, "sandbox"));

/** 入站视频元数据目录（24h TTL JSON），宿主独占、不挂进 yugang-sandbox。 */
export const INBOUND_VIDEO_ROOT = resolve(process.env.INBOUND_VIDEO_ROOT ?? join(DATA_HOME, "inbound-video"));

/** 角色卡与风格锚点静态资产根（缺省 <REPO_ROOT>/assets/draw-cards/{characters,style-anchors}，随仓库入 git）。 */
export const DRAW_CARDS_ROOT = resolve(process.env.DRAW_CARDS_ROOT ?? join(REPO_ROOT, "assets", "draw-cards"));

/** 浏览器 sidecar 的单 profile 持久化根目录（`default/storage-state.json` 为登录态，恒 0600）。 */
export const BROWSER_PROFILES_ROOT = resolve(process.env.BROWSER_PROFILES_ROOT ?? join(DATA_HOME, "browser-profiles"));

/** 旧浏览器 sidecar 截图媒体目录（保留导出供旧围栏 / 7 天清扫与兼容测试使用；新截图直落各会话沙盒 `browser/`）。 */
export const BROWSER_MEDIA_ROOT = resolve(process.env.BROWSER_MEDIA_ROOT ?? join(MEDIA_ROOT, "browser"));

/** QQ 消息截图（/截图 与 screenshot_messages 工具）产出目录（兼容旧调用方导出；新截图直落各会话沙盒 `screenshots/`）。 */
export const SCREENSHOTS_MEDIA_ROOT = resolve(process.env.SCREENSHOTS_MEDIA_ROOT ?? join(MEDIA_ROOT, "screenshots"));

/** 宿主头像磁盘缓存目录（7 天 GC，文件名 = QQ 号，内容按真实 MIME 落盘），不挂进 yugang-sandbox。 */
export const AVATARS_MEDIA_ROOT = resolve(process.env.AVATARS_MEDIA_ROOT ?? join(DATA_HOME, "avatars"));

/** 每个（群 × 人格）一个工作目录。 */
export const WORKSPACE_ROOT = resolve(process.env.WORKSPACE_ROOT ?? join(DATA_HOME, "workspace"));

/** prompt 目录（人格书、共享文案、压缩/抽取提示词的源；纯 Markdown，不放 .json）。 */
export const PROMPT_ROOT = resolve(process.env.PROMPT_ROOT ?? join(REPO_ROOT, "prompt"));

/** agents 目录（独立子 Agent 的 system.md / retry.md / tool.json，与 PROMPT_ROOT 对等；由 loadPrompts 单独读取）。 */
export const AGENTS_ROOT = resolve(process.env.AGENTS_ROOT ?? join(REPO_ROOT, "agents"));

/** 行为配置（热加载）。容器形态下该文件要可写挂载，故允许独立覆盖。 */
export const FISH_CONFIG_PATH = resolve(process.env.YUGANG_FISH_CONFIG ?? join(REPO_ROOT, "fish.config.json"));

/** 模型与凭据配置。 */
export const MODELS_CONFIG_PATH = join(REPO_ROOT, "config", "models.json");

/** 本机凭据文件（provider api key；微信 iLink 的 botToken 也只存在这里，恒 0600，绝不进 .env / var / 日志）。 */
export const AUTH_PATH = join(REPO_ROOT, "config", "auth.json");

/** 微信 iLink 非敏感运行态（getupdates 游标 / 各会话 context_token 缓存）；目录已列入宿主 fs 工具硬封禁清单。 */
export const WECHAT_STATE_DIR = join(DATA_HOME, "wechat");
export const WECHAT_CURSOR_PATH = join(WECHAT_STATE_DIR, "state.json");
