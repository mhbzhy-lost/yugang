import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  buildDockerExecArgs,
  filterStorageStateByDomains,
  formatProfileListSummary,
  formatStorageStateSummary,
  listProfilesInContainer,
  parseExternalCookiesInput,
  pushStorageStateToContainer,
  revokeSharedDomainInContainer,
  summarizeStorageState,
  validateStorageState,
} from "../src/browser/login-sync.ts";
import { REPO_ROOT } from "../src/paths.ts";
import { parseBrowserLoginArgs } from "../scripts/browser-login.ts";

const SECRET_COOKIE = "super_secret_cookie_value_9f3a1c";
const SECRET_LOCAL_STORAGE = "secret_localstorage_token_7e2b4d";
const SECRET_IDB = "secret_indexeddb_refresh_8a1d0f";
const FAKE_TOKEN = "browser_server_secret_token_do_not_leak";
const EXT_SECRET = "ext_import_secret_ipb_pass_hash_5c9d2e";

function makeSampleStorageState() {
  return {
    cookies: [
      {
        name: "session_id",
        value: SECRET_COOKIE,
        domain: ".Example.COM",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax" as const,
      },
      {
        name: "pref",
        value: "dark_secret_pref_value",
        domain: "api.example.com",
        path: "/",
        expires: 1_900_000_000,
      },
    ],
    origins: [
      {
        origin: "https://app.Sub.ORG:8443",
        localStorage: [
          { name: "auth_token", value: SECRET_LOCAL_STORAGE },
        ],
        indexedDB: [
          {
            name: "firebaseLocalStorageDb",
            stores: [{ name: "firebaseLocalStorage", records: [{ key: "k", value: SECRET_IDB }] }],
          },
        ],
      },
    ],
  };
}

test("validateStorageState: 接收合法 Playwright storageState({ indexedDB: true }) 并拒绝畸形载荷", () => {
  const valid = validateStorageState(makeSampleStorageState());
  assert.equal(valid.cookies.length, 2);
  assert.equal(valid.origins.length, 1);

  const minimal = validateStorageState({ cookies: [] });
  assert.deepEqual(minimal, { cookies: [], origins: [] });

  const invalidCases: unknown[] = [
    null,
    undefined,
    "not-an-object",
    [],
    {},
    { cookies: "bad" },
    { cookies: [], origins: {} },
    { cookies: [{ name: "", value: SECRET_COOKIE, domain: "example.com" }] },
    { cookies: [{ name: "sid", value: 123, domain: "example.com" }] },
    { cookies: [{ name: "sid", value: SECRET_COOKIE, domain: "" }] },
    { cookies: [], origins: [{ origin: "", localStorage: [] }] },
    {
      cookies: [],
      origins: [{ origin: "https://example.com", localStorage: [{ name: "k", value: 42 }] }],
    },
    {
      cookies: [],
      origins: [{ origin: "https://example.com", localStorage: "bad" }],
    },
  ];

  for (const payload of invalidCases) {
    assert.throws(
      () => validateStorageState(payload),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(!msg.includes(SECRET_COOKIE), "错误消息不应泄露 cookie 值");
        return true;
      },
    );
  }
});

test("summarizeStorageState & formatStorageStateSummary: 统计去重域名与数量且零明文泄露", () => {
  const state = validateStorageState(makeSampleStorageState());
  const summary = summarizeStorageState(state);

  assert.deepEqual(summary, {
    domains: ["api.example.com", "app.sub.org", "example.com"],
    cookieCount: 2,
    originCount: 1,
  });

  const jsonOut = JSON.stringify(summary);
  const textOut = formatStorageStateSummary({
    persona: "alice",
    ...summary,
  });

  for (const out of [jsonOut, textOut]) {
    assert.ok(!out.includes(SECRET_COOKIE), "输出绝不能包含 cookie 明文");
    assert.ok(!out.includes("dark_secret_pref_value"), "输出绝不能包含次要 cookie 明文");
    assert.ok(!out.includes(SECRET_LOCAL_STORAGE), "输出绝不能包含 localStorage 明文");
    assert.ok(!out.includes(SECRET_IDB), "输出绝不能包含 indexedDB 明文");
  }

  assert.match(textOut, /alice/);
  assert.match(textOut, /example\.com/);
  assert.match(textOut, /2/);
  assert.match(textOut, /1/);
});

test("buildDockerExecArgs: 支持本机与 --ssh macmini 且不将 token/cookie 放入命令行参数", () => {
  const local = buildDockerExecArgs({});
  assert.equal(local.cmd, "docker");
  assert.deepEqual(local.args.slice(0, 6), [
    "compose",
    "exec",
    "-T",
    "browser",
    "node",
    "-e",
  ]);
  assert.equal(local.args.length, 7);
  assert.match(local.args[6], /BROWSER_SERVER_TOKEN/);
  assert.match(local.args[6], /127\.0\.0\.1/);
  assert.match(local.args[6], /\/profile\/import-storage-state/);

  const remote = buildDockerExecArgs({ sshHost: "macmini" });
  assert.equal(remote.cmd, "ssh");
  assert.deepEqual(remote.args.slice(0, 10), [
    "macmini",
    "--",
    "docker",
    "compose",
    "-f",
    "~/yugang/compose.yaml",
    "exec",
    "-T",
    "browser",
    "node",
  ]);
  assert.equal(remote.args[10], "-e");
  assert.equal(remote.args.length, 12);
  assert.ok(remote.args[11].startsWith("'") && remote.args[11].endsWith("'"));
  assert.match(remote.args[11], /BROWSER_SERVER_TOKEN/);
  assert.match(remote.args[11], /\/profile\/import-storage-state/);
  // 确保单引号包裹内无额外裸单引号导致远程 shell 截断
  const inner = remote.args[11].slice(1, -1);
  assert.ok(!inner.includes("'"), "远程内联脚本不应包含裸单引号");

  assert.throws(() => buildDockerExecArgs({ sshHost: "-oProxyCommand=evil" }));
  assert.throws(() => buildDockerExecArgs({ sshHost: "macmini; rm -rf /" }));
  assert.throws(() => buildDockerExecArgs({ tokenEnv: "BAD;ENV" }));
});

