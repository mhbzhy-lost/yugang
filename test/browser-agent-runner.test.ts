/**
 * agent-browser@0.45.1 引擎适配器 + 薄壳 HTTP server 契约。
 *
 * 全部经注入的 execCli stub 断言真实 CLI 调用序列与参数，不依赖 Chrome 与网络。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  ALLOWED_ACTIONS,
  CLI_MAX_BUFFER_BYTES,
  CLI_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  MAX_CAPTURE_BYTES,
  MAX_SCREENSHOT_BYTES,
  assertSafePositional,
  buildAgentBrowserArgs,
  buildAgentBrowserEnv,
  createAgentBrowserRunner,
  normalizeRef,
  parseAgentBrowserJson,
} from "../browser-server/agent-browser-runner.mjs";
import { createBrowserServer, cleanupStaleSingletonLocks } from "../browser-server/server.mjs";

interface CliCall {
  file: string;
  args: string[];
  opts: { timeout?: number; maxBuffer?: number; signal?: AbortSignal; env?: Record<string, string> };
}

interface CliStub {
  calls: CliCall[];
  /** 仅返回命令词（去掉全局 flag），便于断言调用序列 */
  commands: () => string[];
  execCli: (file: string, args: string[], opts: CliCall["opts"]) => Promise<{ stdout: string; stderr: string }>;
}

const BASE = [
  "--session",
  "default",
  "--profile",
  "/p",
  "--proxy",
  "http://127.0.0.1:1",
  "--download-path",
  "/run/no-downloads",
  "--content-boundaries",
  "--args",
  "--no-sandbox",
];

/** 去掉全局 flag，仅保留命令词：从 `--json` 之后开始 */
function commandOf(args: string[]): string[] {
  const i = args.indexOf("--json");
  return i >= 0 ? args.slice(i + 1) : args;
}

/**
 * 行为级复刻 agent-browser 0.45.1 `cli/src/flags.rs:163-192` 的 `split_launch_args` + `push_launch_arg`：
 *   • `\n` / `\r` 无条件结束当前参数；
 *   • `,` 仅在其后（可跟空格 / 制表符）紧跟 `--` 时才结束当前参数，否则逗号属于参数值本身；
 *   • 每个参数首尾的 `,` 与空白被裁掉，空参数丢弃。
 * `--args` 的值只有经这套规则切分后才逐个送入 Chromium argv，所以「一条 flag = 一个 argv」必须按它断言。
 */
function splitLaunchArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  const push = () => {
    const arg = current.replace(/^[,\s]+|[,\s]+$/gu, "");
    if (arg.length > 0) args.push(arg);
    current = "";
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    let endsArg = ch === "\n" || ch === "\r";
    if (ch === ",") {
      let j = i + 1;
      while (input[j] === " " || input[j] === "\t") j++;
      endsArg = input[j] === "-" && input[j + 1] === "-";
    }
    if (endsArg) push();
    else current += ch;
  }
  push();
  return args;
}

function makeCliStub(
  handler: (cmd: string[], call: CliCall) => unknown,
  options: { launched?: boolean } = {},
): CliStub {
  const calls: CliCall[] = [];
  const lifecycle = { launched: options.launched ?? false };
  const execCli = async (file: string, args: string[], opts: CliCall["opts"]) => {
    calls.push({ file, args, opts });
    if (file === "pkill") return { stdout: "", stderr: "" };
    const cmd = commandOf(args);
    const out = handler(cmd, calls[calls.length - 1]);
    if (out instanceof Error) throw out;
    if (typeof out === "string") return { stdout: out, stderr: "" };
    return { stdout: JSON.stringify({ data: { ...out, lifecycle }, error: null, success: true }), stderr: "" };
  };
  return { calls, execCli, commands: () => calls.filter((c) => c.file !== "pkill").map((c) => commandOf(c.args).join(" ")) };
}

const SNAPSHOT_PAGE = {
  snapshot: '- link "Learn more" [ref=e1]',
  refs: { e1: { name: "Learn more", role: "link" } },
  origin: "https://example.com/",
};
const PAGE_HANDLER = (cmd: string[]) => {
  const [c0, c1] = cmd;
  if (c0 === "open") return { url: "https://example.com/", title: "Example Domain" };
  if (c0 === "get" && c1 === "url") return { url: "https://example.com/" };
  if (c0 === "get" && c1 === "title") return { title: "Example Domain" };
  if (c0 === "snapshot") return SNAPSHOT_PAGE;
  if (c0 === "close") return { closed: true };
  // 0.45.1 真实语法：`state load <path>`（动词在前、路径在后）；顺序写反的真实 CLI 会回 Unknown subcommand exit 1
  if (c0 === "state" && c1 === "load" && typeof cmd[2] === "string" && cmd[2]) return { loaded: true };
  throw new Error(`unexpected cli command: ${cmd.join(" ")}`);
};

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "yg-ab-runner-"));
}

test("ALLOWED_ACTIONS 暴露 10 个白名单动作（含 screenshot），不含 download/upload/eval/select/back/press", () => {
  assert.deepEqual([...ALLOWED_ACTIONS], [
    "navigate",
    "click",
    "type",
    "scroll",
    "wait",
    "tabs",
    "switch_tab",
    "snapshot",
    "read",
    "screenshot",
  ]);
  for (const banned of ["download", "upload", "eval", "select", "back", "press"]) {
    assert.ok(!ALLOWED_ACTIONS.includes(banned as never), `不得暴露 ${banned}`);
  }
});

test("normalizeRef 统一补 @ 前缀并拒绝非法标识", () => {
  assert.equal(normalizeRef("e12"), "@e12");
  assert.equal(normalizeRef("@e12"), "@e12");
  assert.equal(normalizeRef("  e3  "), "@e3");
  assert.equal(normalizeRef(undefined), undefined);
  assert.equal(normalizeRef(""), undefined);
  assert.equal(normalizeRef("   "), undefined);
  for (const bad of ["e 1", "a/b", "-1", "x".repeat(33), 42 as unknown as string]) {
    assert.throws(() => normalizeRef(bad), /ref/, `应拒绝 ${String(bad)}`);
  }
});

