/**
 * 部署前置依赖（scripts/lib/deps.ts）的机械测试：
 * 60s 自愈的分支（已健康 / 容器停止 / 容器缺失 / 无 docker）与 run 参数；
 * dailyhot 探活、新闻服务按需探活判定与根地址回退。
 * 只测纯决策，不真的碰 docker / 网络。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  dailyhotHealth,
  effectiveNewsTopics,
  ensureSixtyService,
  findDocker,
  needsDailyhotSource,
  needsSixtySource,
  serviceBaseUrl,
  sixtyRunArgs,
  type Exec,
  type ExecResult,
} from "../scripts/lib/deps.ts";
import { NEWS_DEFAULTS } from "../src/fish-config.ts";
import { REPO_ROOT } from "../src/paths.ts";

const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" });
const fail = (stderr = "no"): ExecResult => ({ status: 1, stdout: "", stderr });

test("60s run 参数：只绑 loopback、restart always、宿主端口映射到 4399", () => {
  assert.deepEqual(sixtyRunArgs("60s", "vikiboss/60s", 4399), [
    "run", "-d", "--name", "60s", "--restart", "always", "-p", "127.0.0.1:4399:4399", "vikiboss/60s",
  ]);
});

test("findDocker：能找到 docker（绝对路径或 PATH）", () => {
  const exec: Exec = (command, args) => (command === "docker" && args[0] === "--version" ? ok() : fail());
  const found = findDocker(exec, { DOCKER_BIN: "/nonexistent/docker" });
  assert.ok(found !== undefined && found.endsWith("docker"), `没找到 docker：${found}`);
});

test("已健康：不再碰 docker", async () => {
  const calls: string[] = [];
  const exec: Exec = (command, args) => {
    calls.push([command, ...args].join(" "));
    return fail();
  };
  const healthy = await ensureSixtyService({ exec, docker: "docker", health: async () => true, log: () => {} });
  assert.equal(healthy, true);
  assert.deepEqual(calls, []);
});

test("容器停止：start 容器后健康轮询通过", async () => {
  const calls: string[] = [];
  let healthy = false;
  const exec: Exec = (command, args) => {
    calls.push([command, ...args].join(" "));
    if (args[0] === "inspect") return ok("false\n");
    if (args[0] === "start") {
      healthy = true;
      return ok();
    }
    return fail();
  };
  const okNow = await ensureSixtyService({
    exec,
    docker: "docker",
    health: async () => healthy,
    sleep: async () => {},
    waitMs: 2_000,
    log: () => {},
  });
  assert.equal(okNow, true);
  assert.ok(calls.some((line) => line === "docker start 60s"), calls.join("\n"));
  assert.ok(!calls.some((line) => line.includes(" docker run")), "已有容器时不该重新 run");
});

test("容器缺失 + 镜像缺失：先 pull 再 run", async () => {
  const calls: string[] = [];
  let healthy = false;
  const exec: Exec = (command, args) => {
    calls.push([command, ...args].join(" "));
    if (args[0] === "inspect") return fail();
    if (args[0] === "image" && args[1] === "inspect") return fail();
    if (args[0] === "pull") return ok();
    if (args[0] === "run") {
      healthy = true;
      return ok();
    }
    return fail();
  };
  const okNow = await ensureSixtyService({
    exec,
    docker: "docker",
    health: async () => healthy,
    sleep: async () => {},
    waitMs: 2_000,
    log: () => {},
  });
  assert.equal(okNow, true);
  const joined = calls.join("\n");
  assert.ok(joined.includes("docker pull vikiboss/60s"), joined);
  assert.ok(joined.includes("docker run -d --name 60s --restart always -p 127.0.0.1:4399:4399 vikiboss/60s"), joined);
});

test("没有 docker：返回 false，不抛", async () => {
  const result = await ensureSixtyService({
    exec: () => fail(),
    docker: null,
    health: async () => false,
    log: () => {},
  });
  assert.equal(result, false);
});

/** 记录请求 URL 并按路径应答的假 fetch；未登记的路径回 404。 */
function fakeFetch(routes: Record<string, () => Response>): { fetch: typeof fetch; seen: string[] } {
  const seen: string[] = [];
  const impl = (async (target: string | URL) => {
    const url = String(target);
    seen.push(url);
    const handler = routes[url];
    return handler ? handler() : new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: impl, seen };
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("dailyhotHealth：2xx 且 JSON 合法才算健康；单榜单失败退 /all；非 JSON / 非 2xx / 网络异常都判不可用", async () => {
  const BASE = "http://dailyhot.test:6688";
  // 1. 首选最轻的单榜单端点（DAILYHOT_ROUTES["36kr"]），尾斜杠先剥掉
  const healthy = fakeFetch({ [`${BASE}/36kr`]: () => jsonResponse({ code: 200, data: [] }) });
  assert.equal(await dailyhotHealth(`${BASE}/`, healthy.fetch), true);
  assert.deepEqual(healthy.seen, [`${BASE}/36kr`]);

  // 2. 单榜单 500 → 退 /all；/all 2xx 且 JSON 合法 → 健康
  const fallback = fakeFetch({
    [`${BASE}/36kr`]: () => jsonResponse({ code: 500 }, 500),
    [`${BASE}/all`]: () => jsonResponse({ code: 200, data: { "36kr": [] } }),
  });
  assert.equal(await dailyhotHealth(BASE, fallback.fetch), true);
  assert.deepEqual(fallback.seen, [`${BASE}/36kr`, `${BASE}/all`]);

  // 3. 两端点都 200 但响应体不是 JSON（侧车回 HTML / 空体）→ 不可用，且两端点都试过
  const html = fakeFetch({
    [`${BASE}/36kr`]: () => new Response("<html>not json</html>", { status: 200 }),
    [`${BASE}/all`]: () => new Response("", { status: 200 }),
  });
  assert.equal(await dailyhotHealth(BASE, html.fetch), false);
  assert.deepEqual(html.seen, [`${BASE}/36kr`, `${BASE}/all`]);

  // 4. 两端点都非 2xx → 不可用
  const down = fakeFetch({});
  assert.equal(await dailyhotHealth(BASE, down.fetch), false);
  assert.deepEqual(down.seen, [`${BASE}/36kr`, `${BASE}/all`]);

  // 5. fetch 直接抛错（连接拒绝 / 超时）→ 不抛，返回 false
  const thrown: string[] = [];
  const throwing = (async (target: string | URL) => {
    thrown.push(String(target));
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  assert.equal(await dailyhotHealth(BASE, throwing), false);
  assert.deepEqual(thrown, [`${BASE}/36kr`, `${BASE}/all`]);
});

test("按需探活判定：引用 DAILYHOT_ROUTES 任一键需要 dailyhot，引用 60s / weibo_hot / baidu_hot 需要 sixty，RSS / 知乎日报两者都不需要", () => {
  // 缺省 topics：DailyHotApi 为主 + 趣闻二次元仍带微博/百度热榜 → 两者都要探
  assert.equal(needsDailyhotSource(NEWS_DEFAULTS.topics), true);
  assert.equal(needsSixtySource(NEWS_DEFAULTS.topics), true);

  // 纯 DailyHot 配置：不得误报 60s
  const dailyhotOnly = [{ sources: ["36kr", "thepaper", "zhihu_hot", "bilibili_hot", "yystv"] }];
  assert.equal(needsDailyhotSource(dailyhotOnly), true);
  assert.equal(needsSixtySource(dailyhotOnly), false);

  // 仅 60s 承接的源：不得误报 dailyhot
  const sixtyOnly = [{ sources: ["60s", "weibo_hot", "baidu_hot"] }];
  assert.equal(needsDailyhotSource(sixtyOnly), false);
  assert.equal(needsSixtySource(sixtyOnly), true);

  // 纯 RSS / 知乎日报：两个 sidecar 都不探
  const selfFetch = [{ sources: ["ithome", "people", "zhihu_daily"] }];
  assert.equal(needsDailyhotSource(selfFetch), false);
  assert.equal(needsSixtySource(selfFetch), false);

  // 任一 topic 命中即算需要（跨 topic 分布）；未知源 id 两边都不算
  const mixed = [{ sources: ["people"] }, { sources: ["sspai", "unknown_source"] }, { sources: ["weibo_hot"] }];
  assert.equal(needsDailyhotSource(mixed), true);
  assert.equal(needsSixtySource(mixed), true);
  assert.equal(needsDailyhotSource([]), false);
  assert.equal(needsSixtySource([]), false);
});

test("serviceBaseUrl：环境变量先 trim，未设 / 纯空白回退缺省；effectiveNewsTopics 读的是校验合并后的生效 topics", () => {
  assert.equal(serviceBaseUrl(undefined, "http://default:1"), "http://default:1");
  assert.equal(serviceBaseUrl("", "http://default:1"), "http://default:1");
  assert.equal(serviceBaseUrl("   \n", "http://default:1"), "http://default:1");
  assert.equal(serviceBaseUrl("  http://sixty:4399/ ", "http://default:1"), "http://sixty:4399/");

  // 生效 topics = 文件值逐字段校验后的结果（非法源被剔除），而不是文件原文
  const dir = mkdtempSync(join(tmpdir(), "deps-topics-"));
  const cfgPath = join(dir, "fish.config.json");
  writeFileSync(cfgPath, JSON.stringify({
    news: {
      targetGroup: "123456",
      topics: [{ name: "AI", sources: ["36kr", "not-a-source"], keywords: [], exclude: [] }],
    },
  }));
  const topics = effectiveNewsTopics(cfgPath);
  assert.deepEqual(topics.map((t) => t.name), ["AI"]);
  assert.deepEqual(topics[0]?.sources, ["36kr"]);
  assert.equal(needsDailyhotSource(topics), true);
  assert.equal(needsSixtySource(topics), false);
  // 文件缺席：回内置缺省（与 loadFishConfig 同口径）
  assert.deepEqual(effectiveNewsTopics(join(dir, "missing.json")).map((t) => t.name), NEWS_DEFAULTS.topics.map((t) => t.name));
});

test("lib/deps.ts 导入链零第三方依赖：npm run deps 必须在 node_modules 缺失时也能加载（ensureNodeDeps 的前提）", () => {
  const bare: string[] = [];
  const seen = new Set<string>();
  const queue = [resolve(REPO_ROOT, "scripts/lib/deps.ts")];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/^import\s[^"']*?from\s*["']([^"']+)["']/gm)) {
      const spec = match[1]!;
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith(".")) {
        queue.push(resolve(dirname(file), spec.endsWith(".ts") ? spec : `${spec}.ts`));
        continue;
      }
      bare.push(`${file.slice(REPO_ROOT.length + 1)} → ${spec}`);
    }
  }
  assert.deepEqual(bare, [], `lib/deps.ts 的导入链里出现了第三方 / 裸包依赖：\n${bare.join("\n")}`);
  assert.ok(seen.size >= 2, `应当至少追到 lib/deps.ts 与 src/paths.ts，实际 ${[...seen].join(", ")}`);
});