test("pushStorageStateToContainer: 经 stdin 投递且不泄露凭据，处理 200 / 409 busy / 401 / 进程失败", async () => {
  const state = validateStorageState(makeSampleStorageState());

  await assert.rejects(
    () =>
      pushStorageStateToContainer({
        persona: "../escape",
        storageState: state,
        runExec: async () => {
          throw new Error("should not execute");
        },
      }),
    /非法 persona|persona/,
  );

  let capturedCmd = "";
  let capturedArgs: readonly string[] = [];
  let capturedStdin = "";

  const okSummary = await pushStorageStateToContainer({
    persona: "qwen",
    storageState: state,
    sshHost: "macmini",
    token: FAKE_TOKEN,
    runExec: async (cmd, args, stdin) => {
      capturedCmd = cmd;
      capturedArgs = args;
      capturedStdin = stdin;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: 200,
          body: JSON.stringify({
            ok: true,
            persona: "qwen",
            domains: ["api.example.com", "app.sub.org", "example.com"],
            cookieCount: 2,
            originCount: 1,
          }),
        }),
        stderr: "",
      };
    },
  });

  assert.equal(capturedCmd, "ssh");
  const cliJoined = [capturedCmd, ...capturedArgs].join(" ");
  assert.ok(!cliJoined.includes(FAKE_TOKEN), "CLI 参数绝不能包含 token");
  assert.ok(!cliJoined.includes(SECRET_COOKIE), "CLI 参数绝不能包含 cookie");
  assert.ok(!cliJoined.includes(SECRET_LOCAL_STORAGE), "CLI 参数绝不能包含 localStorage");

  const parsedStdin = JSON.parse(capturedStdin) as { persona: string; storageState: unknown };
  assert.equal(parsedStdin.persona, "qwen");
  assert.deepEqual(parsedStdin.storageState, state);

  assert.equal(okSummary.ok, true);
  assert.equal(okSummary.persona, "qwen");
  assert.equal(okSummary.cookieCount, 2);
  assert.equal(okSummary.originCount, 1);

  await assert.rejects(
    () =>
      pushStorageStateToContainer({
        persona: "qwen",
        storageState: state,
        runExec: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ status: 409, body: JSON.stringify({ ok: false, error: "busy" }) }),
          stderr: "",
        }),
      }),
    /409|忙|busy|重试/,
  );

  await assert.rejects(
    () =>
      pushStorageStateToContainer({
        persona: "qwen",
        storageState: state,
        token: FAKE_TOKEN,
        runExec: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ status: 401, body: JSON.stringify({ ok: false, error: "unauthorized" }) }),
          stderr: "",
        }),
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /401|鉴权|BROWSER_SERVER_TOKEN/);
      assert.ok(!msg.includes(FAKE_TOKEN), "鉴权失败提示不得泄露 token");
      return true;
    },
  );

  await assert.rejects(
    () =>
      pushStorageStateToContainer({
        persona: "qwen",
        storageState: state,
        runExec: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: "service \"browser\" is not running",
        }),
      }),
    /is not running|失败/,
  );
});

test("parseBrowserLoginArgs: 校验必填 --persona 与可选参数，拒绝越权路径与非法 URL", () => {
  const parsed = parseBrowserLoginArgs([
    "--persona",
    "qwen",
    "--url",
    "https://example.com/login",
    "--proxy",
    "http://127.0.0.1:7897",
    "--ssh",
    "macmini",
  ]);
  assert.equal(parsed.help, false);
  assert.equal(parsed.persona, "qwen");
  assert.equal(parsed.url, "https://example.com/login");
  assert.equal(parsed.proxy, "http://127.0.0.1:7897/");
  assert.equal(parsed.sshHost, "macmini");

  const helpOnly = parseBrowserLoginArgs(["--help"]);
  assert.equal(helpOnly.help, true);

  assert.throws(() => parseBrowserLoginArgs([]));
  assert.throws(() => parseBrowserLoginArgs(["--persona", "../evil"]));
  assert.throws(() => parseBrowserLoginArgs(["--persona", "qwen", "--url", "file:///etc/passwd"]));
  assert.throws(() => parseBrowserLoginArgs(["--persona", "qwen", "--unknown"]));
});