test("buildAgentBrowserArgs 强制包含代理 / profile / 禁下载目录 / 内容边界与安全 Chromium 参数", () => {
  const args = buildAgentBrowserArgs({
    profileDir: "/profiles/default",
    proxyUrl: "http://127.0.0.1:8899",
    downloadDir: "/run/no-downloads",
  });
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(value("--session"), "default");
  assert.equal(value("--profile"), "/profiles/default");
  assert.equal(value("--proxy"), "http://127.0.0.1:8899");
  assert.equal(value("--download-path"), "/run/no-downloads");
  assert.ok(args.includes("--content-boundaries"));
  // 不能用 launch.split(",") 断言：`--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1` 自身含逗号，
  // 必须按 agent-browser 真实切分规则（splitLaunchArgs）验证每条 flag 各为单个完整 argv
  const launchArgs = splitLaunchArgs(value("--args"));
  for (const required of [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--proxy-bypass-list=<-loopback>",
    "--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-webrtc",
    "--disable-background-networking",
  ]) {
    assert.ok(launchArgs.includes(required), `--args 切分后必须含单个完整 argv：${required}`);
  }
  assert.ok(!value("--args").includes("<-local>"), "不得加入 Chromium 会静默丢弃的无效 <-local>");
  assert.ok(!args.includes("--executable-path"), "executablePath 只经 env 透传");
  assert.ok(!args.includes("--allowed-domains"), "不得使用与 profile/state 互斥的 --allowed-domains");
});

test("splitLaunchArgs 行为复刻自检：仅在换行处、或逗号后（可跟空白）紧跟 -- 处切分，值内逗号保留为同一 argv", () => {
  assert.deepEqual(splitLaunchArgs("--a,--b"), ["--a", "--b"]);
  assert.deepEqual(splitLaunchArgs("--a, --b"), ["--a", "--b"]);
  assert.deepEqual(splitLaunchArgs("--a,\t  --b"), ["--a", "--b"]);
  assert.deepEqual(splitLaunchArgs("--a\n--b\r\n--c"), ["--a", "--b", "--c"]);
  assert.deepEqual(splitLaunchArgs("  ,  --a  ,  "), ["--a"]);
  assert.deepEqual(splitLaunchArgs(""), []);
  // 逗号后不是 `--` → 逗号属于参数值：这是 `EXCLUDE 127.0.0.1` 不被拆散的前提
  assert.deepEqual(splitLaunchArgs("--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1"), [
    "--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1",
  ]);
  assert.deepEqual(splitLaunchArgs("--proxy-bypass-list=<-loopback>,--x=1"), ["--proxy-bypass-list=<-loopback>", "--x=1"]);
  // 单个 `-` 不触发切分；`---` 也以 `--` 开头故切分
  assert.deepEqual(splitLaunchArgs("-x,-y"), ["-x,-y"]);
  assert.deepEqual(splitLaunchArgs("--a,---b"), ["--a", "---b"]);
  assert.deepEqual(splitLaunchArgs("--a,--"), ["--a", "--"]);
  // 与 runner 实际 launchArgs 交叉验证：两条纵深 flag 各为单个 argv，且 `--proxy-bypass-list=<-loopback>` 不被改写
  const launch = buildAgentBrowserArgs({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1" });
  const argv = splitLaunchArgs(launch[launch.indexOf("--args") + 1]!);
  assert.equal(argv.filter((a) => a.startsWith("--host-resolver-rules=")).length, 1);
  assert.equal(argv.filter((a) => a.startsWith("--proxy-bypass-list=")).length, 1);
  assert.ok(argv.includes("--proxy-bypass-list=<-loopback>"));
  assert.ok(!argv.some((a) => a.includes("<-local>")));
});

test("docker/Dockerfile.browser 构建期冒烟 --args 与 buildAgentBrowserArgs 的 launchArgs 逐字节一致（S7 同步）", () => {
  const dockerfile = readFileSync(new URL("../docker/Dockerfile.browser", import.meta.url), "utf8");
  const m = /--args\s+'([^']+)'/u.exec(dockerfile);
  assert.ok(m, "Dockerfile.browser 冒烟必须含 --args '<launchArgs>'");
  const args = buildAgentBrowserArgs({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1" });
  assert.equal(m[1], args[args.indexOf("--args") + 1]);
  assert.ok(!dockerfile.includes("<-local>"), "冒烟串不得含无效 <-local>");
});

test("assertSafePositional：trim 后以 - 开头（含前后空白）或含控制字符一律拒绝，合法选择器与文本原样返回", () => {
  assert.equal(assertSafePositional("#q", "selector"), "#q");
  assert.equal(assertSafePositional("  #q  ", "selector"), "  #q  ");
  assert.equal(assertSafePositional("input[name=q] > span", "selector"), "input[name=q] > span");
  assert.equal(assertSafePositional("hello world", "text"), "hello world");
  assert.equal(assertSafePositional("line1\nline2\ttab\rcr", "text", { kind: "text" }), "line1\nline2\ttab\rcr");
  for (const bad of ["-x", "--proxy=http://127.0.0.1:8080", "  -x", "\t--args=foo", "-- ", " -", "-\n", "-100"]) {
    assert.throws(() => assertSafePositional(bad, "selector"), /selector.*-/u, `应拒绝 ${JSON.stringify(bad)}`);
    assert.throws(() => assertSafePositional(bad, "text", { kind: "text" }), /text.*-/u, `text 也应拒绝 ${JSON.stringify(bad)}`);
  }
  for (const bad of ["#q\u0000", "#q\n", "#\u001b[31m", "#\u007f", "#q\u000b"]) {
    assert.throws(() => assertSafePositional(bad, "selector"), /selector.*控制字符/u, `应拒绝 ${JSON.stringify(bad)}`);
  }
  for (const bad of ["ok\u0000", "ok\u001b[31m", "ok\u007f"]) {
    assert.throws(() => assertSafePositional(bad, "text", { kind: "text" }), /text.*控制字符/u, `text 也应拒绝 ${JSON.stringify(bad)}`);
  }
  assert.throws(() => assertSafePositional(42, "selector"), /selector.*字符串/u);
  assert.throws(() => assertSafePositional("#q\n", "selector", { kind: "unknown" }), /kind/u);
});

test("buildAgentBrowserArgs 缺 profileDir / proxyUrl 直接抛错（fail closed）", () => {
  assert.throws(() => buildAgentBrowserArgs({ profileDir: "", proxyUrl: "http://x" }), /profile/);
  assert.throws(() => buildAgentBrowserArgs({ profileDir: "/p", proxyUrl: "" }), /proxy/);
  assert.throws(() => buildAgentBrowserArgs({ profileDir: "/p", proxyUrl: "socks5://x" }), /proxy/);
});

test("buildAgentBrowserEnv 经 AGENT_BROWSER_EXECUTABLE_PATH 透传可执行路径", () => {
  const env = buildAgentBrowserEnv("/usr/bin/chromium", { PATH: "/bin", HOME: "/tmp" });
  assert.equal(env.AGENT_BROWSER_EXECUTABLE_PATH, "/usr/bin/chromium");
  assert.equal(env.PATH, "/bin");
  assert.equal(env.HOME, "/tmp");
  assert.equal(buildAgentBrowserEnv(undefined, {}).AGENT_BROWSER_EXECUTABLE_PATH, undefined);
});

test("parseAgentBrowserJson 解析 --json 输出并把 success=false / 非 JSON 转为错误", () => {
  assert.deepEqual(parseAgentBrowserJson('{"data":{"url":"https://a/"},"error":null,"success":true}'), {
    url: "https://a/",
  });
  assert.equal(parseAgentBrowserJson('{"data":"plain","error":null,"success":true}'), "plain");
  assert.throws(() => parseAgentBrowserJson('{"data":null,"error":"Unknown ref: e1","success":false}'), /Unknown ref: e1/);
  assert.throws(() => parseAgentBrowserJson("not json at all"), /not json at all/);
});

test("navigate：open → get url 复核 → get title → snapshot，返回单轨 content + contentKind", async () => {
  const stub = makeCliStub(PAGE_HANDLER);
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  const res = await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 0, params: { url: "https://example.com" } });
  assert.equal(res.ok, true);
  assert.equal(res.finalUrl, "https://example.com/");
  assert.equal(res.title, "Example Domain");
  assert.equal(res.contentKind, "snapshot");
  assert.match(res.content ?? "", /ref=e1/);
  assert.equal(res.requestUrl, "https://example.com");
  assert.deepEqual(stub.commands(), ["open https://example.com", "get url", "get title", "snapshot -i -c"]);
  for (const call of stub.calls) {
    assert.equal(call.opts.timeout, CLI_TIMEOUT_MS);
    assert.equal(call.opts.maxBuffer, CLI_MAX_BUFFER_BYTES);
    assert.ok(call.args.includes("--proxy"), "每次调用都带完整代理参数");
  }
});

