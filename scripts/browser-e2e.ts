/**
 * 浏览器 sidecar 真实 Docker 容器端到端（E2E）。
 *
 * 验证真实 `docker/Dockerfile.browser` 镜像 + `agent-browser@0.45.1` + 原生 ARM64 Chromium
 * 在 `compose.yaml` `browser` 服务同等加固参数下的全链路行为。严禁 mock `agent-browser` 或 `server.mjs`：
 * 除子代理 LLM 决策（宿主集成用例）外，`src/browser/{client,sandbox-sink,login-sync}.ts`、
 * `src/tools/browser/tool.ts` 与容器内 `browser-server/*` 全部真实运行。
 *
 * 用法（需要本机 Docker，不进默认 `npm test`，普通单测保持离线秒跑）：
 *   npm run test:browser-e2e                 # 构建镜像 + 起容器 + 跑全部用例 + 清理容器 / 临时目录
 *   npm run test:browser-e2e -- --no-build   # 复用已有 yugang-browser:e2e 镜像
 *   npm run test:browser-e2e -- --rmi        # 结束后连测试镜像一起删除
 *   npm run test:browser-e2e -- --debug      # 打印每个动作的真实结果与固件代理收到的全部请求
 *
 * 连通性：
 * - 构建：若 dockerd 配置了代理（`docker info` 的 HTTPProxy / HTTPSProxy / NoProxy），自动透传为 build-arg 加速 apt / npm；
 * - 运行：`--add-host host.docker.internal:host-gateway`（Docker Desktop 原生解析；Colima 经 host-gateway 映射到宿主），
 *   容器内 guard proxy 经 `BROWSER_PROXY=http://host.docker.internal:<fixturePort>` 访问宿主机固件代理（`browser-e2e-fixture.ts`）；
 * - profile 目录：放在 `<REPO_ROOT>/var/` 下（Colima 默认只挂载 $HOME 与 /tmp/colima，macOS 的 /var/folders 对 VM 不可见）。
 * - 调试：`YUGANG_BROWSER_E2E_IMAGE=<镜像> npm run test:browser-e2e -- --no-build` 可对任意已构建的镜像跑（缺省 `yugang-browser:e2e`）。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import { REPO_ROOT } from "../src/paths.ts";
import {
  BrowserClientError,
  createHttpBrowserClient,
  type BrowserActionResult,
  type BrowserClient,
} from "../src/browser/client.ts";
import { writeSharedStorageState } from "../src/browser/login-sync.ts";
import {
  E2E_COOKIES,
  FIXTURE_HOST,
  FIXTURE_ORIGIN,
  startFixtureProxy,
  type FixtureProxy,
  type FixtureRequestRecord,
} from "./browser-e2e-fixture.ts";
import { runHostIntegration } from "./browser-e2e-host.ts";

export const IMAGE = process.env.YUGANG_BROWSER_E2E_IMAGE?.trim() || "yugang-browser:e2e";
const CONTAINER = `yugang-browser-e2e-${process.pid}`;
const TOKEN = randomBytes(24).toString("hex");
const FLAGS = {
  noBuild: process.argv.includes("--no-build"),
  rmi: process.argv.includes("--rmi"),
  debug: process.argv.includes("--debug") || process.env.YUGANG_BROWSER_E2E_DEBUG === "1",
};
const PAGE = {
  home: `${FIXTURE_ORIGIN}/home`,
  cookieCheck: `${FIXTURE_ORIGIN}/cookie-check`,
  newtab: `${FIXTURE_ORIGIN}/newtab`,
  long: `${FIXTURE_ORIGIN}/long`,
  big: `${FIXTURE_ORIGIN}/big-page`,
  redirectLoopback: `${FIXTURE_ORIGIN}/redirect-to-loopback`,
  redirectLocalhost: `${FIXTURE_ORIGIN}/redirect-to-localhost`,
  slow: `${FIXTURE_ORIGIN}/slow`,
} as const;
/** `/download` 返回的附件载荷（用于核验下载文件确实没落到任何可写位置）。 */
const DOWNLOAD_PAYLOAD = "e2e-download-payload";
const DOWNLOAD_NAME_PATTERNS = ["e2e-download*", "*.crdownload", "*.part"] as const;

/** 宿主集成用例（`browser-e2e-host.ts`）所需的真实环境句柄。 */
export interface E2eWorld {
  readonly fixture: FixtureProxy;
  readonly profilesDir: string;
  readonly sandboxDir: string;
  readonly hostPort: number;
  readonly baseUrl: string;
  readonly token: string;
  readonly client: BrowserClient;
  readonly buildMs: number;
  readonly bootMs: number;
}

let world: E2eWorld | undefined;
let cleanupDone = false;

// ───────────────────────── docker 辅助 ─────────────────────────