test("parseBrowserLoginArgs: 支持 --shared / --domains / --list / --revoke 并拦截互斥或非法组合", () => {
  const shared = parseBrowserLoginArgs([
    "--shared",
    "--url",
    "https://example.com",
    "--domains",
    "example.com,sub.foo.com",
    "--domains",
    "Bar.com",
  ]);
  assert.equal(shared.shared, true);
  assert.equal(shared.persona, undefined);
  assert.equal(shared.url, "https://example.com/");
  assert.deepEqual(shared.domains, ["bar.com", "example.com", "sub.foo.com"]);

  const list = parseBrowserLoginArgs(["--list", "--ssh", "macmini"]);
  assert.equal(list.list, true);
  assert.equal(list.sshHost, "macmini");

  const revoke = parseBrowserLoginArgs(["--shared", "--revoke", "Example.com", "--ssh", "macmini"]);
  assert.equal(revoke.shared, true);
  assert.equal(revoke.revoke, "example.com");
  assert.equal(revoke.sshHost, "macmini");

  // 互斥/非法组合
  assert.throws(() => parseBrowserLoginArgs(["--shared", "--persona", "默认"]));
  assert.throws(() => parseBrowserLoginArgs(["--persona", "_shared"]));
  assert.throws(() => parseBrowserLoginArgs(["--revoke", "example.com"]));
  assert.throws(() => parseBrowserLoginArgs(["--list", "--shared"]));
  assert.throws(() => parseBrowserLoginArgs(["--shared", "--domains", "*.bad.com"]));
  assert.throws(() => parseBrowserLoginArgs(["--shared", "--revoke", "a.com", "--domains", "a.com"]));
  assert.throws(() => parseBrowserLoginArgs(["--shared", "--revoke", "a.com", "--url", "https://a.com"]));
  assert.throws(() => parseBrowserLoginArgs(["--shared", "--revoke", "a.com", "--proxy", "http://127.0.0.1:7897"]));
  assert.throws(() => parseBrowserLoginArgs(["--shared", "--revoke", "a.com", "--revoke", "b.com"]));
});

test("buildDockerExecArgs: 支持白名单多端点并拒绝非法端点，不含任何明文凭据", () => {
  const listCmd = buildDockerExecArgs({
    method: "GET",
    endpoint: "/profile/list",
  });
  assert.equal(listCmd.cmd, "docker");
  assert.match(listCmd.args[6], /\/profile\/list/);
  assert.match(listCmd.args[6], /"GET"/);

  const revokeCmd = buildDockerExecArgs({
    method: "POST",
    endpoint: "/profile/shared/revoke",
    sshHost: "macmini",
  });
  assert.equal(revokeCmd.cmd, "ssh");
  assert.match(revokeCmd.args[11], /\/profile\/shared\/revoke/);
  assert.match(revokeCmd.args[11], /"POST"/);

  const importCmd = buildDockerExecArgs({
    method: "POST",
    endpoint: "/profile/import-storage-state",
  });
  assert.match(importCmd.args[6], /\/profile\/import-storage-state/);

  assert.throws(() =>
    buildDockerExecArgs({
      method: "POST",
      endpoint: "/profile/evil" as never,
    }),
  );
  assert.throws(() =>
    buildDockerExecArgs({
      method: "GET",
      endpoint: "/profile/shared/revoke",
    }),
  );
});

test("pushStorageStateToContainer({ shared: true }): stdin 不含 persona，正确解析 revision 并处理 409/401", async () => {
  const state = validateStorageState(makeSampleStorageState());
  let capturedStdin = "";

  const res = await pushStorageStateToContainer({
    shared: true,
    storageState: state,
    sshHost: "macmini",
    runExec: async (_cmd, _args, stdin) => {
      capturedStdin = stdin;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: 200,
          body: JSON.stringify({
            ok: true,
            shared: true,
            revision: 3,
            domains: ["api.example.com", "app.sub.org", "example.com"],
            cookieCount: 2,
            originCount: 1,
          }),
        }),
        stderr: "",
      };
    },
  });

  const parsed = JSON.parse(capturedStdin) as Record<string, unknown>;
  assert.equal(parsed["shared"], true);
  assert.equal("persona" in parsed, false);
  assert.equal(res.shared, true);
  assert.equal(res.revision, 3);
  assert.equal(res.cookieCount, 2);
  assert.equal(res.originCount, 1);

  await assert.rejects(
    () =>
      pushStorageStateToContainer({
        shared: true,
        storageState: state,
        runExec: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ status: 409, body: JSON.stringify({ ok: false, error: "busy" }) }),
          stderr: "",
        }),
      }),
    /409|忙|busy|重试/,
  );

  await assert.rejects(
    () =>
      pushStorageStateToContainer({
        shared: true,
        storageState: state,
        runExec: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ status: 401, body: JSON.stringify({ ok: false, error: "unauthorized" }) }),
          stderr: "",
        }),
      }),
    /401|鉴权|BROWSER_SERVER_TOKEN/,
  );
});

test("revokeSharedDomainInContainer & listProfilesInContainer & formatProfileListSummary: 正确路由且零明文泄露", async () => {
  let revokeCaptured = "";
  const revokeRes = await revokeSharedDomainInContainer({
    domain: "Example.COM",
    sshHost: "macmini",
    runExec: async (_cmd, args, stdin) => {
      assert.match(args.join(" "), /\/profile\/shared\/revoke/);
      revokeCaptured = stdin;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: 200,
          body: JSON.stringify({
            ok: true,
            domain: "example.com",
            revision: 4,
            removedCookies: 2,
            removedOrigins: 1,
            remainingDomains: ["github.com"],
          }),
        }),
        stderr: "",
      };
    },
  });

  assert.deepEqual(JSON.parse(revokeCaptured), { domain: "example.com" });
  assert.equal(revokeRes.ok, true);
  assert.equal(revokeRes.domain, "example.com");
  assert.equal(revokeRes.revision, 4);
  assert.equal(revokeRes.removedCookies, 2);
  assert.equal(revokeRes.removedOrigins, 1);
  assert.deepEqual(revokeRes.remainingDomains, ["github.com"]);

  const listRes = await listProfilesInContainer({
    sshHost: "macmini",
    runExec: async (_cmd, args, stdin) => {
      assert.match(args.join(" "), /\/profile\/list/);
      assert.equal(stdin, "");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: 200,
          body: JSON.stringify({
            ok: true,
            shared: {
              exists: true,
              revision: 4,
              domains: ["github.com"],
              revokedDomains: { "example.com": 4 },
              updatedAt: "2026-12-14T00:00:00.000Z",
            },
            personas: [
              {
                name: "默认",
                privateDomains: ["x.com"],
                syncedSharedRevision: 3,
                updatedAt: "2026-12-14T00:00:00.000Z",
              },
            ],
          }),
        }),
        stderr: "",
      };
    },
  });

  assert.equal(listRes.ok, true);
  assert.equal(listRes.shared.revision, 4);
  assert.equal(listRes.personas.length, 1);

  const formatted = formatProfileListSummary(listRes);
  assert.match(formatted, /公共凭据池/);
  assert.match(formatted, /github\.com/);
  assert.match(formatted, /example\.com/);
  assert.match(formatted, /默认/);
  assert.match(formatted, /x\.com/);
  assert.ok(!formatted.includes(SECRET_COOKIE));
  assert.ok(!formatted.includes(SECRET_LOCAL_STORAGE));
  assert.ok(!formatted.includes(SECRET_IDB));
});

