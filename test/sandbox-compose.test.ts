import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

test("docker/Dockerfile.sandbox 固定 digest 且内置 venv sympy/numpy/pillow/matplotlib 自检", () => {
  const dockerfile = readFileSync(`${ROOT}docker/Dockerfile.sandbox`, "utf8");
  assert.match(dockerfile, /^FROM\s+node:26-slim@sha256:[0-9a-f]{64}/m, "基础镜像必须固定 @sha256 digest");
  assert.match(dockerfile, /\/opt\/sandbox-venv/, "必须构建独立 /opt/sandbox-venv");
  assert.match(dockerfile, /sympy/, "必须安装 sympy");
  assert.match(dockerfile, /numpy/, "必须安装 numpy");
  assert.match(dockerfile, /pillow/, "必须安装 pillow（PIL，供沙盒内处理导入的图片）");
  assert.match(dockerfile, /matplotlib/, "必须安装 matplotlib（供沙盒内绘图并经 say_media / look 无感桥接导出）");
  assert.match(dockerfile, /import sympy,\s*numpy,\s*PIL,\s*matplotlib/, "镜像构建必须自检 import sympy, numpy, PIL, matplotlib");
  assert.match(dockerfile, /fonts-wqy-zenhei/, "必须安装中文字体 fonts-wqy-zenhei（否则 matplotlib 中文图表渲染为方块）");
  assert.match(dockerfile, /\/app\/src\/sandbox\/server\.ts/, "入口必须运行 /app/src/sandbox/server.ts");
});

test("compose.yaml 满足 sandbox 强隔离不变量（internal 网络、只读根、最小 caps、零敏感挂载）", () => {
  const compose = readFileSync(`${ROOT}compose.yaml`, "utf8");

  // 1. 网络：定义 internal: true 的 sandbox-net
  assert.match(compose, /^\s{2}sandbox-net:\s*\n\s{4}internal:\s*true/m, "必须声明 internal: true 的 sandbox-net");

  // 2. 提取 sandbox 服务区块检查隔离项
  const sandboxIdx = compose.search(/^\s{2}sandbox:/m);
  assert.ok(sandboxIdx >= 0, "compose.yaml 必须声明 sandbox 服务");
  const afterSandbox = compose.slice(sandboxIdx);
  const nextTop = afterSandbox.slice(10).search(/^(?:networks:|\s{2}[a-z][a-z0-9_-]*:)/m);
  const sandboxBlock = nextTop >= 0 ? afterSandbox.slice(0, nextTop + 10) : afterSandbox;

  assert.match(sandboxBlock, /read_only:\s*true/, "sandbox 必须设置 read_only: true");
  assert.match(sandboxBlock, /cap_drop:\s*\n\s+-\s+ALL/, "sandbox 必须 cap_drop ALL");
  assert.match(sandboxBlock, /no-new-privileges:true/, "sandbox 必须禁用提权");
  assert.match(sandboxBlock, /pids_limit:\s*\d+/, "sandbox 必须设置 pids_limit");
  assert.match(sandboxBlock, /mem_limit:\s*768m/, "sandbox 必须设置 mem_limit: 768m");
  // /tmp tmpfs 扩到 256m：单会话工作区上限 32 MiB，需容纳多个并发会话的导入文件与绘图产物；
  // 显式 mode=0755：默认 1777 允许会话 UID 直接写 /tmp 根目录绕过工作区配额与 TTL（子进程 TMPDIR 已指向各自工作区）
  assert.match(
    sandboxBlock,
    /^\s*-\s+\/tmp:rw,noexec,nosuid,nodev,size=256m,mode=0755\s*$/m,
    "sandbox /tmp 必须为 noexec tmpfs（256m，mode=0755，选项不得增删）",
  );
  assert.match(
    sandboxBlock,
    /^\s*-\s+\/run\/sandbox:rw,exec,nosuid,nodev,size=4m,mode=0755\s*$/m,
    "sandbox /run/sandbox 必须为独立 tmpfs（exec 供白名单 wrapper 执行，size=4m，mode=0755，选项不得增删）",
  );
  assert.match(sandboxBlock, /\.\/config\/sandbox:\/etc\/sandbox:ro/, "仅只读挂载 ./config/sandbox");
  assert.match(sandboxBlock, /\.\/src\/sandbox:\/app\/src\/sandbox:ro/, "仅只读挂载 ./src/sandbox");
  assert.doesNotMatch(sandboxBlock, /ports:/, "sandbox 不得发布宿主机端口");
  assert.doesNotMatch(sandboxBlock, /\.:\s*\/app|\.:\/app/, "sandbox 严禁挂载仓库根目录");
  assert.doesNotMatch(sandboxBlock, /\.\/var:/, "sandbox 严禁挂载 ./var 数据目录");
  assert.doesNotMatch(sandboxBlock, /\.\/config:/, "sandbox 严禁挂载完整 ./config（防泄露 auth.json）");
  assert.doesNotMatch(sandboxBlock, /-\s+default\b/, "sandbox 只能接 sandbox-net，严禁接入 default 外网");

  // 3. fish 服务接入 sandbox-net、depends_on、SANDBOX_URL、NO_PROXY
  assert.match(compose, /SANDBOX_URL:\s*http:\/\/sandbox:8090/, "fish 必须注入 SANDBOX_URL");
  assert.match(compose, /depends_on:\s*(?:\n\s+-\s+\S+)*\n\s+-\s+sandbox\b/, "fish.depends_on 必须包含 sandbox");
  const noProxyLine = compose.split("\n").find((line) => line.includes("NO_PROXY:")) ?? "";
  assert.ok(noProxyLine.includes("sandbox"), `fish.NO_PROXY 必须包含 sandbox：${noProxyLine}`);
});

test("src/sandbox 服务端模块零第三方依赖、零跨目录 import", () => {
  const serverFiles = ["types.ts", "policy.ts", "workspace.ts", "fs-ops.ts", "runner.ts", "server.ts"];
  const importRe = /\bfrom\s+["']([^"']+)["']/g;
  for (const file of serverFiles) {
    const src = readFileSync(`${ROOT}src/sandbox/${file}`, "utf8");
    for (const m of src.matchAll(importRe)) {
      const spec = m[1]!;
      assert.ok(
        spec.startsWith("node:") || spec.startsWith("./"),
        `src/sandbox/${file} 禁止引入外部或跨目录依赖：${spec}`,
      );
    }
  }
});