test("非 navigate 动作后同样复核 finalUrl；动作后落到内网 URL 直接判失败", async () => {
  const stub = makeCliStub((cmd) => {
    if (cmd[0] === "get" && cmd[1] === "url") return { url: "http://169.254.169.254/latest/meta-data/" };
    if (cmd[0] === "scroll") return { scrolled: true, x: 0, y: 300 };
    if (cmd[0] === "snapshot") return SNAPSHOT_PAGE;
    throw new Error(`unexpected ${cmd.join(" ")}`);
  });
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  const res = await runner.executeAction({ runId: "run-aaaa", action: "scroll", step: 1, params: { direction: "down", amount: 300 } });
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /finalUrl|内网|非法/);
});

test("click / type 的 ref 经 normalizeRef 补 @；type 无 text 仅传 key 走页面级 press；两者皆缺则报错", async () => {
  const stub = makeCliStub((cmd) => {
    if (cmd[0] === "fill") return { filled: true };
    if (cmd[0] === "press") return { pressed: true };
    if (cmd[0] === "get" && cmd[1] === "url") return { url: "https://example.com/" };
    if (cmd[0] === "get" && cmd[1] === "title") return { title: "Example Domain" };
    if (cmd[0] === "snapshot") return SNAPSHOT_PAGE;
    throw new Error(`unexpected ${cmd.join(" ")}`);
  });
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  await runner.executeAction({ runId: "run-aaaa", action: "click", step: 0, params: { ref: "e1" } });
  await runner.executeAction({ runId: "run-aaaa", action: "type", step: 1, params: { ref: "e2", text: "hello", submit: true } });
  await runner.executeAction({ runId: "run-aaaa", action: "type", step: 2, params: { selector: "#q", text: "world", key: "Escape" } });
  await runner.executeAction({ runId: "run-aaaa", action: "type", step: 3, params: { key: "PageDown" } });
  const cmds = stub.commands().filter((c) => !/^(get (url|title)|snapshot)/.test(c));
  // fill 的 text 恒置于 `--` 之后：0.45.1 的 try_parse_flags / clean_args 均在首个 `--` 停止扫描全局 flag
  assert.deepEqual(cmds, ["click @e1", "fill @e2 -- hello", "press Enter", "fill #q -- world", "press Escape", "press PageDown"]);
  const res = await runner.executeAction({ runId: "run-aaaa", action: "type", step: 4, params: { ref: "e2" } });
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /text|key/);
});