test("filterStorageStateByDomains: 命中域名为空时返回空集合", () => {
  const state = validateStorageState(makeSampleStorageState());
  const empty = filterStorageStateByDomains(state, ["unmatched.net"]);
  assert.deepEqual(empty, { cookies: [], origins: [] });

  const matched = filterStorageStateByDomains(state, ["example.com"]);
  assert.equal(matched.cookies.length, 2);
  assert.equal(matched.origins.length, 0);
});

function unwrapFishRemoteScript(remoteCmd: string): string {
  assert.ok(remoteCmd.startsWith("/") && remoteCmd.endsWith("'"), "远端命令应以单引号包裹桥接脚本结尾");
  return remoteCmd.slice(remoteCmd.indexOf("'") + 1, -1);
}

test("buildDockerExecArgs({ viaFish }): 经 fish.sh 透传远端命令，默认路径派生自 REPO_ROOT 且命令行零敏感值", () => {
  const fish = buildDockerExecArgs({ viaFish: true });
  assert.equal(fish.cmd, join(REPO_ROOT, ".agents", "skills", "ops", "scripts", "fish.sh"));
  assert.ok(!fish.cmd.includes("~"), "不得写死本机家目录路径");
  assert.equal(fish.args.length, 1);
  const remote = fish.args[0];
  assert.match(remote, /^\/usr\/local\/bin\/docker compose exec -T browser node -e '.*'$/);
  assert.ok(!remote.includes(" -f "), "未传 composeDir 时省略 -f（fish.sh 已默认 cd ~/yugang）");
  assert.match(remote, /\/profile\/import-storage-state/);
  assert.match(remote, /BROWSER_SERVER_TOKEN/);

  // fish.sh 把远端命令交给远端 shell：单引号包裹内不得出现单引号 / 反引号 / $，零转义风险
  const inner = unwrapFishRemoteScript(remote);
  assert.ok(!inner.includes("'"), "桥接脚本不得包含裸单引号");
  assert.ok(!inner.includes("`"), "桥接脚本不得包含反引号");
  assert.ok(!inner.includes("$"), "桥接脚本不得包含 $");

  // 显式 composeDir 时追加 -f（复用 formatRemoteComposeFile 的转义规则）
  const withCompose = buildDockerExecArgs({ viaFish: true, composeDir: "~/other/yugang/" });
  assert.match(
    withCompose.args[0],
    /^\/usr\/local\/bin\/docker compose -f ~\/other\/yugang\/compose\.yaml exec -T browser node -e '/,
  );
  assert.throws(() => buildDockerExecArgs({ viaFish: true, composeDir: "~/bad;dir" }), /composeDir/);

  // fishScriptPath 注入（主要供测试）优先于仓库默认路径
  const injected = buildDockerExecArgs({ viaFish: true, fishScriptPath: "  /injected/fish.sh  " });
  assert.equal(injected.cmd, "/injected/fish.sh");
  assert.equal(injected.args.length, 1);

  // 与 --ssh 互斥；viaFish 为 false 时仍走原通道
  assert.throws(
    () => buildDockerExecArgs({ viaFish: true, sshHost: "macmini" }),
    /--fish 与 --ssh 不能同时指定/,
  );
  assert.equal(buildDockerExecArgs({ viaFish: false, sshHost: "macmini" }).cmd, "ssh");
  assert.equal(buildDockerExecArgs({ sshHost: "macmini" }).cmd, "ssh");

  // 命令行绝不含任何明文凭据
  for (const cmd of [fish, withCompose, injected]) {
    const joined = [cmd.cmd, ...cmd.args].join(" ");
    assert.ok(!joined.includes(FAKE_TOKEN), "CLI 参数绝不能包含 token");
    assert.ok(!joined.includes(SECRET_COOKIE), "CLI 参数绝不能包含 cookie");
    assert.ok(!joined.includes(EXT_SECRET), "CLI 参数绝不能包含外部导入的 cookie");
  }

  // 其它端点同样可经 --fish 透传
  const listViaFish = buildDockerExecArgs({ viaFish: true, method: "GET", endpoint: "/profile/list" });
  assert.match(listViaFish.args[0], /\/profile\/list/);
  assert.match(listViaFish.args[0], /"GET"/);
});

