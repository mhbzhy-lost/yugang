import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

test("docker/Dockerfile.sandbox 多阶段静态编译 landlock-exec、固定 digest、非特权 501:501 并内置 venv 自检", () => {
  const dockerfile = readFileSync(`${ROOT}docker/Dockerfile.sandbox`, "utf8");
  assert.match(dockerfile, /^FROM\s+node:26-slim@sha256:[0-9a-f]{64}/m, "基础镜像必须固定 @sha256 digest");
  assert.match(dockerfile, /gcc\s+-static\s+-O2\s+-Wall\s+-Werror/, "必须在 builder 阶段静态编译 landlock-exec.c");
  assert.match(dockerfile, /landlock-exec\.c/, "必须编译 docker/landlock-exec.c");
  assert.match(dockerfile, /\/usr\/local\/bin\/landlock-exec/, "必须拷贝 landlock-exec 至 /usr/local/bin/landlock-exec");
  assert.match(dockerfile, /landlock-exec\s+--probe/, "构建期必须执行 landlock-exec --probe 自检");
  assert.match(dockerfile, /^USER\s+501:501\s*$/m, "runtime 阶段必须以非特权 USER 501:501 运行");
  assert.match(dockerfile, /\/opt\/sandbox-venv/, "必须构建独立 /opt/sandbox-venv");
  assert.match(dockerfile, /sympy/, "必须安装 sympy");
  assert.match(dockerfile, /numpy/, "必须安装 numpy");
  assert.match(dockerfile, /pillow/, "必须安装 pillow（PIL，供沙盒内处理图片）");
  assert.match(dockerfile, /matplotlib/, "必须安装 matplotlib（供沙盒内绘图）");
  assert.match(dockerfile, /import sympy,\s*numpy,\s*PIL,\s*matplotlib/, "镜像构建必须自检 import sympy, numpy, PIL, matplotlib");
  assert.match(dockerfile, /fonts-wqy-zenhei/, "必须安装中文字体 fonts-wqy-zenhei（否则 matplotlib 中文图表渲染为方块）");
  assert.match(dockerfile, /\/app\/src\/sandbox\/server\.ts/, "入口必须运行 /app/src/sandbox/server.ts");
});

test("docker/landlock-exec.c 具备架构护栏、强制 ABI>=6 信号隔离、动态 binDir、禁止软链与特殊节点、字符设备最小授权与 --probe", () => {
  const cSrc = readFileSync(`${ROOT}docker/landlock-exec.c`, "utf8");
  assert.match(cSrc, /#if\s+!defined\(__x86_64__\)\s*&&\s*!defined\(__aarch64__\)/, "必须显式校验目标架构");
  assert.match(cSrc, /syscall\(\s*444\s*,\s*NULL\s*,\s*0\s*,\s*1\s*\)/, "必须查询 Landlock ABI 版本");
  assert.match(cSrc, /if\s*\(\s*abi\s*<\s*6\s*\)/, "必须强制 ABI >= 6 fail-closed");
  assert.match(cSrc, /LANDLOCK_SCOPE_SIGNAL|LL_SCOPE_SIGNAL/, "必须无条件隔离跨会话信号");
  assert.match(cSrc, /LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET|LL_SCOPE_ABSTRACT_UNIX_SOCKET/, "必须无条件隔离抽象 Unix 套接字");
  assert.match(cSrc, /<binDir>/, "usage 必须接收 <binDir> 参数");
  assert.doesNotMatch(cSrc, /"\/run\/sandbox\/bin"/, "不得在 ro_dirs 中硬编码 /run/sandbox/bin");
  assert.match(cSrc, /chat_access\s*=\s*handled_fs\s*&\s*~\(/, "chatDir 必须剥离危险创建权限");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_SYM/, "chatDir 与 execTmpDir 必须禁建符号链接");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_FIFO/, "chatDir 必须禁建 FIFO");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_SOCK/, "chatDir 必须禁建 Unix socket");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_CHAR/, "必须禁建 char 设备节点");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_BLOCK/, "必须禁建 block 设备节点");
  assert.match(cSrc, /tmp_access\s*=\s*handled_fs\s*&\s*~\(/, "execTmpDir 必须剥离危险创建权限");
  assert.match(cSrc, /PR_SET_NO_NEW_PRIVS/, "必须设置 PR_SET_NO_NEW_PRIVS");
  assert.match(cSrc, /--probe/, "必须支持 --probe");
  assert.match(cSrc, /\/dev\/null/, "必须授权 /dev/null");
  assert.match(cSrc, /exit\(126\)|return\s+126/, "Landlock 失败必须 fail-closed 返回 126");
});

