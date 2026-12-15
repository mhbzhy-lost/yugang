import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** 预期固定的多架构 OCI index digest（linux/amd64 + linux/arm64），与 compose.yaml 逐字一致。 */
const DAILYHOT_IMAGE =
  "ghcr.io/imsyy/dailyhotapi@sha256:748fc79d29a422f512018e8a58ef1a0e20306dd6254637933960573fa37b1e5e";

/**
 * 从 compose.yaml 切出指定服务的文本块：从 `  <service>:` 行之后到下一个顶层键（`networks:` 等，第 0 列）
 * 或下一个二空格缩进的服务键为止。
 */
function extractServiceBlock(compose: string, service: string): string | undefined {
  const headerRe = new RegExp(`^ {2}${service}:[ \\t]*$`, "m");
  const match = headerRe.exec(compose);
  if (!match) return undefined;
  const rest = compose.slice(match.index + match[0].length);
  const nextTop = rest.search(/^(?:\S| {2}[a-z][a-z0-9_-]*:)/m);
  return nextTop >= 0 ? rest.slice(0, nextTop) : rest;
}

/** 去掉注释行，避免注释里的示例文本（如「不发布宿主端口」）干扰结构断言。 */
function stripComments(block: string): string {
  return block
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

test("compose.yaml 新增 dailyhot 侧车：固定 digest、内网 container_name、TZ、零宿主端口与零卷", () => {
  const compose = readFileSync(`${ROOT}compose.yaml`, "utf8");

  assert.match(compose, /^ {2}dailyhot:[ \t]*$/m, "compose.yaml 必须声明 dailyhot 服务");

  const rawDailyhotBlock = extractServiceBlock(compose, "dailyhot");
  assert.ok(rawDailyhotBlock, "compose.yaml 必须能切出 dailyhot 服务块");
  const dailyhotBlock = stripComments(rawDailyhotBlock!);

  assert.match(
    dailyhotBlock,
    new RegExp(`^\\s+image:\\s*${DAILYHOT_IMAGE.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\s*$`, "m"),
    "dailyhot 镜像必须固定 ghcr.io/imsyy/dailyhotapi@sha256 多架构 digest，不得用浮动 tag",
  );
  assert.match(dailyhotBlock, /^\s+container_name:\s*yugang-dailyhot\s*$/m, "dailyhot 必须命名 yugang-dailyhot（与 SSRF 黑名单对应）");
  assert.match(dailyhotBlock, /^\s+restart:\s*unless-stopped\s*$/m, "dailyhot 必须随栈自启");
  assert.match(dailyhotBlock, /^\s+TZ:\s*Asia\/Shanghai\s*$/m, "dailyhot 必须 TZ=Asia/Shanghai（热榜按本地时区切日）");
  assert.doesNotMatch(dailyhotBlock, /^\s+ports:/m, "dailyhot 不得发布宿主机端口（仅内网 http://dailyhot:6688）");
  assert.doesNotMatch(dailyhotBlock, /^\s+volumes:/m, "dailyhot 不得声明任何卷（零 named volume，全栈 bind mount 约定）");
  assert.doesNotMatch(dailyhotBlock, /networks:\s*\n\s+-\s*sandbox-net/, "dailyhot 需出公网抓取热榜，不得接入 internal 的 sandbox-net");

  // 全栈零 named volume：不得出现顶层 volumes: 段
  assert.doesNotMatch(compose, /^volumes:/m, "compose.yaml 不得引入顶层 named volume");
});

test("extractServiceBlock：目标服务位于 services 末尾、紧邻顶层 networks: 时不吞入 networks 段；注释里的示例不参与结构断言", () => {
  // 合成样例：dailyhot 是最后一个服务，紧邻第 0 列的顶层 networks:（第 0 列非空白 = 顶层键边界）
  const synthetic = [
    "services:",
    "  fish:",
    "    depends_on:",
    "      - sixty",
    "      # - dailyhot  ← 注释里的示例不算数",
    "  dailyhot:",
    "    image: ghcr.io/imsyy/dailyhotapi@sha256:abc",
    "",
    "networks:",
    "  default:",
    "  sandbox-net:",
    "    internal: true",
    "",
    "# **没有任何 named volume**",
    "",
  ].join("\n");

  const tail = extractServiceBlock(synthetic, "dailyhot");
  assert.ok(tail !== undefined && tail.length > 0, "必须能切出位于 services 末尾的服务块");
  assert.match(tail, /^\s+image:\s*ghcr\.io\/imsyy\/dailyhotapi@sha256:abc\s*$/m);
  assert.doesNotMatch(tail, /^networks:/m, "服务块必须在第 0 列顶层键处截止，不得吞入 networks: 段");
  assert.doesNotMatch(tail, /sandbox-net/, "服务块不得夹带 networks: 下的条目");

  // 注释剥离后，注释里的示例不得替真实配置背书：fish 的 depends_on 实际只有 sixty
  const fishOnly = stripComments(extractServiceBlock(synthetic, "fish") ?? "");
  assert.match(fishOnly, /depends_on:\s*\n\s+-\s+sixty\b/, "剥离注释不影响真实条目");
  assert.doesNotMatch(fishOnly, /depends_on:\s*(?:\n\s+-\s+\S+)*\n\s+-\s+dailyhot\b/, "注释里的「- dailyhot」不得被当成 depends_on 条目");

  // 真实 compose.yaml：最后一个服务 browser 后面紧跟顶层 networks:，同样不得被吞入
  const real = readFileSync(`${ROOT}compose.yaml`, "utf8");
  const browser = extractServiceBlock(real, "browser") ?? "";
  assert.match(browser, /^\s+BROWSER_PORT:\s*"9333"\s*$/m, "必须切到 browser 服务自己的环境变量");
  assert.doesNotMatch(browser, /^networks:/m, "browser 块不得吞入顶层 networks: 段");
  assert.doesNotMatch(browser, /internal:\s*true/, "browser 块不得夹带 sandbox-net 的 internal: true");
});

test("fish 服务接入 dailyhot：depends_on、DAILYHOT_BASE_URL 与 NO_PROXY 同步，且既有 NO_PROXY 清单零回归", () => {
  const compose = readFileSync(`${ROOT}compose.yaml`, "utf8");

  // 结构断言一律针对剥离注释后的 fish 块：注释里的示例（如「- dailyhot」「NO_PROXY: …」）不得替真实配置背书
  const fishBlock = stripComments(extractServiceBlock(compose, "fish") ?? "");
  assert.ok(fishBlock.length > 0, "compose.yaml 必须能切出 fish 服务块");

  assert.match(
    fishBlock,
    /depends_on:\s*(?:\n\s+-\s+\S+)*\n\s+-\s+dailyhot\b/,
    "fish.depends_on 必须保持 list 语法并包含 dailyhot",
  );
  for (const dep of ["sixty", "cliproxyapi", "sandbox", "browser"]) {
    assert.match(
      fishBlock,
      new RegExp(`depends_on:\\s*(?:\\n\\s+-\\s+\\S+)*\\n\\s+-\\s+${dep}\\b`),
      `fish.depends_on 必须仍然包含 ${dep}`,
    );
  }

  assert.match(fishBlock, /^\s+DAILYHOT_BASE_URL:\s*http:\/\/dailyhot:6688\s*$/m, "fish 必须注入 DAILYHOT_BASE_URL=http://dailyhot:6688");
  assert.match(fishBlock, /^\s+SIXTY_BASE_URL:\s*http:\/\/sixty:4399\s*$/m, "sixty 保留（slang 与微博/百度热榜仍依赖），SIXTY_BASE_URL 不得被移除");

  const noProxyLine = fishBlock.split("\n").find((line) => line.includes("NO_PROXY:")) ?? "";
  assert.ok(noProxyLine.length > 0, "fish 必须声明 NO_PROXY");
  for (const host of ["dailyhot", "cliproxyapi", "sixty", "sandbox", "browser", "host.docker.internal"]) {
    assert.ok(noProxyLine.includes(host), `fish.NO_PROXY 必须包含 ${host}：${noProxyLine}`);
  }
});

test("browser-server/ssrf.mjs 的 BLOCKED_HOSTNAMES 显式拉黑 dailyhot 与 yugang-dailyhot", () => {
  const ssrf = readFileSync(`${ROOT}browser-server/ssrf.mjs`, "utf8");

  const blockedMatch = /const BLOCKED_HOSTNAMES = new Set\(\[([\s\S]*?)\]\);/.exec(ssrf);
  assert.ok(blockedMatch, "browser-server/ssrf.mjs 必须声明 BLOCKED_HOSTNAMES 显式黑名单");
  const entries = (blockedMatch![1] ?? "")
    .split(/[\s,]+/)
    .filter((s) => s.length > 0)
    .map((s) => s.replace(/^["']|["']$/g, ""));

  // 防御性显式拉黑：即便未来放宽「单段主机名一律拦截」规则，也不会漏掉 dailyhot 侧车。
  assert.ok(entries.includes("dailyhot"), `BLOCKED_HOSTNAMES 必须显式包含 "dailyhot"：${entries.join(", ")}`);
  assert.ok(entries.includes("yugang-dailyhot"), `BLOCKED_HOSTNAMES 必须显式包含 "yugang-dailyhot"：${entries.join(", ")}`);
  // 既有条目零回归
  for (const host of ["yugang-60s", "yugang-cliproxyapi", "yugang-sandbox", "yugang-browser", "yugang-fish"]) {
    assert.ok(entries.includes(host), `BLOCKED_HOSTNAMES 必须仍然包含 "${host}"`);
  }
});

test(".env.example 登记 DAILYHOT_BASE_URL 且注明容器内由 compose 覆盖为 http://dailyhot:6688", () => {
  const envExample = readFileSync(`${ROOT}.env.example`, "utf8");
  assert.ok(envExample.includes("DAILYHOT_BASE_URL"), ".env.example 缺少 DAILYHOT_BASE_URL");
  assert.ok(envExample.includes("http://dailyhot:6688"), ".env.example 必须注明容器内地址 http://dailyhot:6688");
  assert.ok(envExample.includes("http://127.0.0.1:6688"), ".env.example 必须注明宿主形态缺省 http://127.0.0.1:6688");
});