test("click / type / wait 的 selector、text、key（含前后空白）以 - 开头或含控制字符均在触碰 CLI 前硬拒；合法 fill 的 text 恒为 `--` 之后的单个 argv", async () => {
  const stub = makeCliStub((cmd) => {
    if (cmd[0] === "fill") return { filled: true };
    if (cmd[0] === "press") return { pressed: true };
    if (cmd[0] === "click") return { clicked: true };
    if (cmd[0] === "wait") return { state: "load" };
    if (cmd[0] === "get" && cmd[1] === "url") return { url: "https://example.com/" };
    if (cmd[0] === "get" && cmd[1] === "title") return { title: "Example Domain" };
    if (cmd[0] === "snapshot") return SNAPSHOT_PAGE;
    throw new Error(`unexpected ${cmd.join(" ")}`);
  });
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  const step = (action: string, params: Record<string, unknown>) =>
    runner.executeAction({ runId: "run-aaaa", action, step: 0, params });

  // 参数注入：agent-browser 的 try_parse_flags / clean_args 会从 argv 任意位置剥离 --proxy / --args 等全局 flag，
  // 位置参数一旦以 - 开头就会被当作 flag 覆盖前置安全参数，因此一律在请求前校验阶段拒绝
  const rejected: Array<[string, Record<string, unknown>, RegExp]> = [
    ["click", { selector: "--proxy=http://127.0.0.1:8080" }, /selector/],
    ["click", { selector: "  -x" }, /selector/],
    ["click", { selector: "\t--args=--no-sandbox" }, /selector/],
    ["click", { selector: "#q\u0000" }, /selector/],
    ["click", { selector: "--" }, /selector/],
    ["type", { selector: "--proxy=socks5://evil:1080", text: "hi" }, /selector/],
    ["type", { selector: " -x", text: "hi" }, /selector/],
    ["type", { ref: "e1", text: "--args=foo" }, /text/],
    ["type", { ref: "e1", text: "  -x" }, /text/],
    ["type", { ref: "e1", text: "-100" }, /text/],
    ["type", { ref: "e1", text: "ok\u0000" }, /text/],
    ["type", { key: "--proxy" }, /key/],
    ["type", { key: "-x" }, /key/],
    ["type", { ref: "e1", text: "ok", key: "--args" }, /key/],
    ["wait", { selector: "--load", ms: 1000 }, /selector/],
    ["wait", { selector: " -f" }, /selector/],
    ["wait", { selector: "--timeout=1" }, /selector/],
  ];
  for (const [action, params, pattern] of rejected) {
    const res = await step(action, params);
    assert.equal(res.ok, false, `${action} ${JSON.stringify(params)} 应被拒绝`);
    assert.match(res.error ?? "", pattern);
  }
  // 前导 `-` 的普通文本（如 -100）采用显式拒绝约定：模型改写后重试；`--` 分隔是纵深，保证即便日后放宽也不会成为 flag
  assert.match((await step("type", { ref: "e1", text: "-100" })).error ?? "", /text.*-/u);
  assert.equal(stub.calls.length, 0, "参数注入必须在触碰 CLI 之前拒绝");

  // 合法请求照常执行
  assert.equal((await step("type", { ref: "e2", text: "hello world" })).ok, true);
  assert.equal((await step("type", { selector: "#q", text: "a,b --not-a-flag", submit: true })).ok, true);
  assert.equal((await step("type", { selector: "#q", text: "line1\nline2" })).ok, true);
  assert.equal((await step("type", { selector: "  #q  ", text: "trimmed selector" })).ok, true);
  assert.equal((await step("type", { key: "PageDown" })).ok, true);
  assert.equal((await step("wait", { selector: "#ok", ms: 1500 })).ok, true);
  assert.equal((await step("click", { selector: "#btn" })).ok, true);
  const cmds = stub.commands().filter((c) => !/^(get (url|title)|snapshot)/.test(c));
  assert.deepEqual(cmds, [
    "fill @e2 -- hello world",
    "fill #q -- a,b --not-a-flag",
    "press Enter",
    "fill #q -- line1\nline2",
    "fill #q -- trimmed selector",
    "press PageDown",
    "wait #ok --timeout 1500",
    "click #btn",
  ]);
  // argv 层：`--` 紧跟 selector 之后，text 是 `--` 之后的单个 argv（不经 shell，不存在再切分）
  const fills = stub.calls.map((c) => commandOf(c.args)).filter((c) => c[0] === "fill");
  assert.deepEqual(
    fills.map((c) => c.slice(1)),
    [
      ["@e2", "--", "hello world"],
      ["#q", "--", "a,b --not-a-flag"],
      ["#q", "--", "line1\nline2"],
      ["#q", "--", "trimmed selector"],
    ],
  );
});

test("白名单外动作一律拒绝且不触碰 CLI", async () => {
  const stub = makeCliStub(PAGE_HANDLER);
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  for (const action of ["download", "upload", "eval", "select", "back", "press", "reload", "__proto__"]) {
    const res = await runner.executeAction({ runId: "run-aaaa", action, step: 0, params: {} });
    assert.equal(res.ok, false, `${action} 应被拒绝`);
    assert.match(res.error ?? "", /不支持|动作/);
  }
  assert.equal(stub.calls.length, 0);
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("screenshot：视口 / --full / @ref 与 selector 三种 CLI 组装，并校验 PNG 与清理临时目录", async () => {
  const seenOutPaths: string[] = [];
  const stub = makeCliStub((cmd) => {
    if (cmd[0] === "get" && cmd[1] === "url") return { url: "https://example.com/page" };
    if (cmd[0] === "get" && cmd[1] === "title") return { title: "Shot Page" };
    if (cmd[0] === "screenshot") {
      const outPath = cmd[cmd.length - 1]!;
      seenOutPaths.push(outPath);
      writeFileSync(outPath, TINY_PNG);
      return { path: outPath };
    }
    throw new Error(`unexpected cli command: ${cmd.join(" ")}`);
  });
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });

  // 1. 视口截图
  const r1 = await runner.executeAction({ runId: "run-shot", action: "screenshot", step: 1, params: {} });
  assert.equal(r1.ok, true);
  assert.equal(r1.contentKind, "screenshot");
  assert.equal(r1.mimeType, "image/png");
  assert.equal(r1.imageBytes, TINY_PNG.byteLength);
  assert.equal(r1.imageBase64, TINY_PNG.toString("base64"));
  assert.equal(existsSync(seenOutPaths[0]!), false, "screenshot 临时文件必须在 finally 清理");

  // 2. 整页截图 --full
  const r2 = await runner.executeAction({ runId: "run-shot", action: "screenshot", step: 2, params: { full: true } });
  assert.equal(r2.ok, true);
  assert.ok(stub.commands().some((c) => c.startsWith("screenshot --full ")));

  // 3. @ref 截图
  const r3 = await runner.executeAction({ runId: "run-shot", action: "screenshot", step: 3, params: { ref: "e7" } });
  assert.equal(r3.ok, true);
  assert.ok(stub.commands().some((c) => c.startsWith("screenshot @e7 ")));

  // 4. CSS selector 截图
  const r4 = await runner.executeAction({ runId: "run-shot", action: "screenshot", step: 4, params: { selector: "#card" } });
  assert.equal(r4.ok, true);
  assert.ok(stub.commands().some((c) => c.startsWith("screenshot #card ")));

  for (const p of seenOutPaths) {
    assert.equal(existsSync(p), false, `临时文件未清理: ${p}`);
  }
});