test("compose.yaml 满足 sandbox 非特权 Landlock 隔离不变量（user 501:501、cap_drop ALL、零 cap_add、挂 ./var/sandbox）", () => {
  const compose = readFileSync(`${ROOT}compose.yaml`, "utf8");

  // 1. 网络：定义 internal: true 的 sandbox-net
  assert.match(compose, /^\s{2}sandbox-net:\s*\n\s{4}internal:\s*true/m, "必须声明 internal: true 的 sandbox-net");

  // 2. 提取 sandbox 服务区块检查隔离项
  const sandboxIdx = compose.search(/^\s{2}sandbox:/m);
  assert.ok(sandboxIdx >= 0, "compose.yaml 必须声明 sandbox 服务");
  const afterSandbox = compose.slice(sandboxIdx);
  const nextTop = afterSandbox.slice(10).search(/^(?:networks:|\s{2}[a-z][a-z0-9_-]*:)/m);
  const sandboxBlock = nextTop >= 0 ? afterSandbox.slice(0, nextTop + 10) : afterSandbox;

  assert.match(sandboxBlock, /user:\s*"501:501"/, "sandbox 必须以 user: \"501:501\" 运行");
  assert.match(sandboxBlock, /read_only:\s*true/, "sandbox 必须设置 read_only: true");
  assert.match(sandboxBlock, /cap_drop:\s*\n\s+-\s+ALL/, "sandbox 必须 cap_drop ALL");
  assert.doesNotMatch(sandboxBlock, /cap_add:/, "sandbox 严禁任何 cap_add（Landlock 不需要 SETUID/SETGID/CHOWN/FOWNER/DAC_OVERRIDE）");
  assert.match(sandboxBlock, /no-new-privileges:true/, "sandbox 必须禁用提权");
  assert.match(sandboxBlock, /pids_limit:\s*\d+/, "sandbox 必须设置 pids_limit");
  assert.match(sandboxBlock, /mem_limit:\s*768m/, "sandbox 必须设置 mem_limit: 768m");
  assert.match(sandboxBlock, /SANDBOX_WORK_ROOT:\s*\/sandbox/, "sandbox 工作根必须指向 /sandbox");
  assert.match(
    sandboxBlock,
    /^\s*-\s+\/tmp:rw,noexec,nosuid,nodev,size=256m,uid=501,gid=501,mode=0700\s*$/m,
    "sandbox /tmp 必须为 uid=501,gid=501,mode=0700 的 noexec tmpfs",
  );
  assert.match(
    sandboxBlock,
    /^\s*-\s+\/run\/sandbox:rw,exec,nosuid,nodev,size=4m,uid=501,gid=501,mode=0755\s*$/m,
    "sandbox /run/sandbox 必须为 uid=501,gid=501,mode=0755 的独立 exec tmpfs",
  );
  assert.match(sandboxBlock, /\.\/var\/sandbox:\/sandbox/, "sandbox 必须共享绑定挂载 ./var/sandbox:/sandbox");
  assert.match(sandboxBlock, /\.\/config\/sandbox:\/etc\/sandbox:ro/, "仅只读挂载 ./config/sandbox");
  assert.match(sandboxBlock, /\.\/src\/sandbox:\/app\/src\/sandbox:ro/, "仅只读挂载 ./src/sandbox");
  assert.doesNotMatch(sandboxBlock, /ports:/, "sandbox 不得发布宿主机端口");
  assert.doesNotMatch(sandboxBlock, /\.:\s*\/app|\.:\/app/, "sandbox 严禁挂载仓库根目录");
  assert.doesNotMatch(sandboxBlock, /\.\/var:\/data|\.\/var:\/var/, "sandbox 严禁挂载完整 ./var 数据目录");
  assert.doesNotMatch(sandboxBlock, /\.\/var\/media:/, "sandbox 严禁挂载 ./var/media");
  assert.doesNotMatch(sandboxBlock, /\.\/var\/inbound-video:/, "sandbox 严禁挂载 ./var/inbound-video");
  assert.doesNotMatch(sandboxBlock, /\.\/var\/browser-profiles:/, "sandbox 严禁挂载 ./var/browser-profiles");
  assert.doesNotMatch(sandboxBlock, /\.\/var\/cliproxyapi:/, "sandbox 严禁挂载 ./var/cliproxyapi");
  assert.doesNotMatch(sandboxBlock, /\.\/var\/wechat:/, "sandbox 严禁挂载 ./var/wechat");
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
