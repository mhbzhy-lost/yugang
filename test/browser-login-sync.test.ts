import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDockerExecArgs,
  filterStorageStateByDomains,
  formatProfileListSummary,
  formatStorageStateSummary,
  listProfilesInContainer,
  pushStorageStateToContainer,
  revokeSharedDomainInContainer,
  summarizeStorageState,
  validateStorageState,
} from "../src/browser/login-sync.ts";
import { parseBrowserLoginArgs } from "../scripts/browser-login.ts";

const SECRET_COOKIE = "super_secret_cookie_value_9f3a1c";
const SECRET_LOCAL_STORAGE = "secret_localstorage_token_7e2b4d";
const SECRET_IDB = "secret_indexeddb_refresh_8a1d0f";
const FAKE_TOKEN = "browser_server_secret_token_do_not_leak";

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