test("screenshot：参数注入、full+ref 混传 pre-CLI 被拒且不重置 sessionAlive；非公网 URL、超 8 MiB、假 PNG 均被拦", async () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "storage-state.json"), JSON.stringify({ cookies: [], origins: [] }));
    let shotMode: "ok" | "huge" | "fake" | "badUrlAfter" = "ok";
    let urlNow = "https://example.com/";
    const seenOutPaths: string[] = [];
    const stub = makeCliStub((cmd) => {
      if (cmd[0] === "state" && cmd[1] === "load") return { loaded: true };
      if (cmd[0] === "get" && cmd[1] === "url") return { url: urlNow };
      if (cmd[0] === "get" && cmd[1] === "title") return { title: "T" };
      if (cmd[0] === "snapshot") return SNAPSHOT_PAGE;
      if (cmd[0] === "screenshot") {
        const outPath = cmd[cmd.length - 1]!;
        seenOutPaths.push(outPath);
        if (shotMode === "huge") {
          writeFileSync(outPath, Buffer.alloc(MAX_SCREENSHOT_BYTES + 1));
        } else if (shotMode === "fake") {
          writeFileSync(outPath, Buffer.from("not-a-png-file"));
        } else {
          writeFileSync(outPath, TINY_PNG);
        }
        if (shotMode === "badUrlAfter") {
          urlNow = "http://127.0.0.1/internal";
        }
        return { path: outPath };
      }
      throw new Error(`unexpected cli command: ${cmd.join(" ")}`);
    });
    const runner = createAgentBrowserRunner({
      profileDir: "/p",
      proxyUrl: "http://127.0.0.1:1",
      downloadDir: "/d",
      stateFilePath: join(dir, "storage-state.json"),
      execCli: stub.execCli,
    });

    // 热身建立 daemon
    assert.equal((await runner.executeAction({ runId: "run-s", action: "snapshot", step: 0, params: {} })).ok, true);
    const warmupCalls = stub.calls.length;

    // pre-CLI 拒绝：full+ref / full+selector / 前导 - selector
    for (const badParams of [
      { full: true, ref: "e1" },
      { full: true, selector: "#x" },
      { selector: "--proxy=http://evil" },
      { selector: "  -x" },
      { full: "yes" },
    ]) {
      const res = await runner.executeAction({ runId: "run-s", action: "screenshot", step: 1, params: badParams });
      assert.equal(res.ok, false, `应拒绝 ${JSON.stringify(badParams)}`);
    }
    assert.equal(stub.calls.length, warmupCalls, "pre-CLI 校验失败不得触碰 CLI");

    // 下一动作不得重跑 state load（sessionAlive 未被重置）
    stub.calls.length = 0;
    assert.equal((await runner.executeAction({ runId: "run-s", action: "snapshot", step: 2, params: {} })).ok, true);
    assert.equal(stub.commands()[0], "get url");

    // 执行前非公网 URL 拦截
    urlNow = "http://169.254.169.254/latest";
    const badBefore = await runner.executeAction({ runId: "run-s", action: "screenshot", step: 3, params: {} });
    assert.equal(badBefore.ok, false);
    assert.equal(seenOutPaths.length, 0, "执行前非公网 URL 不得调用 screenshot CLI");

    // 超 8 MiB 被拒且清理临时文件
    urlNow = "https://example.com/";
    shotMode = "huge";
    const tooBig = await runner.executeAction({ runId: "run-s", action: "screenshot", step: 4, params: {} });
    assert.equal(tooBig.ok, false);
    assert.match(tooBig.error ?? "", /大小|8|上限|size/i);
    assert.equal(existsSync(seenOutPaths[seenOutPaths.length - 1]!), false);

    // 假 PNG 被拒且清理临时文件
    shotMode = "fake";
    const fake = await runner.executeAction({ runId: "run-s", action: "screenshot", step: 5, params: {} });
    assert.equal(fake.ok, false);
    assert.match(fake.error ?? "", /PNG|格式|魔数/i);
    assert.equal(existsSync(seenOutPaths[seenOutPaths.length - 1]!), false);

    // 执行后重定向至内网 URL 被拒且清理临时文件
    shotMode = "badUrlAfter";
    const afterBad = await runner.executeAction({ runId: "run-s", action: "screenshot", step: 6, params: {} });
    assert.equal(afterBad.ok, false);
    assert.match(afterBad.error ?? "", /finalUrl|内网|非法/);
    assert.equal(existsSync(seenOutPaths[seenOutPaths.length - 1]!), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("非 http(s) 导航 URL 与 read 带 url 参数均在触碰 CLI 前拒绝", async () => {
  const stub = makeCliStub(PAGE_HANDLER);
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "ftp://x/", "http://127.0.0.1/x", "http://browser:8091/health", "ws://x"]) {
    const res = await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 0, params: { url } });
    assert.equal(res.ok, false, `${url} 应被拒绝`);
  }
  const read = await runner.executeAction({ runId: "run-aaaa", action: "read", step: 0, params: { url: "https://example.com" } });
  assert.equal(read.ok, false);
  assert.equal(stub.calls.length, 0);
});

test("read 只读活动标签页并落 markdown；tabs / switch_tab 经 tab list 映射位置到 t<N>", async () => {
  const tabs = [
    { active: false, tabId: "t1", title: "example.com", type: "page", url: "https://example.com/" },
    { active: true, tabId: "t2", title: "example.org", type: "page", url: "https://example.org/" },
  ];
  const stub = makeCliStub((cmd) => {
    if (cmd[0] === "read") return { content: "# Hello", contentType: "text/markdown", finalUrl: "https://example.org/", url: "https://example.org/", truncated: false };
    if (cmd[0] === "tab" && cmd[1] === "list") return { tabs };
    if (cmd[0] === "tab") return { tabId: "t1" };
    if (cmd[0] === "get" && cmd[1] === "url") return { url: "https://example.com/" };
    if (cmd[0] === "get" && cmd[1] === "title") return { title: "example.com" };
    if (cmd[0] === "snapshot") return SNAPSHOT_PAGE;
    throw new Error(`unexpected ${cmd.join(" ")}`);
  });
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  const read = await runner.executeAction({ runId: "run-aaaa", action: "read", step: 0, params: {} });
  assert.equal(read.ok, true);
  assert.equal(read.contentKind, "markdown");
  assert.equal(read.content, "# Hello");
  const listed = await runner.executeAction({ runId: "run-aaaa", action: "tabs", step: 1, params: {} });
  assert.equal(listed.ok, true);
  assert.deepEqual(
    listed.tabs?.map((t) => ({ index: t.index, tabId: t.tabId, active: t.active })),
    [
      { index: 0, tabId: "t1", active: false },
      { index: 1, tabId: "t2", active: true },
    ],
  );
  const switched = await runner.executeAction({ runId: "run-aaaa", action: "switch_tab", step: 2, params: { index: 0 } });
  assert.equal(switched.ok, true);
  assert.equal(switched.finalUrl, "https://example.com/");
  const seq = stub.commands();
  assert.ok(seq.includes("tab t1"), `应按 tabId 切换：${seq.join(" | ")}`);
  assert.equal(seq.filter((c) => c === "tab list").length, 2);
});