interface DockerResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function docker(args: readonly string[], timeoutMs = 120_000): DockerResult {
  const res = spawnSync("docker", [...args], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (res.error) throw res.error;
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function dockerOrThrow(args: readonly string[], label: string, timeoutMs?: number): DockerResult {
  const res = docker(args, timeoutMs);
  if (res.code !== 0) {
    throw new Error(`${label} 失败（exit ${res.code}）：\n${(res.stderr || res.stdout).trim().slice(0, 4000)}`);
  }
  return res;
}

function dockerLogs(): string {
  const res = docker(["logs", CONTAINER], 30_000);
  return `${res.stdout}${res.stderr}`.trim().slice(-6000);
}

/** 容器内 `ps -eo pid,stat,comm`（procps 已随镜像安装）。 */
function containerProcessTable(): string {
  const res = docker(["exec", CONTAINER, "ps", "-eo", "pid,stat,comm"], 30_000);
  if (res.code !== 0) throw new Error(`容器内 ps 失败：${res.stderr.trim()}`);
  return res.stdout;
}

function processLines(table: string): string[] {
  return table.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
}

function zombieLines(): string[] {
  return processLines(containerProcessTable()).filter((l) => /\sZ\w*\s+\S+$/.test(l));
}

/**
 * 容器内无僵尸进程。`close` 返回瞬间刚被杀的 chromium 子进程可能尚未被 PID 1（docker-init）回收，
 * 故给 ≤3s 的回收窗口后仍必须为零（结束前进程表实测已完全干净，仅 docker-init / node / ps）。
 */
async function assertNoZombies(what: string): Promise<void> {
  let last: string[] = [];
  try {
    await waitUntil(() => {
      last = zombieLines();
      return last.length === 0;
    }, `${what}：容器内不应有僵尸进程`, 3_000);
  } catch {
    // 保留原始断言信息
  }
  assert.deepEqual(last, [], `${what}：容器内不应有僵尸进程`);
}

/** 容器内无 chromium 进程（daemon 已关闭）且无僵尸进程。 */
async function assertNoBrowserProcesses(what: string): Promise<void> {
  await waitUntil(
    () => {
      const lines = processLines(containerProcessTable());
      const browsers = lines.filter((l) => /chrom/i.test(l.split(/\s+/).at(-1) ?? ""));
      const zombies = lines.filter((l) => /\sZ\w*\s+\S+$/.test(l));
      return browsers.length === 0 && zombies.length === 0;
    },
    `${what}：容器内不应残留 chromium 进程或僵尸进程`,
    10_000,
  );
}

/** `find <path> -mindepth 1 -printf "%y %M %u %p"`，用于核验容器内目录内容。 */
function listDirInContainer(path: string): string[] {
  const res = dockerOrThrow(["exec", CONTAINER, "find", path, "-mindepth", "1", "-printf", "%y %M %u %p\n"], `find ${path}`);
  return res.stdout.split("\n").filter(Boolean);
}

/**
 * 容器内按文件名模式查找（下载产物专项核验）。
 * `user` 必须与目录权限匹配：容器 `--cap-drop ALL` 下 root 也无 DAC_OVERRIDE，读不了 UID 501 的 0700 目录
 * （Chromium 的 `/tmp/org.chromium.Chromium.*`）；而 `/run/no-downloads` 为 root 0500，UID 501 连列目录都会被拒。
 */
function findByNameInContainer(user: string, paths: readonly string[], patterns: readonly string[]): string[] {
  const hits: string[] = [];
  for (const pattern of patterns) {
    const res = docker(["exec", "--user", user, CONTAINER, "find", ...paths, "-name", pattern], 60_000);
    if (res.code !== 0) throw new Error(`容器内 find ${pattern}（user ${user}）失败：${res.stderr.trim()}`);
    for (const line of res.stdout.split("\n").filter(Boolean)) hits.push(line);
  }
  return hits;
}

/** 宿主机侧递归扫 profile 目录：命中下载文件名或下载载荷的文件（容忍会话存活期文件消失）。 */
function scanHostProfilesForDownloads(root: string): string[] {
  const hits: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (/e2e-download|\.crdownload$|\.part$/i.test(entry.name)) hits.push(`name:${full}`);
      try {
        const size = statSync(full).size;
        if (size > 0 && size <= 1024 * 1024 && readFileSync(full).includes(DOWNLOAD_PAYLOAD)) {
          hits.push(`payload:${full}`);
        }
      } catch {
        // Chromium 活跃会话会持续创建 / 删除临时文件（如 SingletonCookie），读不到就跳过
      }
    }
  }
  return hits;
}

function reserveTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("未能保留临时端口"))));
    });
  });
}

/** 从 `docker info` 读 dockerd 代理配置，透传为 build-arg（Docker 预定义 ARG，不进镜像历史）。 */
function proxyBuildArgs(): string[] {
  const info = docker(["info", "--format", "{{.HTTPProxy}}\n{{.HTTPSProxy}}\n{{.NoProxy}}"]);
  const [http, https, no] = info.stdout.split("\n").map((s) => s.trim());
  const args: string[] = [];
  if (http) args.push("--build-arg", `HTTP_PROXY=${http}`, "--build-arg", `http_proxy=${http}`);
  if (https) args.push("--build-arg", `HTTPS_PROXY=${https}`, "--build-arg", `https_proxy=${https}`);
  if (no) args.push("--build-arg", `NO_PROXY=${no}`, "--build-arg", `no_proxy=${no}`);
  return args;
}

function buildImage(): number {
  const startedAt = Date.now();
  const buildArgs = proxyBuildArgs();
  console.log(`[e2e] docker build ${IMAGE}${buildArgs.length ? "（透传 dockerd 代理）" : ""}`);
  const res = spawnSync("docker", ["build", "-f", "docker/Dockerfile.browser", "-t", IMAGE, ...buildArgs, "."], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    timeout: 40 * 60_000,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`docker build 失败（exit ${res.status}）`);
  return Date.now() - startedAt;
}