test("--fish 通道端到端: push / list / revoke 透传 viaFish，载荷只走 stdin，并容忍 fish.sh 的 2>&1 噪声", async () => {
  const FISH_SCRIPT = "/injected/fish.sh";
  const state = validateStorageState(makeSampleStorageState());
  // fish.sh 默认分支给远端命令追加 2>&1：docker compose 告警会混在桥接 JSON 之前
  const NOISE = 'time="2026-12-14T00:00:00Z" level=warning msg="the attribute `version` is obsolete"';

  let capturedCmd = "";
  let capturedArgs: readonly string[] = [];
  let capturedStdin = "";
  const pushed = await pushStorageStateToContainer({
    shared: true,
    storageState: state,
    viaFish: true,
    fishScriptPath: FISH_SCRIPT,
    composeDir: "~/other/yugang",
    runExec: async (cmd, args, stdin) => {
      capturedCmd = cmd;
      capturedArgs = args;
      capturedStdin = stdin;
      return {
        exitCode: 0,
        stdout: `${NOISE}\n${JSON.stringify({
          status: 200,
          body: JSON.stringify({ ok: true, shared: true, revision: 5, domains: ["example.com"], cookieCount: 2, originCount: 1 }),
        })}`,
        stderr: "",
      };
    },
  });

  assert.equal(capturedCmd, FISH_SCRIPT);
  assert.equal(capturedArgs.length, 1);
  assert.match(
    capturedArgs[0],
    /^\/usr\/local\/bin\/docker compose -f ~\/other\/yugang\/compose\.yaml exec -T browser node -e '/,
  );
  assert.match(capturedArgs[0], /\/profile\/import-storage-state/);
  const joinedCli = [capturedCmd, ...capturedArgs].join(" ");
  assert.ok(!joinedCli.includes(SECRET_COOKIE), "CLI 参数绝不能包含 cookie");
  assert.ok(!joinedCli.includes(SECRET_LOCAL_STORAGE), "CLI 参数绝不能包含 localStorage");
  assert.ok(!joinedCli.includes(FAKE_TOKEN), "CLI 参数绝不能包含 token");
  const parsedStdin = JSON.parse(capturedStdin) as { shared: boolean; storageState: unknown };
  assert.equal(parsedStdin.shared, true);
  assert.deepEqual(parsedStdin.storageState, state);
  assert.equal(pushed.ok, true);
  assert.equal(pushed.revision, 5);
  assert.equal(pushed.cookieCount, 2);

  // 409 busy 经 --fish 通道同样转为可读错误
  await assert.rejects(
    () =>
      pushStorageStateToContainer({
        shared: true,
        storageState: state,
        viaFish: true,
        fishScriptPath: FISH_SCRIPT,
        runExec: async () => ({
          exitCode: 0,
          stdout: `${NOISE}\n${JSON.stringify({ status: 409, body: JSON.stringify({ ok: false, error: "busy" }) })}`,
          stderr: "",
        }),
      }),
    /409|忙|busy|重试/,
  );

  // 远端进程失败：stderr 已被 2>&1 并入 stdout，错误信息取 stdout 且不含载荷明文
  await assert.rejects(
    () =>
      pushStorageStateToContainer({
        persona: "qwen",
        storageState: state,
        viaFish: true,
        fishScriptPath: FISH_SCRIPT,
        runExec: async () => ({
          exitCode: 1,
          stdout: 'service "browser" is not running',
          stderr: "",
        }),
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /is not running|失败/);
      assert.ok(!msg.includes(SECRET_COOKIE), "失败提示不得泄露 cookie");
      return true;
    },
  );

  // 噪声里没有可解析信封时仍 fail-closed
  await assert.rejects(
    () =>
      listProfilesInContainer({
        viaFish: true,
        fishScriptPath: FISH_SCRIPT,
        runExec: async () => ({ exitCode: 0, stdout: `${NOISE}\nnot-json`, stderr: "" }),
      }),
    /格式异常/,
  );

  const listRes = await listProfilesInContainer({
    viaFish: true,
    fishScriptPath: FISH_SCRIPT,
    runExec: async (cmd, args, stdin) => {
      assert.equal(cmd, FISH_SCRIPT);
      assert.equal(args.length, 1);
      assert.match(args[0], /^\/usr\/local\/bin\/docker compose exec -T browser node -e '/);
      assert.match(args[0], /\/profile\/list/);
      assert.match(args[0], /"GET"/);
      assert.equal(stdin, "");
      return {
        exitCode: 0,
        stdout: `${NOISE}\n${JSON.stringify({
          status: 200,
          body: JSON.stringify({
            ok: true,
            shared: { exists: true, revision: 5, domains: ["example.com"], revokedDomains: {}, updatedAt: "2026-12-14T00:00:00.000Z" },
            personas: [{ name: "默认", privateDomains: [], syncedSharedRevision: 5, updatedAt: "2026-12-14T00:00:00.000Z" }],
          }),
        })}`,
        stderr: "",
      };
    },
  });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.shared.revision, 5);
  assert.equal(listRes.personas.length, 1);
  assert.match(formatProfileListSummary(listRes), /example\.com/);

  const revokeRes = await revokeSharedDomainInContainer({
    domain: "Example.com",
    viaFish: true,
    fishScriptPath: FISH_SCRIPT,
    runExec: async (cmd, args, stdin) => {
      assert.equal(cmd, FISH_SCRIPT);
      assert.match(args[0], /\/profile\/shared\/revoke/);
      assert.match(args[0], /"POST"/);
      assert.deepEqual(JSON.parse(stdin), { domain: "example.com" });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: 200,
          body: JSON.stringify({ ok: true, domain: "example.com", revision: 6, removedCookies: 2, removedOrigins: 0, remainingDomains: [] }),
        }),
        stderr: "",
      };
    },
  });
  assert.equal(revokeRes.ok, true);
  assert.equal(revokeRes.revision, 6);
  assert.equal(revokeRes.removedCookies, 2);
});

