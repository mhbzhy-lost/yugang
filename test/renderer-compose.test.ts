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

test("docker/Dockerfile.renderer 复用根 Dockerfile 的 node:26-slim digest，安装 chromium + 中文字体 + Emoji 字体 + procps，uid/gid 501，HOME=/tmp", () => {
  const dockerfile = readFileSync(join(ROOT, "docker/Dockerfile.renderer"), "utf8");
  const digestInRoot = /^FROM\s+\S+@(sha256:[0-9a-f]{64})/m.exec(readFileSync(join(ROOT, "Dockerfile"), "utf8"))?.[1];
  assert.ok(digestInRoot, "根 Dockerfile 必须固定 @sha256 digest");
  const fromLine = /^FROM\s+(\S+)@(.*)$/m.exec(dockerfile)?.[0];
  assert.ok(fromLine, "Dockerfile.renderer 必须有 FROM 行");
  assert.equal(
    fromLine,
    `FROM node:26-slim@${digestInRoot}`,
    "Dockerfile.renderer 的基础镜像必须与根 Dockerfile 逐字一致（含 tag 与 digest）",
  );
  assert.match(dockerfile, /^FROM\s+node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc/m, "digest 逐字锁定");

  assert.match(dockerfile, /apt-get install[\s\S]*?chromium/, "必须安装 chromium");
  assert.match(dockerfile, /fonts-noto-cjk/, "必须安装中文字体 fonts-noto-cjk");
  assert.match(dockerfile, /fonts-noto-color-emoji/, "必须安装彩色 Emoji 字体 fonts-noto-color-emoji");
  assert.match(dockerfile, /procps/, "必须安装 procps");

  assert.match(dockerfile, /groupadd\s+-g\s+501\s+renderer/, "必须创建 gid 501 的 renderer 组");
  assert.match(dockerfile, /useradd\s+-u\s+501\s+-g\s+501\s+-m\s+-s\s+\/usr\/sbin\/nologin\s+renderer/, "必须创建 uid/gid 501 的 nologin 用户");
  assert.match(dockerfile, /^USER 501:501/m, "必须以 501:501 运行");

  // read_only: true 下 Chromium / fontconfig 缓存写 /tmp
  assert.match(dockerfile, /HOME=\/tmp/, "HOME 必须指向 /tmp");
  assert.match(dockerfile, /XDG_CONFIG_HOME=\/tmp/, "XDG_CONFIG_HOME 必须指向 /tmp");
  assert.match(dockerfile, /XDG_CACHE_HOME=\/tmp/, "XDG_CACHE_HOME 必须指向 /tmp");
  assert.match(dockerfile, /RENDERER_PORT=9340/, "RENDERER_PORT 默认 9340");
  assert.match(dockerfile, /CHROMIUM_EXECUTABLE_PATH=\/usr\/bin\/chromium/, "Chromium 路径固定");
  assert.match(dockerfile, /TZ=Asia\/Shanghai/, "TZ 必须是 Asia/Shanghai");

  // 零 npm 依赖：不得 npm install / npm ci / COPY package.json（注释里提及不算）
  assert.doesNotMatch(dockerfile, /^\s*(RUN\s+)?npm (install|ci|i)\b/m, "渲染 sidecar 零第三方 npm 依赖");
  assert.doesNotMatch(dockerfile, /^COPY\s+\S*package(-lock)?\.json/m, "不得 COPY package.json");
  assert.match(dockerfile, /COPY renderer-server\/\s+\/app\/renderer-server\//, "必须 COPY renderer-server/");
  assert.match(dockerfile, /chromium --version/, "构建期必须冒烟校验 chromium --version");
  assert.match(dockerfile, /template\.mjs/, "构建期必须冒烟校验 template.mjs 模块可加载");
  assert.match(dockerfile, /CMD \["node", "renderer-server\/server\.mjs"\]|CMD \["node", "\/app\/renderer-server\/server\.mjs"\]/, "入口必须是 server.mjs");
  // 不得挂源码 / 依赖（零 bind mount 设计）
  assert.doesNotMatch(dockerfile, /src\//, "镜像不得包含 src/");
});

test("compose.yaml renderer 服务满足无网 sidecar 强隔离不变量（init、sandbox-net 独占、只读根、cap_drop ALL、零卷）", () => {
  const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");
  assert.match(compose, /^ {2}renderer:[ \t]*$/m, "compose.yaml 必须声明 renderer 服务");
  const block = extractServiceBlock(compose, "renderer");
  assert.ok(block, "必须能切出 renderer 服务块");

  assert.match(block, /dockerfile:\s*docker\/Dockerfile\.renderer/, "必须用 docker/Dockerfile.renderer 构建");
  assert.match(block, /container_name:\s*yugang-renderer/, "容器名固定 yugang-renderer");
  assert.match(block, /init:\s*true/, "renderer 必须 init: true（回收 Chromium 子进程）");
  assert.match(block, /user:\s*["']?501:501["']?/, "必须以 501:501 运行");
  assert.match(block, /read_only:\s*true/, "必须 rootfs 只读");
  assert.match(block, /cap_drop:\s*\n\s+-\s+ALL/, "必须 cap_drop ALL");
  assert.match(block, /no-new-privileges:true/, "必须禁用提权");
  assert.match(block, /pids_limit:\s*256/, "必须 pids_limit 256（匹配 Chromium 156 线程池峰值）");
  assert.match(block, /mem_limit:\s*1g/, "必须 mem_limit 1g");
  assert.match(block, /shm_size:\s*["']?512m["']?/, "必须 shm_size 512m");
  assert.match(block, /\/tmp:rw,.*size=256m,mode=1777/, "必须挂 /tmp tmpfs（256m，mode 1777）");

  // 网络：仅 sandbox-net，绝不 default
  assert.match(block, /networks:\s*\n\s+-\s*sandbox-net\s*(?:\n|$)/, "只能接 sandbox-net");
  const networkLines = block.match(/^\s+-\s+(default|sandbox-net)\s*$/gm) ?? [];
  assert.deepEqual(networkLines.map((l) => l.trim()), ["- sandbox-net"], "网络列表只能是 sandbox-net 一项");
  assert.doesNotMatch(block, /-\s+default\b/, "严禁接入 default 外网");
  assert.doesNotMatch(block, /ports:/, "不得发布宿主机端口");

  // 零宿主卷、零 named volume
  assert.doesNotMatch(block, /^\s+volumes:/m, "renderer 不得挂载任何卷");
  assert.doesNotMatch(block, /\.:\s*\/app|\.:\/app/, "不得挂载仓库根");
  assert.doesNotMatch(block, /\.\/var/, "不得挂载数据目录");
  assert.doesNotMatch(block, /\.\/config/, "不得挂载 config");
  assert.doesNotMatch(block, /\.env\b/, "不得挂载 .env");
  assert.doesNotMatch(compose, /^volumes:/m, "compose.yaml 不得引入顶层 named volume");

  // 环境
  assert.match(block, /RENDERER_PORT:\s*["']?9340["']?/, "RENDERER_PORT=9340");
  assert.match(block, /RENDERER_TOKEN:\s*\$\{RENDERER_TOKEN:-\}/, "RENDERER_TOKEN 必须由 .env 透传");
  assert.match(block, /CHROMIUM_EXECUTABLE_PATH:\s*\/usr\/bin\/chromium/, "Chromium 路径固定");
  assert.match(block, /HOME:\s*\/tmp/, "HOME=/tmp");
  assert.match(block, /TZ:\s*Asia\/Shanghai/, "TZ=Asia/Shanghai");
  // healthcheck 命中 /health
  assert.match(block, /healthcheck:/);
  assert.match(block, /127\.0\.0\.1:9340\/health/, "healthcheck 必须请求 /health");

  // sandbox-net 必须仍是 internal: true
  assert.match(compose, /^ {2}sandbox-net:\s*\n\s{4}internal:\s*true/m, "sandbox-net 必须保持 internal: true");
});

test("compose.yaml fish 服务接入 renderer：NO_PROXY 包含 renderer、RENDERER_URL、RENDERER_TOKEN、depends_on 含 renderer", () => {
  const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");
  const fishBlock = extractServiceBlock(compose, "fish");
  assert.ok(fishBlock, "必须能切出 fish 服务块");

  const noProxyLine = fishBlock.split("\n").find((line) => line.includes("NO_PROXY:")) ?? "";
  assert.ok(noProxyLine.includes("renderer"), `fish.NO_PROXY 必须包含 renderer：${noProxyLine}`);
  // 既有内网服务名一个都不能丢
  for (const name of ["napcat", "sixty", "dailyhot", "cliproxyapi", "sandbox", "browser", "host.docker.internal"]) {
    assert.ok(noProxyLine.includes(name), `fish.NO_PROXY 必须包含 ${name}：${noProxyLine}`);
  }
  assert.match(fishBlock, /RENDERER_URL:\s*http:\/\/renderer:9340/, "fish 必须注入 RENDERER_URL=http://renderer:9340");
  assert.match(fishBlock, /RENDERER_TOKEN:\s*\$\{RENDERER_TOKEN:-\}/, "fish 必须透传 RENDERER_TOKEN");
  assert.match(fishBlock, /depends_on:\s*(?:\n\s+-\s+\S+)*\n\s+-\s+renderer\b/, "fish.depends_on 必须包含 renderer");
  // fish 已接 sandbox-net（与 renderer 同网段才能互通）；列表式与映射式（sandbox-net 需 fish.internal 别名）都算接入
  const fishNetworks = fishBlock.slice(Math.max(0, fishBlock.indexOf("networks:"))).split("\n").slice(0, 6).join("\n");
  assert.match(fishNetworks, /networks:/, "fish 必须声明 networks");
  assert.match(fishNetworks, /(?:^|\n)\s+(?:-\s+)?default\b/, "fish 必须接 default");
  assert.match(fishNetworks, /(?:^|\n)\s+(?:-\s+)?sandbox-net\b/, "fish 必须接 sandbox-net");
});

test(".env.example 包含 RENDERER_URL 与 RENDERER_TOKEN", () => {
  const envExample = readFileSync(join(ROOT, ".env.example"), "utf8");
  assert.match(envExample, /^#?\s*RENDERER_URL=/m, ".env.example 缺少 RENDERER_URL");
  assert.match(envExample, /^#?\s*RENDERER_TOKEN=/m, ".env.example 缺少 RENDERER_TOKEN");
  assert.match(envExample, /renderer:9340/, "RENDERER_URL 示例必须指向 http://renderer:9340");
  assert.doesNotMatch(envExample, /RENDERER_TOKEN=\S+/, "RENDERER_TOKEN 示例不得含真实令牌");
});

test("renderer-server 零第三方依赖：仅 node: 内置模块与同目录相对导入", () => {
  const importRe = /\bfrom\s+["']([^"']+)["']/g;
  for (const file of ["template.mjs", "cdp.mjs", "server.mjs"]) {
    const src = readFileSync(join(ROOT, "renderer-server", file), "utf8");
    for (const m of src.matchAll(importRe)) {
      const spec = m[1]!;
      assert.ok(spec.startsWith("node:") || spec.startsWith("./"), `renderer-server/${file} 禁止引入外部依赖：${spec}`);
    }
    // 只允许受控参数的 spawn：禁 exec / execSync / spawnSync（按调用形态精确匹配，避免跨行贪婪误报）
    assert.doesNotMatch(src, /\bexecSync\s*\(/, `renderer-server/${file} 不得使用 execSync`);
    assert.doesNotMatch(src, /\bspawnSync\s*\(/, `renderer-server/${file} 不得使用 spawnSync`);
    assert.doesNotMatch(src, /(?<![.\w])exec(File)?\s*\(/, `renderer-server/${file} 不得使用 exec/execFile（正则 .exec() 不算）`);
    assert.doesNotMatch(src, /import\s*\{[^}]*\b(exec|execSync|execFile|spawnSync)\b[^}]*\}\s*from\s*["']node:child_process["']/, `renderer-server/${file} 只能从 child_process 导入 spawn`);
  }
});

test("compose.yaml fish 服务已接线 pi-worker sidecar 与 NO_PROXY", () => {
  const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");
  const fishBlock = extractServiceBlock(compose, "fish");
  assert.ok(fishBlock, "必须能切出 fish 服务块");
  assert.match(fishBlock, /-\s+pi-worker\b/, "fish.depends_on 必须包含 pi-worker");
  assert.match(fishBlock, /PI_WORKER_SIDECAR_URL:\s*http:\/\/pi-worker:9350/, "fish 必须注入 PI_WORKER_SIDECAR_URL");
  assert.match(fishBlock, /PI_WORKER_SIDECAR_TOKEN:\s*\$\{PI_WORKER_SIDECAR_TOKEN:-\}/, "fish 必须注入 PI_WORKER_SIDECAR_TOKEN");
  assert.match(fishBlock, /PI_WORKER_BRIDGE_PORT:\s*["']?9351["']?/, "fish 必须注入 PI_WORKER_BRIDGE_PORT");
  assert.match(fishBlock, /NO_PROXY:.*pi-worker/, "NO_PROXY 必须包含 pi-worker");
  assert.match(fishBlock, /NO_PROXY:.*fish\.internal/, "NO_PROXY 必须包含 fish.internal");
});
