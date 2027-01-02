import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

test("Dockerfile.sandbox 非特权 501:501 并自检 landlock-exec，landlock-exec.c 强制 ABI>=6 与最小权限 fail-closed", () => {
  const dockerfile = readFileSync(`${ROOT}docker/Dockerfile.sandbox`, "utf8");
  assert.match(dockerfile, /landlock-exec\s+--probe/, "构建期必须执行 landlock-exec --probe 自检");
  assert.match(dockerfile, /^USER\s+501:501\s*$/m, "runtime 阶段必须以非特权 USER 501:501 运行");

  const cSrc = readFileSync(`${ROOT}docker/landlock-exec.c`, "utf8");
  assert.match(cSrc, /syscall\(\s*444\s*,\s*NULL\s*,\s*0\s*,\s*1\s*\)/, "必须查询 Landlock ABI 版本");
  assert.match(cSrc, /if\s*\(\s*abi\s*<\s*6\s*\)/, "必须强制 ABI >= 6 fail-closed");
  assert.match(cSrc, /LANDLOCK_SCOPE_SIGNAL|LL_SCOPE_SIGNAL/, "必须无条件隔离跨会话信号");
  assert.match(cSrc, /LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET|LL_SCOPE_ABSTRACT_UNIX_SOCKET/, "必须无条件隔离抽象 Unix 套接字");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_SYM/, "chatDir 与 execTmpDir 必须禁建符号链接");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_FIFO/, "chatDir 必须禁建 FIFO");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_SOCK/, "chatDir 必须禁建 Unix socket");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_CHAR/, "必须禁建 char 设备节点");
  assert.match(cSrc, /LL_ACCESS_FS_MAKE_BLOCK/, "必须禁建 block 设备节点");
  assert.match(cSrc, /PR_SET_NO_NEW_PRIVS/, "必须设置 PR_SET_NO_NEW_PRIVS");
  assert.match(cSrc, /exit\(126\)|return\s+126/, "Landlock 失败必须 fail-closed 返回 126");
});

test("compose.yaml 满足 sandbox 非特权 Landlock 隔离不变量（internal sandbox-net、501:501、只读、cap_drop ALL、零 cap_add、/tmp noexec）", () => {
  const compose = readFileSync(`${ROOT}compose.yaml`, "utf8");

  assert.match(compose, /^\s{2}sandbox-net:\s*\n\s{4}internal:\s*true/m, "必须声明 internal: true 的 sandbox-net");

  const sandboxIdx = compose.search(/^\s{2}sandbox:/m);
  assert.ok(sandboxIdx >= 0, "compose.yaml 必须声明 sandbox 服务");
  const afterSandbox = compose.slice(sandboxIdx);
  const nextTop = afterSandbox.slice(10).search(/^(?:networks:|\s{2}[a-z][a-z0-9_-]*:)/m);
  const sandboxBlock = nextTop >= 0 ? afterSandbox.slice(0, nextTop + 10) : afterSandbox;

  assert.match(sandboxBlock, /user:\s*"501:501"/, "sandbox 必须以 user: \"501:501\" 运行");
  assert.match(sandboxBlock, /read_only:\s*true/, "sandbox 必须设置 read_only: true");
  assert.match(sandboxBlock, /cap_drop:\s*\n\s+-\s+ALL/, "sandbox 必须 cap_drop ALL");
  assert.doesNotMatch(sandboxBlock, /cap_add:/, "sandbox 严禁任何 cap_add");
  assert.match(sandboxBlock, /no-new-privileges:true/, "sandbox 必须禁用提权");
  assert.match(sandboxBlock, /\/tmp:rw,noexec,nosuid,nodev/, "sandbox /tmp 必须为 noexec tmpfs");
  assert.doesNotMatch(sandboxBlock, /ports:/, "sandbox 不得发布宿主机端口");
  assert.doesNotMatch(sandboxBlock, /-\s+default\b/, "sandbox 只能接 sandbox-net，严禁接入 default 外网");
});