test("parseExternalCookiesInput: 兼容 Playwright storageState（expirationDate / 大小写 sameSite）并规范化", () => {
  const raw = `${"\uFEFF"}  ${JSON.stringify({
    cookies: [
      { name: "sid", value: EXT_SECRET, domain: ".example.com", path: "/", expirationDate: 1_900_000_000.87, httpOnly: true, secure: true, sameSite: "strict", partitionKey: "ignored" },
      { name: "pref", value: "pref-value", domain: "example.com", path: "/", expires: 1_800_000_000.5, httpOnly: false, secure: false, sameSite: "None" },
      { name: "sess", value: "sess-value", domain: "example.com", path: "/app", httpOnly: false, secure: false, sameSite: "Lax" },
      { name: "neg", value: "neg", domain: "example.com", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "NONE" },
    ],
    origins: [{ origin: "https://example.com", localStorage: [{ name: "k", value: "v" }] }],
  })}\n`;
  const state = parseExternalCookiesInput(raw);

  assert.deepEqual(state.cookies[0], {
    name: "sid",
    value: EXT_SECRET,
    domain: ".example.com",
    path: "/",
    expires: 1_900_000_000,
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
  });
  // Playwright 的 expires 同样向下取整；None 但非 secure 降为 Lax
  assert.equal(state.cookies[1].expires, 1_800_000_000);
  assert.equal(state.cookies[1].sameSite, "Lax");
  // 会话 Cookie（缺失 / 负数过期）→ -1；大小写无关的 NONE + secure → None
  assert.equal(state.cookies[2].expires, -1);
  assert.equal(state.cookies[2].sameSite, "Lax");
  assert.equal(state.cookies[3].expires, -1);
  assert.equal(state.cookies[3].sameSite, "None");
  // 非白名单字段不透传
  assert.ok(!("partitionKey" in state.cookies[0]));
  assert.ok(!("expirationDate" in state.cookies[0]));
  assert.equal(state.origins.length, 1);
  assert.equal(state.origins[0].origin, "https://example.com");

  // origins 缺省时补空数组
  const noOrigins = parseExternalCookiesInput(JSON.stringify({ cookies: [{ name: "a", value: "b", domain: "x.com" }] }));
  assert.deepEqual(noOrigins.origins, []);
  assert.deepEqual(noOrigins.cookies[0], {
    name: "a",
    value: "b",
    domain: "x.com",
    path: "/",
    expires: -1,
    httpOnly: false,
    secure: false,
    sameSite: "Lax",
  });
});

test("parseExternalCookiesInput: 兼容开源 Cookie-Editor JSON 数组（expirationDate / expires / sameSite no_restriction）", () => {
  const state = parseExternalCookiesInput(
    JSON.stringify([
      {
        domain: ".e-hentai.org",
        expirationDate: 1_950_000_000.123,
        hostOnly: false,
        httpOnly: false,
        name: "ipb_member_id",
        path: "/",
        sameSite: "no_restriction",
        secure: true,
        session: false,
        storeId: "0",
        value: "1234567",
      },
      {
        domain: ".e-hentai.org",
        hostOnly: false,
        httpOnly: true,
        name: "ipb_pass_hash",
        path: "/",
        sameSite: "lax",
        secure: true,
        session: true,
        storeId: "0",
        value: EXT_SECRET,
      },
      {
        domain: "exhentai.org",
        expires: "1950000000",
        hostOnly: true,
        httpOnly: true,
        name: "igneous",
        path: "/",
        sameSite: "unspecified",
        secure: false,
        storeId: "0",
        value: "igneous-value",
      },
    ]),
  );

  assert.deepEqual(state.origins, []);
  assert.equal(state.cookies.length, 3);
  assert.deepEqual(state.cookies[0], {
    name: "ipb_member_id",
    value: "1234567",
    domain: ".e-hentai.org",
    path: "/",
    expires: 1_950_000_000,
    httpOnly: false,
    secure: true,
    sameSite: "None",
  });
  // no_restriction + secure → None；session（无 expirationDate）→ -1；小写 lax → Lax
  assert.equal(state.cookies[1].expires, -1);
  assert.equal(state.cookies[1].sameSite, "Lax");
  assert.equal(state.cookies[1].httpOnly, true);
  // 缺 expirationDate 时回落到 expires；unspecified → Lax；no_restriction 但非 secure → Lax
  assert.deepEqual(state.cookies[2], {
    name: "igneous",
    value: "igneous-value",
    domain: "exhentai.org",
    path: "/",
    expires: 1_950_000_000,
    httpOnly: true,
    secure: false,
    sameSite: "Lax",
  });
  // Cookie-Editor 专有字段不透传
  for (const cookie of state.cookies) {
    assert.ok(!("hostOnly" in cookie));
    assert.ok(!("session" in cookie));
    assert.ok(!("storeId" in cookie));
  }

  // 空数组合法（由调用方决定跳过推送）
  assert.deepEqual(parseExternalCookiesInput("[]"), { cookies: [], origins: [] });
});