function startContainer(fixturePort: number, profilesDir: string, hostPort: number): void {
  // 与 compose.yaml `browser` 服务一致的加固参数；--add-host 仅补连通性，不放宽任何安全项
  dockerOrThrow(
    [
      "run", "-d", "--name", CONTAINER, "--init",
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges:true",
      "--user", "501:501",
      "--pids-limit", "256",
      "--memory", "2g",
      "--shm-size", "1g",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m",
      "--add-host", "host.docker.internal:host-gateway",
      // 固件域名在公网不可解析；守卫代理上游模式仍做本地解析并按 60s/5 次 DNS 失败护栏 fail-closed（guard-proxy.mjs），
      // 这里只补 /etc/hosts 解析让护栏不被误触：上游模式下连接恒走 upstream.host，该公网单播 IP 不参与连接
      "--add-host", `${FIXTURE_HOST}:1.1.1.1`,
      "-e", "TZ=Asia/Shanghai",
      "-e", "LANG=C.UTF-8",
      "-e", "HOME=/tmp",
      "-e", "BROWSER_PORT=9333",
      "-e", `BROWSER_SERVER_TOKEN=${TOKEN}`,
      "-e", `BROWSER_PROXY=http://host.docker.internal:${fixturePort}`,
      "-e", "AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium",
      "-v", `${profilesDir}:/profiles`,
      "-p", `127.0.0.1:${hostPort}:9333`,
      IMAGE,
    ],
    "docker run",
  );
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitHealthy(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await delay(500);
  }
  throw new Error(`容器 ${CONTAINER} 在 ${timeoutMs}ms 内未就绪（${lastError}）：\n${dockerLogs()}`);
}

/** 轮询直到谓词为真；超时抛错并带上描述。 */
async function waitUntil(probe: () => boolean | Promise<boolean>, what: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await delay(200);
  }
  throw new Error(`等待超时：${what}`);
}

// ───────────────────────── 断言辅助 ─────────────────────────

type OkResult = Extract<BrowserActionResult, { ok: true }>;

async function act(
  runId: string,
  action: string,
  params?: Record<string, unknown>,
  client: BrowserClient = world!.client,
): Promise<BrowserActionResult> {
  const res = await client.action({ runId, step: 1, action, params }, AbortSignal.timeout(90_000));
  if (FLAGS.debug) {
    console.log(`[e2e][act] ${runId} ${action} ${JSON.stringify(params ?? {})} → ${JSON.stringify(res).slice(0, 1600)}`);
  }
  return res;
}

function brief(res: BrowserActionResult): string {
  return JSON.stringify(res).slice(0, 800);
}

function assertOk(res: BrowserActionResult, label: string): OkResult {
  assert.ok(res.ok, `${label} 应成功，实际：${brief(res)}`);
  return res;
}

function assertFailed(res: BrowserActionResult, label: string, errorPattern?: RegExp): string {
  assert.ok(!res.ok, `${label} 应失败，实际：${brief(res)}`);
  const error = res.ok ? "" : res.error;
  if (errorPattern) assert.match(error, errorPattern, `${label} 的 error 应匹配 ${errorPattern}，实际：${error}`);
  return error;
}

/** 从 ARIA 交互快照里按元素文案找 `ref=eN`，返回不带 `@` 的 ref。 */
function refOf(snapshotContent: string, labelText: string): string {
  const line = snapshotContent.split("\n").find((l) => l.includes(labelText));
  assert.ok(line, `快照应包含「${labelText}」，实际：\n${snapshotContent.slice(0, 1500)}`);
  const m = /ref=(e\d+)/.exec(line);
  assert.ok(m, `「${labelText}」所在行应带 ref=eN，实际：${line}`);
  return m[1]!;
}

function fixtureSaw(pred: (r: FixtureRequestRecord) => boolean): number {
  return world!.fixture.requests.filter(pred).length;
}

function newRunId(tag: string): string {
  // runId 必须匹配 ^[a-z0-9-]{8,64}$
  return `e2e-${tag}-${randomUUID().slice(0, 8)}`;
}

/** 共用会话：B 与 C/D 系列复用同一 runId（同一 daemon），避免每条用例都重启 Chromium。 */
const RUN_MAIN = newRunId("main");
/** 当前服务端仍持有的活动 runId（E1 会切换到 runC），供下一条用例开跑前 close。 */
let lastActiveRunId = RUN_MAIN;

// ───────────────────────── 生命周期 ─────────────────────────

function cleanup(): void {
  if (cleanupDone) return;
  cleanupDone = true;
  if (world) {
    world.fixture.close().catch(() => {});
    rmSync(world.profilesDir, { recursive: true, force: true });
    rmSync(world.sandboxDir, { recursive: true, force: true });
  }
  docker(["rm", "-f", CONTAINER], 60_000);
  if (FLAGS.rmi) docker(["rmi", "-f", IMAGE], 120_000);
}

