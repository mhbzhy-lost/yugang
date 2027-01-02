import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/**
 * 从 compose.yaml 切出指定服务的文本块（去注释）：从 `  <service>:` 行之后到下一个顶层键
 * （`networks:` 等，第 0 列）或下一个二空格缩进的服务键为止。
 */
function extractServiceBlock(compose: string, service: string): string | undefined {
  const headerRe = new RegExp(`^ {2}${service}:[ \\t]*$`, "m");
  const match = headerRe.exec(compose);
  if (!match) return undefined;
  const rest = compose.slice(match.index + match[0].length);
  const nextTop = rest.search(/^(?:\S| {2}[a-z][a-z0-9_-]*:)/m);
  const block = nextTop >= 0 ? rest.slice(0, nextTop) : rest;
  return block
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

function extractTopLevelBlock(compose: string, section: string): string | undefined {
  const headerRe = new RegExp(`^${section}:[ \\t]*$`, "m");
  const match = headerRe.exec(compose);
  if (!match) return undefined;
  const rest = compose.slice(match.index + match[0].length);
  const nextTop = rest.search(/^\S/m);
  const block = nextTop >= 0 ? rest.slice(0, nextTop) : rest;
  return block
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

function extractSubBlockLines(block: string, key: string): string[] {
  const headerRe = new RegExp(`^ {4}${key}:[ \\t]*$`, "m");
  const match = headerRe.exec(block);
  if (!match) return [];
  const rest = block.slice(match.index + match[0].length).replace(/^\n/, "");
  const lines: string[] = [];
  for (const line of rest.split("\n")) {
    if (line.trim() === "") continue;
    if (!/^ {6,}\S/.test(line)) break;
    lines.push(line.trim());
  }
  return lines;
}

test("renderer 镜像与 compose 服务满足无网非特权强隔离不变量", () => {
  const dockerfile = readFileSync(join(ROOT, "docker/Dockerfile.renderer"), "utf8");
  assert.match(dockerfile, /^USER 501:501/m, "必须以非特权 501:501 运行");
  assert.doesNotMatch(dockerfile, /^\s*(RUN\s+)?npm (install|ci|i)\b/m, "渲染 sidecar 零第三方 npm 依赖");
  assert.doesNotMatch(dockerfile, /^COPY\s+\S*package(-lock)?\.json/m, "不得 COPY package.json");
  assert.doesNotMatch(dockerfile, /src\//, "镜像不得打包 src/");

  const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");
  assert.match(compose, /^ {2}renderer:[ \t]*$/m, "compose.yaml 必须声明 renderer 服务");
  const block = extractServiceBlock(compose, "renderer");
  assert.ok(block, "必须能切出 renderer 服务块");

  assert.match(block, /user:\s*["']?501:501["']?/, "必须以 501:501 运行");
  assert.match(block, /read_only:\s*true/, "必须 rootfs 只读");
  assert.match(block, /cap_drop:\s*\n\s+-\s+ALL/, "必须 cap_drop ALL");
  assert.match(block, /no-new-privileges:true/, "必须禁用提权");

  // 网络：仅 sandbox-net（internal: true），绝不接入 default 外网
  const networksBlock = extractTopLevelBlock(compose, "networks");
  assert.ok(networksBlock, "compose.yaml 必须声明顶层 networks 块");
  assert.match(networksBlock, /^ {2}sandbox-net:[ \t]*\n {4}internal:\s*true/m, "sandbox-net 必须保持 internal: true");
  assert.doesNotMatch(block, /network_mode:/, "renderer 不得使用 network_mode");
  assert.deepEqual(extractSubBlockLines(block, "networks"), ["- sandbox-net"], "网络列表只能是 sandbox-net 一项");
  assert.doesNotMatch(block, /-\s+default\b/, "严禁接入 default 外网");
  assert.doesNotMatch(block, /ports:/, "不得发布宿主机端口");

  // 零卷隔离
  assert.doesNotMatch(block, /^\s+volumes:/m, "renderer 不得挂载任何卷");
});

test("renderer-server 禁 shell-out 与外部依赖，且 fish 接线 renderer/pi-worker NO_PROXY", () => {
  const importRe = /\bfrom\s+["']([^"']+)["']/g;
  for (const file of ["template.mjs", "cdp.mjs", "server.mjs"]) {
    const src = readFileSync(join(ROOT, "renderer-server", file), "utf8");
    for (const m of src.matchAll(importRe)) {
      const spec = m[1]!;
      assert.ok(spec.startsWith("node:") || spec.startsWith("./"), `renderer-server/${file} 禁止引入外部依赖：${spec}`);
    }
    assert.doesNotMatch(src, /\bexecSync\s*\(/, `renderer-server/${file} 不得使用 execSync`);
    assert.doesNotMatch(src, /\bspawnSync\s*\(/, `renderer-server/${file} 不得使用 spawnSync`);
    assert.doesNotMatch(src, /(?<![.\w])exec(File)?\s*\(/, `renderer-server/${file} 不得使用 exec/execFile（正则 .exec() 不算）`);
    assert.doesNotMatch(src, /import\s*\{[^}]*\b(exec|execSync|execFile|spawnSync)\b[^}]*\}\s*from\s*["']node:child_process["']/, `renderer-server/${file} 只能从 child_process 导入 spawn`);
  }

  const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");
  const fishBlock = extractServiceBlock(compose, "fish");
  assert.ok(fishBlock, "必须能切出 fish 服务块");
  const noProxyLine = fishBlock.split("\n").find((line) => line.includes("NO_PROXY:")) ?? "";
  assert.ok(noProxyLine.includes("renderer"), `fish.NO_PROXY 必须包含 renderer：${noProxyLine}`);
  assert.ok(noProxyLine.includes("pi-worker"), `fish.NO_PROXY 必须包含 pi-worker：${noProxyLine}`);
  assert.ok(noProxyLine.includes("fish.internal"), `fish.NO_PROXY 必须包含 fish.internal：${noProxyLine}`);
});