test("parseExternalCookiesInput: 兼容 Netscape cookies.txt（#HttpOnly_ 前缀、注释与空行、Tab 分 7 列）", () => {
  const text = [
    "# Netscape HTTP Cookie File",
    "# https://curl.se/docs/http-cookies.html",
    "",
    `#HttpOnly_.e-hentai.org\tTRUE\t/\tTRUE\t1950000000\tipb_pass_hash\t${EXT_SECRET}`,
    ".e-hentai.org\tTRUE\t/\tFALSE\t0\tsess\tabc",
    "exhentai.org\tFALSE\t/home\ttrue\t1950000000.9\tigneous\tval\twith\ttabs",
    "   ",
    "# trailing comment",
    "",
  ].join("\r\n");
  const state = parseExternalCookiesInput(text);

  assert.deepEqual(state.origins, []);
  assert.equal(state.cookies.length, 3);
  assert.deepEqual(state.cookies[0], {
    name: "ipb_pass_hash",
    value: EXT_SECRET,
    domain: ".e-hentai.org",
    path: "/",
    expires: 1_950_000_000,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  });
  // 会话 Cookie（expires=0）→ -1；#HttpOnly_ 前缀已剥离且仅作用于该行
  assert.equal(state.cookies[1].expires, -1);
  assert.equal(state.cookies[1].httpOnly, false);
  assert.equal(state.cookies[1].secure, false);
  assert.equal(state.cookies[1].domain, ".e-hentai.org");
  // secure 大小写无关；浮点过期向下取整；值内多余 Tab 按原样保留
  assert.equal(state.cookies[2].secure, true);
  assert.equal(state.cookies[2].expires, 1_950_000_000);
  assert.equal(state.cookies[2].value, "val\twith\ttabs");
  assert.equal(state.cookies[2].path, "/home");

  // 解析结果可直接交给域名过滤
  const filtered = filterStorageStateByDomains(state, ["e-hentai.org"]);
  assert.equal(filtered.cookies.length, 2);

  // 兼容纯 LF 换行
  const lf = parseExternalCookiesInput("a.com\tFALSE\t/\tFALSE\t1700000000\tk\tv");
  assert.equal(lf.cookies[0].value, "v");
});

test("parseExternalCookiesInput: 识别闭源加密导出并给出可操作提示，非法输入报错且绝不回显秘密", () => {
  // Hotcleaner Cookie Editor 加密包装 { url, version, data }
  assert.throws(
    () => parseExternalCookiesInput(JSON.stringify({ url: "https://example.com", version: "1.0.0", data: `U2FsdGVkX1-${EXT_SECRET}` })),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /加密格式|不含明文 cookies 数组/);
      assert.match(msg, /取消密码加密/);
      assert.match(msg, /cgagnier/);
      assert.ok(!msg.includes(EXT_SECRET), "错误信息不得回显原始正文");
      return true;
    },
  );

  const invalidInputs: unknown[] = [
    "",
    "   \n\t ",
    null,
    undefined,
    12345,
    {},
    `this is not json nor cookies.txt ${EXT_SECRET}`,
    `[${EXT_SECRET}]`,
    JSON.stringify("just-a-string"),
    JSON.stringify({ cookies: "bad", note: EXT_SECRET }),
    JSON.stringify({ foo: EXT_SECRET }),
    JSON.stringify([{ domain: "example.com", value: EXT_SECRET }]),
    JSON.stringify([{ name: "a", domain: "example.com" }]),
    JSON.stringify([{ name: "", value: EXT_SECRET, domain: "example.com" }]),
    JSON.stringify([{ name: "a", value: EXT_SECRET, domain: "" }]),
    JSON.stringify([{ name: "a", value: EXT_SECRET }]),
    JSON.stringify({
      cookies: [{ name: "a", value: EXT_SECRET, domain: "example.com" }],
      origins: [{ origin: "", localStorage: [] }],
    }),
    `only one\tfield ${EXT_SECRET}`,
    `a.com\tTRUE\t/\tTRUE\t1700000000\tname-only`,
    `# only a comment ${EXT_SECRET}\n#\n`,
  ];
  for (const bad of invalidInputs) {
    assert.throws(
      () => parseExternalCookiesInput(bad as string),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.length > 0, "必须给出可读错误");
        assert.ok(!msg.includes(EXT_SECRET), `错误信息不得回显原始正文: ${JSON.stringify(bad)}`);
        return true;
      },
      `应拒绝非法输入: ${JSON.stringify(bad)}`,
    );
  }

  // cookies.txt 坏行提示定位到行号（不回显内容）
  assert.throws(() => parseExternalCookiesInput("# header\na.com\tTRUE\t/"), /第 2 行/);
  // 只有注释 / 空行的 cookies.txt 视为空
  assert.throws(() => parseExternalCookiesInput("# a\n\n# b"), /为空|没有有效数据行/);

  // Netscape cookies.txt 末行为空值 Cookie（以 \t\n 或 \t 结尾）时，不得被全文 trim() 剥掉第 7 列分隔符
  for (const suffix of ["\t\n", "\t"]) {
    const netscapeEmptyLast = [
      "# Netscape HTTP Cookie File",
      ".e-hentai.org\tTRUE\t/\tTRUE\t1950000000\tipb_member_id\t12345",
      `.e-hentai.org\tTRUE\t/\tFALSE\t1950000000\tyay${suffix}`,
    ].join("\n");
    const parsed = parseExternalCookiesInput(netscapeEmptyLast);
    assert.equal(parsed.cookies.length, 2);
    assert.equal(parsed.cookies[1]?.name, "yay");
    assert.equal(parsed.cookies[1]?.value, "");
  }
});