test("wait 映射 selector / ms / load 三种模式", async () => {
  const stub = makeCliStub((cmd) => {
    if (cmd[0] === "wait") return { state: "load" };
    if (cmd[0] === "get") return { url: "https://example.com/", title: "T" };
    if (cmd[0] === "snapshot") return SNAPSHOT_PAGE;
    throw new Error(`unexpected ${cmd.join(" ")}`);
  });
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  await runner.executeAction({ runId: "run-0000", action: "wait", step: 0, params: { selector: "#ok", ms: 1500 } });
  await runner.executeAction({ runId: "run-0000", action: "wait", step: 1, params: { ms: 800 } });
  await runner.executeAction({ runId: "run-0000", action: "wait", step: 2, params: { load: "domcontentloaded" } });
  await runner.executeAction({ runId: "run-0000", action: "wait", step: 3, params: {} });
  assert.deepEqual(stub.commands().filter((c) => c.startsWith("wait")), [
    "wait #ok --timeout 1500",
    "wait 800",
    "wait --load domcontentloaded",
    "wait --load load",
  ]);
});

test("超长 content 超过 MAX_CAPTURE_BYTES 截断并标记 truncated", async () => {
  const big = "x".repeat(MAX_CAPTURE_BYTES + 10);
  const stub = makeCliStub((cmd) => {
    if (cmd[0] === "snapshot") return { ...SNAPSHOT_PAGE, snapshot: big };
    if (cmd[0] === "get" && cmd[1] === "url") return { url: "https://example.com/" };
    if (cmd[0] === "get" && cmd[1] === "title") return { title: "T" };
    throw new Error(`unexpected ${cmd.join(" ")}`);
  });
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli: stub.execCli });
  const res = await runner.executeAction({ runId: "run-0000", action: "snapshot", step: 0, params: {} });
  assert.equal(res.truncated, true);
  assert.ok((res.content ?? "").length <= MAX_CAPTURE_BYTES);
});

test("runId 切换必先 closeSession()，新 daemon 若存在 storage-state.json 必带完整参数 state load", async () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "storage-state.json"), JSON.stringify({ cookies: [], origins: [] }));
    const stub = makeCliStub(PAGE_HANDLER);
    const runner = createAgentBrowserRunner({
      profileDir: "/p",
      proxyUrl: "http://127.0.0.1:1",
      downloadDir: "/d",
      stateFilePath: join(dir, "storage-state.json"),
      execCli: stub.execCli,
    });
    await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 0, params: { url: "https://example.com" } });
    assert.equal(stub.commands()[0], `state load ${join(dir, "storage-state.json")}`, "首个 daemon 启动必先 state load <path>（0.45.1 真实语法：动词在前）");
    const loadCall = stub.calls[0];
    for (const flag of ["--proxy", "--profile", "--download-path", "--content-boundaries", "--args"]) {
      assert.ok(loadCall.args.includes(flag), `state load 必带 ${flag}`);
    }
    stub.calls.length = 0;
    await runner.executeAction({ runId: "run-bbbb", action: "navigate", step: 0, params: { url: "https://example.org" } });
    assert.equal(stub.commands()[0], "close", "跨 runId 必先 close 清场");
    assert.equal(stub.commands()[1], `state load ${join(dir, "storage-state.json")}`);
    assert.equal(stub.commands()[2], "open https://example.org");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("无 storage-state.json 时新 daemon 跳过 state load，直接以完整参数执行首个动作", async () => {
  const stub = makeCliStub(PAGE_HANDLER);
  const runner = createAgentBrowserRunner({
    profileDir: "/p",
    proxyUrl: "http://127.0.0.1:1",
    downloadDir: "/d",
    stateFilePath: "/nonexistent/storage-state.json",
    execCli: stub.execCli,
  });
  await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 0, params: { url: "https://example.com" } });
  assert.equal(stub.commands().some((c) => c.startsWith("state ")), false);
  assert.equal(stub.commands()[0], "open https://example.com");
});

test("closeSession：close 5s 硬超时后 SIGKILL 兜底（pkill），并发调用串行合并，再释放", async () => {
  const calls: CliCall[] = [];
  let closeAttempts = 0;
  const execCli = async (file: string, args: string[], opts: CliCall["opts"]) => {
    calls.push({ file, args, opts });
    if (file === "pkill") return { stdout: "", stderr: "" };
    const cmd = commandOf(args);
    if (cmd[0] === "close") {
      closeAttempts++;
      throw new Error("close timed out");
    }
    return { stdout: JSON.stringify({ data: { ...PAGE_HANDLER(cmd), lifecycle: { launched: false } }, error: null, success: true }), stderr: "" };
  };
  const runner = createAgentBrowserRunner({ profileDir: "/p", proxyUrl: "http://127.0.0.1:1", downloadDir: "/d", execCli });
  await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 0, params: { url: "https://example.com" } });
  const before = calls.length;
  await Promise.all([runner.closeSession(), runner.closeSession(), runner.closeSession()]);
  assert.equal(closeAttempts, 1, "并发 closeSession 必须串行合并为一次 close");
  const tail = calls.slice(before);
  assert.equal(tail[0].opts.timeout, CLOSE_TIMEOUT_MS);
  assert.ok(tail.some((c) => c.file === "pkill" && c.args.includes("-KILL")), "close 失败必 pkill -KILL 兜底");
  // closeSession 之后再有动作 → 视作新 daemon
  calls.length = 0;
  await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 1, params: { url: "https://example.com" } });
  assert.equal(calls.some((c) => c.file === "pkill"), false);
});

