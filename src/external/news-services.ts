/**
 * 新闻外部服务注册表：60s 与 DailyHotApi 两个 sidecar 的根地址缺省、DailyHotApi 各源路由。
 *
 * 零第三方依赖——`scripts/lib/deps.ts` 必须在 node_modules 缺失时也能加载（`ensureNodeDeps` 的前提），
 * 而 `news-client.ts` 依赖 fast-xml-parser，不能被部署脚本静态引用；因此这些纯数据常量单独成模块，
 * `news-client.ts` 原地 re-export，对外 API 不变。唯一事实源在这里，别处不得再抄一份。
 */

/** 60s 服务根地址（自建 Docker，缺省 loopback 4399；环境变量 SIXTY_BASE_URL 可覆盖缺省，测试注入 fixture 仍最高）。 */
export const DEFAULT_60S_API_ROOT = "http://127.0.0.1:4399";

/** DailyHotApi 服务根地址（自建 Docker loopback 6688；环境变量 DAILYHOT_BASE_URL 可覆盖缺省，测试注入 fixture 仍最高）。 */
export const DEFAULT_DAILYHOT_API_ROOT = "http://127.0.0.1:6688";

/**
 * DailyHotApi 社区聚合源（技术/科技媒体 + 综合门户 + 热榜 + 二次元/二游社区），路由见 DAILYHOT_ROUTES。
 * 中间 6 个为 2026-12-17 接入的二次元/二游源（生产 `yugang-dailyhot:6688` 实测各路由可取数）；
 * 末 2 个为 2026-12-21 新闻板块演进接入的 GitHub 热门项目（AI 板块高权重直通源）与数字尾巴（科技数码）。
 */
export type DailyHotSourceId =
  | "36kr"
  | "geekpark"
  | "ifanr"
  | "sspai"
  | "thepaper"
  | "qq_news"
  | "sina_news"
  | "toutiao"
  | "yystv"
  | "bilibili_hot"
  | "zhihu_hot"
  | "acfun"
  | "ngabbs"
  | "miyoushe"
  | "genshin"
  | "starrail"
  | "honkai"
  | "github"
  | "dgtle";

/** DailyHotApi 各源路由（挂在 dailyhotRoot 下）。 */
export const DAILYHOT_ROUTES: Readonly<Record<DailyHotSourceId, string>> = {
  "36kr": "/36kr",
  geekpark: "/geekpark",
  ifanr: "/ifanr",
  sspai: "/sspai",
  thepaper: "/thepaper",
  qq_news: "/qq-news",
  sina_news: "/sina-news",
  toutiao: "/toutiao",
  yystv: "/yystv",
  bilibili_hot: "/bilibili",
  zhihu_hot: "/zhihu",
  acfun: "/acfun",
  ngabbs: "/ngabbs",
  miyoushe: "/miyoushe",
  genshin: "/genshin",
  starrail: "/starrail",
  honkai: "/honkai",
  github: "/github",
  dgtle: "/dgtle",
};