test("parseBrowserLoginArgs: 新增 --fish / --from-file / --from-clipboard / --delete-file / --channel 并拦截互斥与缺参", () => {
  // 通道：--fish 与 --ssh 互斥，缺省两者都不启用
  const fishList = parseBrowserLoginArgs(["--fish", "--list"]);
  assert.equal(fishList.viaFish, true);
  assert.equal(fishList.sshHost, undefined);
  assert.equal(fishList.list, true);
  assert.equal(fishList.channel, undefined);
  assert.equal(fishList.fromFile, undefined);
  assert.equal(fishList.fromClipboard, false);
  assert.equal(fishList.deleteFile, false);
  assert.equal(parseBrowserLoginArgs(["--list"]).viaFish, false);
  assert.equal(parseBrowserLoginArgs(["--list", "--ssh", "macmini"]).viaFish, false);

  // 外部导入：--from-file + --delete-file + --domains + --fish
  const fromFile = parseBrowserLoginArgs([
    "--shared",
    "--from-file",
    " /tmp/cookies.json ",
    "--delete-file",
    "--domains",
    "e-hentai.org",
    "--fish",
  ]);
  assert.equal(fromFile.shared, true);
  assert.equal(fromFile.fromFile, "/tmp/cookies.json");
  assert.equal(fromFile.deleteFile, true);
  assert.equal(fromFile.fromClipboard, false);
  assert.deepEqual(fromFile.domains, ["e-hentai.org"]);
  assert.equal(fromFile.viaFish, true);
  assert.equal(fromFile.url, undefined);
  assert.equal(fromFile.proxy, undefined);
  assert.equal(fromFile.channel, undefined);

  // 外部导入：--from-clipboard 也可走 --ssh，且不带 --delete-file
  const fromClipboard = parseBrowserLoginArgs(["--persona", "默认", "--from-clipboard", "--ssh", "macmini"]);
  assert.equal(fromClipboard.persona, "默认");
  assert.equal(fromClipboard.fromClipboard, true);
  assert.equal(fromClipboard.fromFile, undefined);
  assert.equal(fromClipboard.deleteFile, false);
  assert.equal(fromClipboard.viaFish, false);
  assert.equal(fromClipboard.sshHost, "macmini");

  // --channel：去首尾空白，按 /^[a-zA-Z0-9_-]{1,32}$/ 校验
  assert.equal(parseBrowserLoginArgs(["--persona", "qwen", "--channel", "chrome"]).channel, "chrome");
  assert.equal(parseBrowserLoginArgs(["--persona", "qwen", "--channel", " msedge-beta_1 "]).channel, "msedge-beta_1");

  const invalid: string[][] = [
    ["--fish", "--ssh", "macmini", "--list"],
    ["--shared", "--from-file", "/tmp/a.json", "--from-clipboard"],
    ["--shared", "--delete-file"],
    ["--shared", "--from-clipboard", "--delete-file"],
    ["--persona", "qwen", "--delete-file"],
    ["--list", "--from-file", "/tmp/a.json"],
    ["--list", "--from-clipboard"],
    ["--shared", "--revoke", "a.com", "--from-file", "/tmp/a.json"],
    ["--shared", "--revoke", "a.com", "--from-clipboard"],
    ["--shared", "--from-file", "/tmp/a.json", "--url", "https://a.com"],
    ["--shared", "--from-file", "/tmp/a.json", "--proxy", "http://127.0.0.1:7897"],
    ["--shared", "--from-file", "/tmp/a.json", "--channel", "chrome"],
    ["--persona", "qwen", "--from-clipboard", "--url", "https://a.com"],
    ["--persona", "qwen", "--from-clipboard", "--proxy", "http://127.0.0.1:7897"],
    ["--persona", "qwen", "--from-clipboard", "--channel", "chrome"],
    ["--from-file", "/tmp/a.json"],
    ["--from-clipboard"],
    ["--from-file", "/tmp/a.json", "--list"],
    ["--list", "--channel", "chrome"],
    ["--shared", "--revoke", "a.com", "--channel", "chrome"],
    ["--persona", "qwen", "--channel", "bad channel!"],
    ["--persona", "qwen", "--channel", "a".repeat(33)],
    ["--persona", "qwen", "--channel", ""],
    ["--persona", "qwen", "--channel"],
    ["--shared", "--from-file"],
    ["--shared", "--from-file", "-bad"],
    ["--shared", "--from-file", ""],
    ["--shared", "--from-file", "/tmp/a.json", "--from-file", "/tmp/b.json"],
  ];
  for (const argv of invalid) {
    assert.throws(
      () => parseBrowserLoginArgs(argv),
      (err: unknown) => err instanceof Error && err.message.length > 0,
      `应拒绝: ${argv.join(" ")}`,
    );
  }

  // 互斥提示必须点名冲突项，便于操作者直接修正
  assert.throws(
    () => parseBrowserLoginArgs(["--fish", "--ssh", "macmini", "--list"]),
    /--fish 与 --ssh 不能同时指定/,
  );
  assert.throws(
    () => parseBrowserLoginArgs(["--shared", "--from-file", "/tmp/a.json", "--from-clipboard"]),
    /--from-file 与 --from-clipboard 不能同时指定/,
  );
  assert.throws(() => parseBrowserLoginArgs(["--shared", "--delete-file"]), /--delete-file 必须搭配 --from-file/);
  assert.throws(() => parseBrowserLoginArgs(["--from-clipboard"]), /必须搭配 --shared 或 --persona/);

  // --help 短路：不做任何互斥校验
  assert.equal(parseBrowserLoginArgs(["--help", "--fish", "--ssh", "x", "--list", "--from-clipboard"]).help, true);
});