process.once("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.once("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

function statOrNull(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

// ───────────────────────── 全局准备 / 清理 ─────────────────────────

before(async () => {
  const dockerVersion = docker(["version", "--format", "{{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}"]);
  if (dockerVersion.code !== 0) throw new Error(`本机 Docker 不可用：${dockerVersion.stderr.trim()}`);
  console.log(`[e2e] docker ${dockerVersion.stdout.trim()}`);

  // 1. 真实镜像构建（含 Dockerfile 内构建期 smoke check）
  const buildMs = FLAGS.noBuild ? 0 : buildImage();
  if (FLAGS.noBuild) {
    dockerOrThrow(["image", "inspect", IMAGE, "--format", "{{.Id}}"], `--no-build 需要已有镜像 ${IMAGE}`);
  }

  // 2. 宿主机固件代理 + 临时目录
  const fixture = await startFixtureProxy({ slowMs: 2500 });
  mkdirSync(join(REPO_ROOT, "var"), { recursive: true });
  const profilesDir = mkdtempSync(join(REPO_ROOT, "var", "browser-e2e-profiles-"));
  const sandboxDir = mkdtempSync(join(REPO_ROOT, "var", "browser-e2e-sandbox-"));
  const bootStartedAt = Date.now();

  // 3. 按 compose.yaml 同等加固参数启动真实容器
  const hostPort = await reserveTcpPort();
  try {
    startContainer(fixture.port, profilesDir, hostPort);
    const baseUrl = `http://127.0.0.1:${hostPort}`;
    await waitHealthy(baseUrl, 90_000);
    world = {
      fixture,
      profilesDir,
      sandboxDir,
      hostPort,
      baseUrl,
      token: TOKEN,
      client: createHttpBrowserClient({ baseUrl, token: TOKEN }),
      buildMs,
      bootMs: Date.now() - bootStartedAt,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const logs = dockerLogs();
    cleanup();
    fixture.close().catch(() => {});
    rmSync(profilesDir, { recursive: true, force: true });
    rmSync(sandboxDir, { recursive: true, force: true });
    throw new Error(`${message}\n--- container logs ---\n${logs}`);
  }

  console.log(
    `[e2e] 镜像构建 ${buildMs}ms，容器启动到 /health 200 用时 ${world.bootMs}ms，` +
      `fixture proxy 宿主机 0.0.0.0:${fixture.port}，profiles ${profilesDir}`,
  );
});

after(() => {
  if (!world) return;
  const inspect = docker(["inspect", CONTAINER, "--format", "{{.State.Status}}"]);
  if (inspect.code === 0 && inspect.stdout.trim() === "running") {
    try {
      console.log(`[e2e] 结束前容器进程表：\n${containerProcessTable().trim()}`);
      console.log(`[e2e] 结束前 /profiles 内容：\n${listDirInContainer("/profiles").join("\n") || "(空)"}`);
      const dl = docker(["exec", "--user", "0", CONTAINER, "find", "/run/no-downloads", "-mindepth", "1", "-printf", "%y %M %u %p\n"], 30_000);
      console.log(`[e2e] 结束前 /run/no-downloads 内容：\n${dl.code === 0 ? dl.stdout.trim() || "(空)" : `(列目录失败 ${dl.stderr.trim()})`}`);
    } catch {
      // 忽略
    }
  }
  const w = world;
  if (FLAGS.debug) {
    for (const r of w.fixture.requests) {
      console.log(`[e2e][fixture] ${r.method} ${r.url} cookie=${r.cookie ? `「${r.cookie}」` : "-"}`);
    }
    console.log(`[e2e][fixture] CONNECT 尝试：${w.fixture.connectAttempts.length}`);
  }
  cleanup();
  const remaining = docker(["ps", "-aq", "--filter", `name=^/${CONTAINER}$`]);
  assert.equal(remaining.stdout.trim(), "", `清理后不得残留容器 ${CONTAINER}`);
  assert.equal(statOrNull(w.profilesDir), null, `清理后不得残留临时目录 ${w.profilesDir}`);
  assert.equal(statOrNull(w.sandboxDir), null, `清理后不得残留临时目录 ${w.sandboxDir}`);
});

// ───────────────────────── A. 健康检查与鉴权 ─────────────────────────

test("A1 /health 200，且容器确实按 compose 同等加固参数启动", async () => {
  const w = world!;
  const health = await fetch(`${w.baseUrl}/health`);
  assert.equal(health.status, 200, "/health 应 200");
  const body = (await health.json()) as Record<string, unknown>;
  assert.equal(body["ok"], true, `/health 应返回 ok:true，实际 ${JSON.stringify(body)}`);

  const inspect = dockerOrThrow(
    [
      "inspect", CONTAINER, "--format",
      [
        "{{.HostConfig.ReadonlyRootfs}}",
        "{{json .HostConfig.CapDrop}}",
        "{{json .HostConfig.SecurityOpt}}",
        "{{.Config.User}}",
        "{{.HostConfig.PidsLimit}}",
        "{{.HostConfig.Memory}}",
        "{{.HostConfig.ShmSize}}",
        "{{json .HostConfig.Tmpfs}}",
        "{{json .HostConfig.PortBindings}}",
        "{{.HostConfig.Init}}",
      ].join("\n"),
    ],
    "docker inspect",
  );
  const [readonly, capDrop, securityOpt, user, pidsLimit, memory, shmSize, tmpfs, portBindings, init] = inspect.stdout
    .trim()
    .split("\n");
  assert.equal(readonly, "true", "应 --read-only");
  assert.equal(capDrop, '["ALL"]', "应 --cap-drop ALL");
  assert.equal(securityOpt, '["no-new-privileges:true"]', "应 --security-opt no-new-privileges:true");
  assert.equal(user, "501:501", "应 --user 501:501");
  assert.equal(pidsLimit, "256", "应 --pids-limit 256");
  assert.equal(memory, String(2 * 1024 * 1024 * 1024), "应 --memory 2g");
  assert.equal(shmSize, String(1024 * 1024 * 1024), "应 --shm-size 1g");
  assert.equal(tmpfs, '{"/tmp":"rw,nosuid,nodev,size=256m"}', "应 --tmpfs /tmp:rw,nosuid,nodev,size=256m");
  assert.equal(init, "true", "应带 init（等价 compose init: true）");
  const bindings = JSON.parse(portBindings ?? "{}") as Record<string, Array<{ HostIp: string; HostPort: string }>>;
  assert.equal(bindings["9333/tcp"]?.[0]?.HostIp, "127.0.0.1", "端口只应发布到 127.0.0.1");
  assert.equal(bindings["9333/tcp"]?.[0]?.HostPort, String(w.hostPort));
});

test("A2 缺 / 错 Bearer Token 调 /session/action 返回 401（客户端映射 unauthorized）", async () => {
  const w = world!;
  for (const [label, token] of [
    ["缺 Token", undefined],
    ["错 Token", `wrong-${TOKEN}`],
  ] as const) {
    const client = createHttpBrowserClient({ baseUrl: w.baseUrl, ...(token ? { token } : {}) });
    await assert.rejects(
      () => act(newRunId("auth"), "snapshot", {}, client),
      (err: unknown) => {
        assert.ok(err instanceof BrowserClientError, `${label} 应抛 BrowserClientError`);
        assert.equal(err.kind, "unauthorized", `${label} 应映射为 unauthorized`);
        assert.equal(err.status, 401, `${label} 应为 HTTP 401`);
        return true;
      },
      `${label} 应被拒绝`,
    );
  }
  for (const headers of [
    { "content-type": "application/json" },
    { "content-type": "application/json", authorization: "Bearer nope" },
  ]) {
    const res = await fetch(`${w.baseUrl}/session/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runId: newRunId("auth"), step: 1, action: "snapshot", params: {} }),
    });
    assert.equal(res.status, 401, `${headers["authorization"] ?? "无 authorization"} 应 401`);
    assert.equal(((await res.json()) as Record<string, unknown>)["ok"], false);
  }
});

// ───────────────────────── B. Cookie 登录态注入 ─────────────────────────

test("B storage-state.json 原子落盘 0600 → 首个 runId 导航时服务端真实收到持久 Cookie 与 expires:-1 会话 Cookie", async () => {
  const w = world!;
  const profileDir = join(w.profilesDir, "default");
  const expiresAt = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
  const { path, summary } = writeSharedStorageState(
    {
      cookies: [
        { name: E2E_COOKIES.persistent.name, value: E2E_COOKIES.persistent.value, domain: FIXTURE_HOST, path: "/", expires: expiresAt, httpOnly: false, secure: false, sameSite: "Lax" },
        { name: E2E_COOKIES.session.name, value: E2E_COOKIES.session.value, domain: FIXTURE_HOST, path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" },
      ],
      origins: [{ origin: FIXTURE_ORIGIN, localStorage: [{ name: "e2e_ls", value: "ls-value-1" }] }],
    },
    { profileDir, replace: true },
  );
  assert.equal(path, join(profileDir, "storage-state.json"));
  assert.deepEqual(summary.domains, [FIXTURE_HOST]);
  assert.equal(summary.cookieCount, 2);
  assert.equal(statSync(path).mode & 0o777, 0o600, "storage-state.json 应为 0600");
  assert.equal(statSync(profileDir).mode & 0o777, 0o700, "profile 目录应为 0700");

  const inContainer = dockerOrThrow(["exec", CONTAINER, "stat", "-c", "%a %u %s", "/profiles/default/storage-state.json"], "stat");
  assert.equal(inContainer.stdout.trim(), `600 501 ${statSync(path).size}`, "容器内 UID 501 看到的 storage-state.json 应 0600");

  // 首个 runId：新 daemon 首次启动 state load → 导航 /cookie-check → 固件代理真实收到 Cookie 头
  const before = w.fixture.requests.length;
  const res = assertOk(await act(RUN_MAIN, "navigate", { url: PAGE.cookieCheck }), "navigate /cookie-check");
  assert.equal(res.finalUrl, PAGE.cookieCheck);
  assert.equal(res.title, "E2E Cookie Check", "应拿到真实页面标题");
  await waitUntil(() => w.fixture.requests.length > before, "固件代理收到 /cookie-check 请求", 5_000);

  const seen = w.fixture.requests.filter((r) => r.path === "/cookie-check");
  const cookieHeader = seen.at(-1)!.cookie;
  assert.match(cookieHeader, new RegExp(`${E2E_COOKIES.persistent.name}=${E2E_COOKIES.persistent.value}`), `服务端应收到持久 Cookie，实际 Cookie 头：「${cookieHeader}」`);
  assert.match(cookieHeader, new RegExp(`${E2E_COOKIES.session.name}=${E2E_COOKIES.session.value}`), `服务端应收到会话 Cookie，实际 Cookie 头：「${cookieHeader}」`);

  const read = assertOk(await act(RUN_MAIN, "read"), "read /cookie-check");
  assert.equal(read.contentKind, "markdown");
  assert.ok(read.content?.includes("E2E Cookie Check"), `markdown 应包含页面标题，实际：\n${read.content?.slice(0, 800)}`);
  assert.ok(read.content?.includes(E2E_COOKIES.persistent.value), "markdown 应回显服务端收到的 Cookie 值");
});

// ───────────────────────── C. 9 动作全覆盖 ─────────────────────────

test("C1 navigate：打开 /home 拿到真实 finalUrl / title / status / 交互快照", async () => {
  const res = assertOk(await act(RUN_MAIN, "navigate", { url: PAGE.home }), "navigate /home");
  assert.equal(res.requestUrl, PAGE.home);
  assert.equal(res.finalUrl, PAGE.home);
  assert.equal(res.title, "E2E Home");
  // agent-browser 0.45.1 的 `open --json` 不暴露 HTTP 状态码（仅 url / title / targetId / lifecycle），status 恒为空
  assert.equal(res.status, undefined);
  assert.equal(res.contentKind, "snapshot");
  assert.match(res.content ?? "", /button "点我改变状态"/, "交互快照应含真实按钮");
  assert.match(res.content ?? "", /link "下载文件"/);
});

test("C2 snapshot：拿到可交互元素 ref；normalizeRef 传 e1（不带 @）与 @e1 都能真实点击 / 输入", async () => {
  const snap = assertOk(await act(RUN_MAIN, "snapshot"), "snapshot");
  assert.equal(snap.contentKind, "snapshot");
  assert.match(snap.content ?? "", /\[ref=e\d+\]/, "快照应带 [ref=eN]");
  const btnRef = refOf(snap.content!, "点我改变状态");
  assert.match(btnRef, /^e\d+$/);

  const clicked = assertOk(await act(RUN_MAIN, "click", { ref: btnRef }), `click ref=${btnRef}（不带 @）`);
  assert.equal(clicked.finalUrl, PAGE.home, "点击后仍在 /home");
  const read = assertOk(await act(RUN_MAIN, "read"), "read after click");
  assert.ok(read.content?.includes("状态已改变：clicked"), `不带 @ 的 ref 点击后 DOM 应改变，实际：\n${read.content?.slice(0, 800)}`);

  const snap2 = assertOk(await act(RUN_MAIN, "snapshot"), "snapshot 2");
  const inputRef = refOf(snap2.content!, "姓名输入框");
  const filled = assertOk(await act(RUN_MAIN, "type", { ref: `@${inputRef}`, text: "对照" }), `type ref=@${inputRef}（带 @）`);
  assert.match(filled.content ?? "", new RegExp(`textbox "姓名输入框" \\[ref=${inputRef}\\]: 对照`), "带 @ 的 ref 也应真实输入成功（动作后快照回显输入值）");
});

test("C3 read：返回当前页 Markdown 正文；带 url 参数的 read 被拒绝（防 SSRF 旁路）", async () => {
  const read = assertOk(await act(RUN_MAIN, "read"), "read");
  assert.equal(read.contentKind, "markdown");
  assert.equal(read.finalUrl, PAGE.home);
  assert.ok(read.content?.includes("E2E 首页"), `markdown 应包含页面正文，实际：\n${read.content?.slice(0, 800)}`);
  assertFailed(await act(RUN_MAIN, "read", { url: PAGE.home }), "read 带 url", /不接受 url 参数/);
});

test("C4 type：输入框填充 + submit:true 回车提交；不带 ref 的页面级纯按键 Enter", async () => {
  const snap = assertOk(await act(RUN_MAIN, "snapshot"), "snapshot");
  const inputRef = refOf(snap.content!, "姓名输入框");
  assertOk(await act(RUN_MAIN, "type", { ref: `@${inputRef}`, text: "鱼缸E2E", submit: true }), "type + submit");
  const read = assertOk(await act(RUN_MAIN, "read"), "read after type");
  assert.ok(read.content?.includes("回显(submit): 鱼缸E2E"), `回车提交应触发页面回显，实际：\n${read.content?.slice(0, 800)}`);

  // 页面级纯按键：先点按钮让焦点落在页面上，再不带 ref 按 Enter，document 级 keydown 监听应记录到
  const snap2 = assertOk(await act(RUN_MAIN, "snapshot"), "snapshot 2");
  const btnRef = refOf(snap2.content!, "点我改变状态");
  assertOk(await act(RUN_MAIN, "click", { ref: btnRef }), "click btn for focus");
  const keyed = assertOk(await act(RUN_MAIN, "type", { key: "Enter" }), "type key Enter（无 ref）");
  assert.match(keyed.content ?? "", /keys: Enter/, `页面级 Enter 应被 document keydown 记录，实际：\n${keyed.content?.slice(0, 800)}`);
});

test("C5 click target=_blank：真实打开新标签页", async () => {
  const snap = assertOk(await act(RUN_MAIN, "snapshot"), "snapshot");
  const linkRef = refOf(snap.content!, "打开新标签页");
  const clicked = assertOk(await act(RUN_MAIN, "click", { ref: linkRef }), "click target=_blank 链接");
  // 0.45.1：活动标签页打开的新标签页会自动成为活动标签页，动作后复核的 finalUrl 即新页
  assert.equal(clicked.finalUrl, PAGE.newtab, "点击 target=_blank 后新标签页成为活动页");
  assert.equal(clicked.title, "E2E New Tab");
  // 新标签页异步打开，轮询 tabs 直到出现 /newtab
  await waitUntil(async () => {
    const tabs = await act(RUN_MAIN, "tabs");
    return tabs.ok && (tabs.tabs?.some((t) => t.url === PAGE.newtab) ?? false);
  }, "tabs 中出现 /newtab", 15_000);
});

test("C6 tabs & switch_tab：列出 ≥2 标签页并来回切换，finalUrl / 内容随切换变化", async () => {
  const tabs = assertOk(await act(RUN_MAIN, "tabs"), "tabs");
  assert.ok(tabs.tabs && tabs.tabs.length >= 2, `应至少 2 个标签页，实际：${brief(tabs)}`);
  const homeIdx = tabs.tabs!.find((t) => t.url === PAGE.home)?.index;
  const newtabIdx = tabs.tabs!.find((t) => t.url === PAGE.newtab)?.index;
  assert.ok(homeIdx !== undefined && newtabIdx !== undefined, `应同时有 /home 与 /newtab，实际：${brief(tabs)}`);
  assert.equal(tabs.tabs!.filter((t) => t.active).length, 1, "应恰有 1 个活动标签页");

  const toHome = assertOk(await act(RUN_MAIN, "switch_tab", { index: homeIdx }), "switch_tab → /home");
  assert.equal(toHome.finalUrl, PAGE.home);
  assert.match(toHome.content ?? "", /打开新标签页/, "切回 /home 后快照应为首页内容");
  const toNewTab = assertOk(await act(RUN_MAIN, "switch_tab", { index: newtabIdx }), "switch_tab → /newtab");
  assert.equal(toNewTab.finalUrl, PAGE.newtab);
  assert.equal(toNewTab.title, "E2E New Tab");
  assert.match(toNewTab.content ?? "", /新标签页按钮/, "切到新标签页后快照应为新页内容");
  const readNewTab = assertOk(await act(RUN_MAIN, "read"), "read newtab");
  assert.equal(readNewTab.finalUrl, PAGE.newtab);
  assert.ok(readNewTab.content?.includes("target=_blank"), "read 应读到新标签页正文");

  const backHome = assertOk(await act(RUN_MAIN, "switch_tab", { index: homeIdx }), "switch_tab → /home again");
  assert.equal(backHome.finalUrl, PAGE.home);
  const tabsAfter = assertOk(await act(RUN_MAIN, "tabs"), "tabs after");
  assert.equal(tabsAfter.tabs!.find((t) => t.active)?.url, PAGE.home, "活动标签页应为 /home");
  assertFailed(await act(RUN_MAIN, "switch_tab", { index: 99 }), "switch_tab 越界", /越界/);
});

test("C7 scroll：长页面上真实滚动", async () => {
  const nav = assertOk(await act(RUN_MAIN, "navigate", { url: PAGE.long }), "navigate /long");
  assert.equal(nav.finalUrl, PAGE.long);
  const scrolled = assertOk(await act(RUN_MAIN, "scroll", { direction: "down", amount: 1200 }), "scroll down 1200");
  assert.equal(scrolled.finalUrl, PAGE.long);
  assertOk(await act(RUN_MAIN, "scroll", { direction: "up", amount: 600 }), "scroll up 600");
});

test("C8 wait：ms / selector / load 三种形态均通过，selector 等到延迟出现的元素", async () => {
  assertOk(await act(RUN_MAIN, "navigate", { url: PAGE.home }), "navigate /home");
  const w1 = assertOk(await act(RUN_MAIN, "wait", { ms: 300 }), "wait ms=300");
  assert.equal(w1.finalUrl, PAGE.home);
  const w2 = assertOk(await act(RUN_MAIN, "wait", { selector: "#late", ms: 6000 }), "wait selector=#late");
  assert.equal(w2.finalUrl, PAGE.home);
  const read = assertOk(await act(RUN_MAIN, "read"), "read after wait");
  assert.ok(read.content?.includes("迟到的元素"), "等到 #late 后正文应包含迟到元素");
  const w3 = assertOk(await act(RUN_MAIN, "wait", { load: "load" }), "wait load=load");
  assert.equal(w3.finalUrl, PAGE.home);
});

// ───────────────────────── D. 安全防线 ─────────────────────────

test("D1 导航环回 / localhost / metadata / file / javascript 均被拒绝，且从未到达固件代理", async () => {
  const w = world!;
  const before = w.fixture.requests.length;
  const cases: Array<[string, RegExp]> = [
    ["http://127.0.0.1:9333/health", /blocked_host|被拒绝/],
    ["http://localhost:9333/health", /blocked_host|被拒绝/],
    ["http://169.254.169.254/latest/meta-data/", /blocked_host|被拒绝/],
    ["file:///etc/passwd", /blocked_scheme|被拒绝/],
    ["javascript:alert(1)", /blocked_scheme|被拒绝/],
  ];
  for (const [url, pattern] of cases) {
    const res = await act(RUN_MAIN, "navigate", { url });
    assertFailed(res, `navigate ${url}`, pattern);
  }
  assert.equal(w.fixture.requests.length, before, "被拒绝的导航不得向固件代理发出任何请求");
});

test("D2 302 → loopback / localhost 被 guard-proxy 拦截，无法读到环回内容", async () => {
  const w = world!;
  for (const [label, url] of [
    ["loopback", PAGE.redirectLoopback],
    ["localhost", PAGE.redirectLocalhost],
  ] as const) {
    const before = w.fixture.requests.length;
    const res = await act(RUN_MAIN, "navigate", { url });
    assertFailed(res, `navigate ${label} 跳转页`, /blocked_host|被拒绝/);
    await waitUntil(() => w.fixture.requests.length > before, "固件代理收到跳转页请求", 5_000);
    assert.equal(fixtureSaw((r) => r.host === "127.0.0.1" || r.host === "localhost"), 0, `${label} 请求绝不能到达上游固件代理`);
    // 跳转目标页（环回）上的任何读取都被拒绝
    assertFailed(await act(RUN_MAIN, "read"), `read after ${label} redirect`, /blocked_host|被拒绝/);
    // 恢复：重新导航公网页面
    assertOk(await act(RUN_MAIN, "navigate", { url: PAGE.home }), `recover navigate /home after ${label}`);
  }
});

test("D3 下载（<a download> + Content-Disposition: attachment）不落盘且容器不崩溃", async () => {
  const w = world!;
  const snap = assertOk(await act(RUN_MAIN, "snapshot"), "snapshot");
  const dlRef = refOf(snap.content!, "下载文件");
  // 下载请求可能被 Chromium 直接取消，click 本身成功与否都接受；关键是容器不崩、不落盘
  await act(RUN_MAIN, "click", { ref: dlRef });
  await waitUntil(() => fixtureSaw((r) => r.path === "/download") > 0, "固件代理收到 /download 请求", 10_000);
  await delay(1500);
  const health = await fetch(`${w.baseUrl}/health`);
  assert.equal(health.status, 200, "下载后容器仍健康");
  // /run/no-downloads 为 root 0500：运行用户 501 既不能写入也不能列目录；用 root 列目录证明空无一物
  const writeAttempt = docker([
    "exec", CONTAINER, "sh", "-c", "touch /run/no-downloads/e2e-probe 2>&1; echo exit=$?",
  ], 30_000);
  assert.match(writeAttempt.stdout, /Permission denied|exit=[1-9]/, `UID 501 在 /run/no-downloads 写入必须失败，实际：${writeAttempt.stdout.trim()}`);
  assert.deepEqual(
    dockerOrThrow(["exec", "--user", "0", CONTAINER, "find", "/run/no-downloads", "-mindepth", "1"], "find /run/no-downloads").stdout.trim(),
    "",
    "/run/no-downloads 不得有任何下载文件",
  );
  assert.match(containerProcessTable(), /\bnode\b/, "server 进程应仍在");
  await assertNoZombies("下载后");
  // 容器内可写位置（/tmp tmpfs、/profiles bind mount）与禁下载目录均不得出现下载产物
  assert.deepEqual(
    [
      ...findByNameInContainer("501:501", ["/tmp", "/profiles"], DOWNLOAD_NAME_PATTERNS),
      ...findByNameInContainer("0:0", ["/run/no-downloads"], DOWNLOAD_NAME_PATTERNS),
    ],
    [],
    "容器内 /tmp、/profiles、/run/no-downloads 不得出现下载文件或 .crdownload 残留",
  );
  assert.deepEqual(scanHostProfilesForDownloads(w.profilesDir), [], "宿主机 profile 目录不得出现下载文件或下载载荷");
  assert.equal(statSync(join(w.profilesDir, "default", "storage-state.json")).mode & 0o777, 0o600, "storage-state.json 权限不变");
  // 容器仍可继续工作
  assertOk(await act(RUN_MAIN, "navigate", { url: PAGE.home }), "navigate after download");
});

test("D4 已下线动作 select / back / press / eval / download / upload 均 ok:false", async () => {
  for (const action of ["select", "back", "press", "eval", "download", "upload"]) {
    const res = await act(RUN_MAIN, action, {});
    assertFailed(res, `已下线动作 ${action}`, /不支持的浏览器动作/);
  }
});

test("D4b 正向：screenshot 动作产出合法 PNG（魔数校验）", async () => {
  assertOk(await act(RUN_MAIN, "navigate", { url: PAGE.home }), "navigate /home before screenshot");
  const res = assertOk(await act(RUN_MAIN, "screenshot", {}), "screenshot");
  assert.equal(res.contentKind, "screenshot", "contentKind 应为 screenshot");
  assert.equal(res.mimeType, "image/png", "mimeType 应为 image/png");
  assert.equal(typeof res.imageBase64, "string", "应返回 imageBase64");
  assert.ok(res.imageBase64!.length > 0, "imageBase64 不应为空");
  const png = Buffer.from(res.imageBase64!, "base64");
  assert.equal(res.imageBytes, png.byteLength, "imageBytes 应与解码后字节数一致");
  assert.ok(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "解码后应具备合法 PNG 魔数");
  assert.equal(res.finalUrl, PAGE.home, "finalUrl 应为当前页面");
});

// ───────────────────────── E. 并发单飞、清场与重启恢复 ─────────────────────────

test("E1 在途 runId-A 时并发 runId-B 得 409 busy；close(A) 后同 runId 得 409 stale_run；新 runId-C 正常恢复且 Cookie 仍在", async () => {
  const w = world!;
  // 先把当前会话关掉，确保 runId-A 是"在途"的那个
  assert.deepEqual(await w.client.close(RUN_MAIN), { ok: true }, "close(RUN_MAIN)");
  await assertNoBrowserProcesses("close(RUN_MAIN) 后");

  const runA = newRunId("inflight-a");
  const runB = newRunId("concurrent-b");
  const runC = newRunId("recover-c");
  const before = w.fixture.requests.length;
  const inflight = act(runA, "navigate", { url: PAGE.slow });
  await waitUntil(
    () => w.fixture.requests.slice(before).some((r) => r.path === "/slow"),
    "runId-A 的 /slow 请求已到达固件代理（动作在途）",
    20_000,
  );

  await assert.rejects(
    () => act(runB, "snapshot"),
    (err: unknown) => {
      assert.ok(err instanceof BrowserClientError, "并发 runId-B 应抛 BrowserClientError");
      assert.equal(err.kind, "busy", "并发 runId-B 应映射为 busy");
      assert.equal(err.status, 409);
      return true;
    },
    "在途 runId-A 期间另一 runId-B 应被拒",
  );

  const a = assertOk(await inflight, "runId-A 在途动作最终成功");
  assert.equal(a.finalUrl, PAGE.slow);

  assert.deepEqual(await w.client.close(runA), { ok: true }, "close(runId-A)");
  await assertNoBrowserProcesses("close(runId-A) 后");

  await assert.rejects(
    () => act(runA, "snapshot"),
    (err: unknown) => {
      assert.ok(err instanceof BrowserClientError);
      assert.equal(err.kind, "stale_run", "close 后同一 runId 应映射为 stale_run");
      assert.equal(err.status, 409);
      return true;
    },
    "close 后同一 runId-A 应得 stale_run",
  );

  const cookieBefore = w.fixture.requests.length;
  const c = assertOk(await act(runC, "navigate", { url: PAGE.cookieCheck }), "新 runId-C navigate /cookie-check");
  assert.equal(c.finalUrl, PAGE.cookieCheck);
  await waitUntil(() => w.fixture.requests.length > cookieBefore, "固件代理收到 runId-C 的 /cookie-check", 5_000);
  const cCookie = w.fixture.requests.filter((r) => r.path === "/cookie-check").at(-1)!.cookie;
  assert.match(cCookie, new RegExp(E2E_COOKIES.persistent.value), "新 runId-C 仍应携带 storage-state 的持久 Cookie");
  assert.match(cCookie, new RegExp(E2E_COOKIES.session.value), "新 runId-C 仍应携带 storage-state 的会话 Cookie");
  lastActiveRunId = runC;
  await assertNoZombies("E1 结束前");
});

// ───────────────────────── F. 宿主集成链路 ─────────────────────────

test("F 宿主集成：真实 BrowserClient + BrowserSandboxSink + createBrowserTool（仅 stub 子代理 LLM）分片 / 脱敏 / verifiedFinalUrls / 轮末清场", async () => {
  assert.ok(world, "world 应已就绪");
  await runHostIntegration(world!, { previousRunId: lastActiveRunId, assertNoBrowserProcesses });
});
