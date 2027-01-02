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

test("compose.yaml 满足 sandbox 非特权 Landlock 隔离不变量（internal sandbox-net、501:501、只读、cap_drop ALL、零 cap_add、/tmp noexec）", () => {
  const compose = readFileSync(`${ROOT}compose.yaml`, "utf8");

  const networksBlock = extractTopLevelBlock(compose, "networks");
  assert.ok(networksBlock, "compose.yaml 必须声明顶层 networks 块");
  assert.match(networksBlock, /^ {2}sandbox-net:[ \t]*\n {4}internal:\s*true/m, "必须声明 internal: true 的 sandbox-net");

  const sandboxBlock = extractServiceBlock(compose, "sandbox");
  assert.ok(sandboxBlock, "compose.yaml 必须声明 sandbox 服务");

  assert.match(sandboxBlock, /user:\s*"501:501"/, "sandbox 必须以 user: \"501:501\" 运行");
  assert.match(sandboxBlock, /read_only:\s*true/, "sandbox 必须设置 read_only: true");
  assert.match(sandboxBlock, /cap_drop:\s*\n\s+-\s+ALL/, "sandbox 必须 cap_drop ALL");
  assert.doesNotMatch(sandboxBlock, /cap_add:/, "sandbox 严禁任何 cap_add");
  assert.match(sandboxBlock, /no-new-privileges:true/, "sandbox 必须禁用提权");
  assert.match(sandboxBlock, /\/tmp:rw,noexec,nosuid,nodev/, "sandbox /tmp 必须为 noexec tmpfs");
  assert.doesNotMatch(sandboxBlock, /ports:/, "sandbox 不得发布宿主机端口");
  assert.doesNotMatch(sandboxBlock, /network_mode:/, "sandbox 不得使用 network_mode");
  assert.deepEqual(extractSubBlockLines(sandboxBlock, "networks"), ["- sandbox-net"], "sandbox 只能接 sandbox-net");
  for (const [pattern, label] of [
    [/\.\/?:\/app\b/, ".:/app"],
    [/\.\/var:\/data\b/, "./var:/data"],
    [/\.\/config(?!\/sandbox\b)/, "./config"],
    [/\.env\b/, ".env"],
    [/fish\.db\b/, "fish.db"],
  ] as const) {
    assert.doesNotMatch(sandboxBlock, pattern, `sandbox 严禁挂载 ${label}`);
  }

  const fishBlock = extractServiceBlock(compose, "fish");
  assert.ok(fishBlock, "compose.yaml 必须能切出 fish 服务块");
  const noProxyLine = fishBlock.split("\n").find((line) => line.includes("NO_PROXY:")) ?? "";
  assert.ok(noProxyLine.includes("sandbox"), `fish.NO_PROXY 必须包含 sandbox：${noProxyLine}`);
});