test("execFile 超时 / CLI 报错：返回 ok:false 且把 daemon 标为需重建，下一次动作先 state load", async () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "storage-state.json"), JSON.stringify({ cookies: [], origins: [] }));
    let fail = true;
    const stub = makeCliStub((cmd) => {
      if (cmd[0] === "open" && fail) return new Error("Command timed out");
      return PAGE_HANDLER(cmd);
    });
    const runner = createAgentBrowserRunner({
      profileDir: "/p",
      proxyUrl: "http://127.0.0.1:1",
      downloadDir: "/d",
      stateFilePath: join(dir, "storage-state.json"),
      execCli: stub.execCli,
    });
    const res = await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 0, params: { url: "https://example.com" } });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /timed out/);
    fail = false;
    stub.calls.length = 0;
    const res2 = await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 1, params: { url: "https://example.com" } });
    assert.equal(res2.ok, true);
    assert.equal(stub.commands()[0], `state load ${join(dir, "storage-state.json")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("请求前校验失败（内网 URL / read 带 url / 缺 ref）不触碰 CLI，也不把 daemon 标为需重建：下一动作不重跑 state load", async () => {
  // 0.45.1 的 state load 会把活动标签页导航到 storage-state 的 origin 根路径；若参数校验失败也触发它，当前页会被冲掉
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "storage-state.json"), JSON.stringify({ cookies: [], origins: [] }));
    const stub = makeCliStub(PAGE_HANDLER);
    const runner = createAgentBrowserRunner({
      profileDir: "/p",
      proxyUrl: "http://127.0.0.1:1",
      downloadDir: "/d",
      stateFilePath: join(dir, "storage-state.json"),
      execCli: stub.execCli,
    });
    // 首个动作建立会话（state load + open）
    assert.equal((await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 0, params: { url: "https://example.com" } })).ok, true);
    const callsAfterWarmup = stub.calls.length;

    const rejected: Array<[string, Record<string, unknown>, RegExp]> = [
      ["navigate", { url: "http://127.0.0.1:9333/health" }, /被拒绝/],
      ["navigate", { url: "file:///etc/passwd" }, /被拒绝/],
      ["read", { url: "https://example.com" }, /不接受 url 参数/],
      ["click", {}, /需要 ref 或 selector/],
      ["type", { text: "x" }, /需要 ref 或 selector/],
      ["switch_tab", { index: -1 }, /非负整数 index/],
    ];
    for (const [action, params, pattern] of rejected) {
      const res = await runner.executeAction({ runId: "run-aaaa", action, step: 1, params });
      assert.equal(res.ok, false, `${action} 应被拒`);
      assert.match(res.error ?? "", pattern);
    }
    assert.equal(stub.calls.length, callsAfterWarmup, "请求前校验失败不得触碰 CLI");

    // 下一动作直接执行，不得重跑 state load（否则当前页被导航到登录站根路径）
    stub.calls.length = 0;
    const next = await runner.executeAction({ runId: "run-aaaa", action: "snapshot", step: 2, params: {} });
    assert.equal(next.ok, true);
    assert.deepEqual(stub.commands(), ["get url", "get title", "snapshot -i -c"]);

    // CLI 之后的语义复核失败（导航后落到内网 URL）同样不代表 daemon 已死：下一动作仍不重跑 state load
    let landedOnLoopback = true;
    const stub2 = makeCliStub((cmd) => {
      if (cmd[0] === "get" && cmd[1] === "url" && landedOnLoopback) return { url: "http://127.0.0.1:9333/health" };
      return PAGE_HANDLER(cmd);
    });
    const runner2 = createAgentBrowserRunner({
      profileDir: "/p",
      proxyUrl: "http://127.0.0.1:1",
      downloadDir: "/d",
      stateFilePath: join(dir, "storage-state.json"),
      execCli: stub2.execCli,
    });
    assert.equal((await runner2.executeAction({ runId: "run-bbbb", action: "navigate", step: 0, params: { url: "https://example.com" } })).ok, false);
    landedOnLoopback = false;
    stub2.calls.length = 0;
    const after = await runner2.executeAction({ runId: "run-bbbb", action: "snapshot", step: 1, params: {} });
    assert.equal(after.ok, true);
    assert.deepEqual(stub2.commands(), ["get url", "get title", "snapshot -i -c"], "finalUrl 被拒不触发 state load");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI 抛出非 Error 值（裸字符串）同样把 daemon 标为需重建：下一动作先 state load（不因抛错类型 fail-open）", async () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "storage-state.json"), JSON.stringify({ cookies: [], origins: [] }));
    const calls: CliCall[] = [];
    let fail = true;
    const execCli = async (file: string, args: string[], opts: CliCall["opts"]) => {
      calls.push({ file, args, opts });
      if (file === "pkill") return { stdout: "", stderr: "" };
      const cmd = commandOf(args);
      if (cmd[0] === "open" && fail) throw "boom-not-an-error";
      return {
        stdout: JSON.stringify({ data: { ...PAGE_HANDLER(cmd), lifecycle: { launched: false } }, error: null, success: true }),
        stderr: "",
      };
    };
    const commands = () => calls.filter((c) => c.file !== "pkill").map((c) => commandOf(c.args).join(" "));
    const runner = createAgentBrowserRunner({
      profileDir: "/p",
      proxyUrl: "http://127.0.0.1:1",
      downloadDir: "/d",
      stateFilePath: join(dir, "storage-state.json"),
      execCli,
    });
    const res = await runner.executeAction({ runId: "run-aaaa", action: "navigate", step: 0, params: { url: "https://example.com" } });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /boom-not-an-error/);
    fail = false;
    calls.length = 0;
    const res2 = await runner.executeAction({ runId: "run-aaaa", action: "snapshot", step: 1, params: {} });
    assert.equal(res2.ok, true);
    assert.equal(commands()[0], `state load ${join(dir, "storage-state.json")}`, "裸字符串抛出也必须重建 daemon");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanupStaleSingletonLocks 清掉陈旧锁与 SingletonSocket 但保留真实 profile 文件", () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, "SingletonLock"), "host-123");
    writeFileSync(join(dir, "SingletonSocket"), "");
    writeFileSync(join(dir, "SingletonCookie"), "");
    writeFileSync(join(dir, "storage-state.json"), "{}");
    mkdirSync(join(dir, "Default"));
    writeFileSync(join(dir, "Default", "Preferences"), "{}");
    const removed = cleanupStaleSingletonLocks(dir);
    assert.equal(removed, 3);
    for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) assert.equal(existsSync(join(dir, f)), false);
    assert.equal(existsSync(join(dir, "storage-state.json")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 薄壳 HTTP server 契约
// ---------------------------------------------------------------------------

interface ServerHandle {
  baseUrl: string;
  token: string;
  close: () => Promise<void>;
}

async function startTestServer(
  overrides: Partial<Parameters<typeof createBrowserServer>[0]> & { cli?: CliStub } = {},
): Promise<ServerHandle & { stub: CliStub }> {
  const profilesRoot = tmpDir();
  const stub = overrides.cli ?? makeCliStub(PAGE_HANDLER);
  const handle = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token: "t0ken",
    profilesRoot,
    downloadDir: join(profilesRoot, "no-downloads"),
    execCli: stub.execCli,
    ...(overrides as object),
  });
  // @ts-expect-error 测试替身
  return { ...handle, stub };
}

async function post(baseUrl: string, path: string, body: unknown, token = "t0ken", headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    // 非 JSON
  }
  return { status: res.status, json };
}

test("server：/health 无需鉴权返回 agent-browser 引擎标识", async () => {
  const s = await startTestServer();
  try {
    const res = await fetch(`${s.baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, engine: "agent-browser" });
    const bad = await post(s.baseUrl, "/session/action", { runId: "run-0000", action: "snapshot", step: 0, params: {} }, "wrong");
    assert.equal(bad.status, 401);
  } finally {
    await s.close();
  }
});

