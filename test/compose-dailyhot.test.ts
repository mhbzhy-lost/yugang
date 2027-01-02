import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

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

/** 去掉注释行，避免注释里的示例文本干扰结构断言。 */
function stripComments(block: string): string {
  return block
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

test("compose.yaml dailyhot 侧车安全隔离：零宿主端口、零卷、不接入 sandbox-net 且 fish NO_PROXY 包含 dailyhot", () => {
  const compose = readFileSync(`${ROOT}compose.yaml`, "utf8");

  assert.match(compose, /^ {2}dailyhot:[ \t]*$/m, "compose.yaml 必须声明 dailyhot 服务");
  const rawDailyhotBlock = extractServiceBlock(compose, "dailyhot");
  assert.ok(rawDailyhotBlock, "compose.yaml 必须能切出 dailyhot 服务块");
  const dailyhotBlock = stripComments(rawDailyhotBlock);

  assert.doesNotMatch(dailyhotBlock, /^\s+ports:/m, "dailyhot 不得发布宿主机端口（仅内网访问）");
  assert.doesNotMatch(dailyhotBlock, /^\s+volumes:/m, "dailyhot 不得声明任何卷");
  assert.doesNotMatch(dailyhotBlock, /networks:\s*\n\s+-\s*sandbox-net/, "dailyhot 需出公网抓取热榜，不得接入 internal 的 sandbox-net");

  const fishBlock = stripComments(extractServiceBlock(compose, "fish") ?? "");
  assert.ok(fishBlock.length > 0, "compose.yaml 必须能切出 fish 服务块");
  const noProxyLine = fishBlock.split("\n").find((line) => line.includes("NO_PROXY:")) ?? "";
  assert.ok(noProxyLine.includes("dailyhot"), `fish.NO_PROXY 必须包含 dailyhot：${noProxyLine}`);
});