test("server：/session/action 透传到 runner 并回传 ActionResult；非法请求 400", async () => {
  const s = await startTestServer();
  try {
    const ok = await post(s.baseUrl, "/session/action", { runId: "run-1111", action: "navigate", step: 0, params: { url: "https://example.com" } });
    assert.equal(ok.status, 200);
    assert.equal((ok.json as { ok: boolean }).ok, true);
    assert.equal((ok.json as { finalUrl: string }).finalUrl, "https://example.com/");
    for (const bad of [
      { runId: "run-1111", action: "", step: 0, params: {} },
      { runId: "run-1111", action: "x", step: -1, params: {} },
      { runId: "run-1111", action: "x", step: 0, params: [] },
      { runId: "", action: "x", step: 0, params: {} },
    ]) {
      const r = await post(s.baseUrl, "/session/action", bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  } finally {
    await s.close();
  }
});

test("server：并发冲突 409 busy；abort 触发 closeSession 并释放 inFlightRun；已 abort 的 runId 再来 409 stale_run", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const slowCalls: CliCall[] = [];
  // 让 open 挂起直到 release()
  const slowStub: CliStub = {
    calls: slowCalls,
    commands: () => slowCalls.filter((c) => c.file !== "pkill").map((c) => commandOf(c.args).join(" ")),
    execCli: async (file, args, opts) => {
      slowCalls.push({ file, args, opts });
      if (file === "pkill") return { stdout: "", stderr: "" };
      const cmd = commandOf(args);
      if (cmd[0] === "open") await gate;
      return { stdout: JSON.stringify({ data: { ...PAGE_HANDLER(cmd), lifecycle: { launched: false } }, error: null, success: true }), stderr: "" };
    },
  };
  const s = await startTestServer({ cli: slowStub });
  try {
    const first = post(s.baseUrl, "/session/action", { runId: "run-aaaa", action: "navigate", step: 0, params: { url: "https://example.com" } });
    await new Promise((r) => setTimeout(r, 50));
    const conflict = await post(s.baseUrl, "/session/action", { runId: "run-bbbb", action: "snapshot", step: 0, params: {} });
    assert.equal(conflict.status, 409);
    assert.deepEqual(conflict.json, { ok: false, error: "busy" });
    const crossAbort = await post(s.baseUrl, "/session/abort", { runId: "run-bbbb" });
    assert.equal(crossAbort.status, 409, "其它 runId 在途时 abort 不得误杀");
    assert.deepEqual(crossAbort.json, { ok: false, error: "busy" });
    const crossClose = await post(s.baseUrl, "/session/close", { runId: "run-bbbb" });
    assert.equal(crossClose.status, 409, "其它 runId 在途时 close 不得误杀");
    const abortRes = await post(s.baseUrl, "/session/abort", { runId: "run-aaaa" });
    assert.equal(abortRes.status, 200);
    const afterAbort = await post(s.baseUrl, "/session/action", { runId: "run-aaaa", action: "snapshot", step: 1, params: {} });
    assert.equal(afterAbort.status, 409);
    assert.equal((afterAbort.json as { error: string }).error, "stale_run");
    release();
    const firstRes = await first;
    assert.equal(firstRes.status, 409);
    assert.equal((firstRes.json as { error: string }).error, "stale_run");
    assert.ok(s.stub.calls.some((c) => c.file !== "pkill" && commandOf(c.args)[0] === "close"), "abort 必触发 closeSession");
    const fresh = await post(s.baseUrl, "/session/action", { runId: "run-cccc", action: "snapshot", step: 0, params: {} });
    assert.equal(fresh.status, 200, "abort 后 inFlightRun 已释放，后续请求不再 409");
  } finally {
    release();
    await s.close();
  }
});

test("server：/session/close 正常收口并释放 inFlightRun（幂等）；close 后原 runId 再来 409 stale_run；非法 runId 400", async () => {
  const s = await startTestServer();
  try {
    const ok = await post(s.baseUrl, "/session/action", { runId: "run-aaaa", action: "snapshot", step: 0, params: {} });
    assert.equal(ok.status, 200);
    const closed = await post(s.baseUrl, "/session/close", { runId: "run-aaaa" });
    assert.equal(closed.status, 200);
    assert.deepEqual(closed.json, { ok: true });
    assert.ok(s.stub.commands().includes("close"), "close 必触发 closeSession");
    const afterClose = await post(s.baseUrl, "/session/action", { runId: "run-aaaa", action: "snapshot", step: 1, params: {} });
    assert.equal(afterClose.status, 409);
    assert.equal((afterClose.json as { error: string }).error, "stale_run");
    const next = await post(s.baseUrl, "/session/action", { runId: "run-bbbb", action: "snapshot", step: 0, params: {} });
    assert.equal(next.status, 200, "close 后 inFlightRun 已释放");
    for (const bad of [{ runId: "" }, {}, { runId: "BAD_RUN" }]) {
      const r = await post(s.baseUrl, "/session/close", bad);
      assert.equal(r.status, 400, `close ${JSON.stringify(bad)} 应 400`);
    }
    const idempotent = await post(s.baseUrl, "/session/close", { runId: "run-dddd" });
    assert.equal(idempotent.status, 200, "非在途 runId 的 close 为幂等收口");
  } finally {
    await s.close();
  }
});

test("server：请求体超过 20MB 上限返回 413", async () => {
  const s = await startTestServer();
  try {
    const huge = JSON.stringify({ runId: "run-aaaa", action: "snapshot", step: 0, params: { pad: "x".repeat(20 * 1024 * 1024 + 64) } });
    const r = await post(s.baseUrl, "/session/action", huge);
    assert.equal(r.status, 413);
  } finally {
    await s.close();
  }
});
