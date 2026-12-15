import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatStorageStateSummary,
  mergeStorageStatesSimple,
  parseExternalCookiesJson,
  pushStorageStateOverSsh,
  summarizeStorageState,
  validateStorageState,
  writeSharedStorageState,
  type ExecRunner,
  type StorageStatePayload,
} from "../src/browser/login-sync.ts";
import { parseBrowserLoginArgs } from "../scripts/browser-login.ts";

const SECRET_COOKIE = "super_secret_cookie_value_9f3a1c";
const SECRET_LOCAL_STORAGE = "secret_localstorage_token_7e2b4d";
const SECRET_IDB = "secret_indexeddb_refresh_8a1d0f";
const EXT_SECRET = "ext_import_secret_ipb_pass_hash_5c9d2e";
const REMOTE_ROOT = "~/yugang/var/browser-profiles";
const REMOTE_FILE = `${REMOTE_ROOT}/default/storage-state.json`;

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
        domain: "app.sub.org",
        path: "/x",
        expires: 1_900_000_000,
        httpOnly: false,
        secure: false,
        sameSite: "Strict" as const,
      },
    ],
    origins: [
      {
        origin: "https://api.example.com",
        localStorage: [{ name: "token", value: SECRET_LOCAL_STORAGE }],
        indexedDB: [{ name: "db", version: 1, stores: [{ name: "kv", records: [SECRET_IDB] }] }],
      },
    ],
  };
}

/** 站点 A：已持久化的旧登录态（持久 Cookie + localStorage + indexedDB）。 */
function makeSiteAState(): StorageStatePayload {
  return {
    cookies: [
      {
        name: "sid",
        value: "siteA-old",
        domain: ".a.example.com",
        path: "/",
        expires: 1_700_003_600,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "shared",
        value: "from-A",
        domain: ".b.example.com",
        path: "/",
        expires: 1_700_001_000,
        httpOnly: false,
        secure: true,
        sameSite: "Lax",
      },
    ],
    origins: [
      {
        origin: "https://a.example.com",
        localStorage: [
          { name: "theme", value: "dark" },
          { name: "token", value: "a-secret" },
        ],
        indexedDB: [{ name: "dbA", version: 1, stores: [] }],
      },
    ],
  };
}

/** 站点 B：本次新采集的登录态（全部为 `expires: -1` 会话 Cookie）。 */
function makeSiteBState(): StorageStatePayload {
  return {
    cookies: [
      {
        name: "shared",
        value: "from-B-new",
        domain: ".b.example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "None",
      },
      {
        name: "b_session",
        value: "sess-val",
        domain: ".b.example.com",
        path: "/app",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ],
    origins: [
      {
        origin: "https://a.example.com",
        localStorage: [{ name: "token", value: "a-refreshed" }],
        indexedDB: [{ name: "dbA2", version: 1, stores: [] }],
      },
      {
        origin: "https://b.example.com",
        localStorage: [{ name: "uid", value: "42" }],
      },
    ],
  };
}

interface RecordedCall {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly stdin: string;
}

/** 按调用顺序回放的 stub 执行器：记录每次 `ssh` 调用，便于断言「先读后写」与零明文命令行。 */
function makeRecordingRunner(responses: Array<{ exitCode: number; stdout: string; stderr: string }>): {
  calls: RecordedCall[];
  runner: ExecRunner;
} {
  const calls: RecordedCall[] = [];
  const runner: ExecRunner = async (cmd, args, stdin) => {
    const idx = calls.length;
    calls.push({ cmd, args: [...args], stdin });
    const preset = responses[idx];
    if (!preset) throw new Error(`unexpected exec call #${idx + 1}`);
    return preset;
  };
  return { calls, runner };
}

test("validateStorageState: 接收合法 Playwright storageState({ indexedDB: true }) 并拒绝畸形载荷", () => {
  const valid = validateStorageState(makeSampleStorageState());
  assert.equal(valid.cookies.length, 2);
  assert.equal(valid.origins.length, 1);
  // 会话 Cookie 的 expires: -1 原样保留
  assert.equal(valid.cookies[0]?.expires, -1);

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
    { cookies: [{ name: "sid", value: SECRET_COOKIE, domain: "example.com", expires: "soon" }] },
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
    target: join("var", "browser-profiles", "default", "storage-state.json"),
    ...summary,
  });

  for (const out of [jsonOut, textOut]) {
    assert.ok(!out.includes(SECRET_COOKIE), "输出绝不能包含 cookie 明文");
    assert.ok(!out.includes("dark_secret_pref_value"), "输出绝不能包含次要 cookie 明文");
    assert.ok(!out.includes(SECRET_LOCAL_STORAGE), "输出绝不能包含 localStorage 明文");
    assert.ok(!out.includes(SECRET_IDB), "输出绝不能包含 indexedDB 明文");
  }

  assert.match(textOut, /storage-state\.json/);
  assert.match(textOut, /example\.com/);
  assert.match(textOut, /Cookie 数量: 2/);
  assert.match(textOut, /Origin 数量: 1/);
});

test("mergeStorageStatesSimple: 按 (name,domain,path) 合并 Cookie、按 origin 合并 localStorage，保留双方站点与会话 Cookie", () => {
  const existing = makeSiteAState();
  const incoming = makeSiteBState();

  const merged = mergeStorageStatesSimple(existing, incoming);

  // 输入不被改写
  assert.equal(existing.cookies[1]?.value, "from-A");
  assert.equal(incoming.cookies[0]?.expires, -1);

  // Cookie：A 站保留；B 站同键被新值覆盖；会话 Cookie 保持 -1（不做 +90 天提升）；不同 path 互不干扰
  assert.equal(merged.cookies.length, 3);
  const byKey = new Map(merged.cookies.map((c) => [`${c.domain}|${c.path}|${c.name}`, c]));
  assert.equal(byKey.get(".a.example.com|/|sid")?.value, "siteA-old");
  assert.equal(byKey.get(".a.example.com|/|sid")?.expires, 1_700_003_600);
  assert.equal(byKey.get(".b.example.com|/|shared")?.value, "from-B-new");
  assert.equal(byKey.get(".b.example.com|/|shared")?.expires, -1);
  assert.equal(byKey.get(".b.example.com|/|shared")?.sameSite, "None");
  assert.equal(byKey.get(".b.example.com|/app|b_session")?.expires, -1);

  // Origins：同 origin 的 localStorage 按 name 覆盖、indexedDB 按 name 并集；新 origin 整体并入
  assert.equal(merged.origins.length, 2);
  const originA = merged.origins.find((o) => o.origin === "https://a.example.com");
  const originB = merged.origins.find((o) => o.origin === "https://b.example.com");
  assert.ok(originA && originB);
  assert.deepEqual(originA.localStorage, [
    { name: "theme", value: "dark" },
    { name: "token", value: "a-refreshed" },
  ]);
  assert.deepEqual(originA.indexedDB?.map((db) => db.name), ["dbA", "dbA2"]);
  assert.deepEqual(originB.localStorage, [{ name: "uid", value: "42" }]);
  assert.equal(originB.indexedDB, undefined);

  // 无既有登录态时等价于直接采用 incoming（已校验规范化）
  assert.deepEqual(mergeStorageStatesSimple(undefined, incoming), incoming);
});

test("writeSharedStorageState: 原子落盘 0600 / 目录 0700、不留 .tmp、摘要零明文，非 --replace 合并而 --replace 覆盖", () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-login-sync-"));
  try {
    const profileDir = join(tmp, "profiles", "default");

    const first = writeSharedStorageState(makeSiteAState(), { profileDir });
    const filePath = join(profileDir, "storage-state.json");
    assert.equal(first.path, filePath);
    assert.deepEqual(first.summary, { domains: ["a.example.com", "b.example.com"], cookieCount: 2, originCount: 1 });
    assert.equal(statSync(filePath).mode & 0o777, 0o600, "登录态文件必须严格 0600");
    assert.equal(statSync(profileDir).mode & 0o777, 0o700, "新建 profile 目录必须 0700");
    assert.deepEqual(readdirSync(profileDir), ["storage-state.json"], "不得残留 .tmp 临时文件");
    assert.ok(!JSON.stringify(first.summary).includes("siteA-old"), "摘要绝不含 cookie 值");
    assert.equal(validateStorageState(JSON.parse(readFileSync(filePath, "utf8"))).cookies.length, 2);

    // 非 replace：与磁盘上的 A 站合并，保留多站点互补登录态
    const second = writeSharedStorageState(makeSiteBState(), { profileDir });
    const onDisk = validateStorageState(JSON.parse(readFileSync(filePath, "utf8")));
    assert.deepEqual(onDisk.cookies.map((c) => c.name).sort(), ["b_session", "shared", "sid"]);
    assert.equal(second.summary.cookieCount, 3);
    assert.deepEqual(second.summary.domains, ["a.example.com", "b.example.com"]);
    assert.deepEqual(readdirSync(profileDir), ["storage-state.json"]);

    // replace：跳过合并直接覆盖，A 站私有 Cookie 被丢弃
    const third = writeSharedStorageState(makeSiteBState(), { profileDir, replace: true });
    assert.equal(JSON.parse(readFileSync(filePath, "utf8")).cookies.length, 2);
    assert.deepEqual(third.summary.domains, ["a.example.com", "b.example.com"]);

    // 既有文件被人为放宽权限时，再次写入后重新钉回 0600
    chmodSync(filePath, 0o644);
    writeSharedStorageState(makeSiteAState(), { profileDir });
    assert.equal(statSync(filePath).mode & 0o777, 0o600);

    // 既有文件损坏：fail closed 并提示 --replace，不静默覆盖
    writeFileSync(filePath, "{not json");
    assert.throws(() => writeSharedStorageState(makeSiteAState(), { profileDir }), /--replace/);
    assert.equal(readFileSync(filePath, "utf8"), "{not json", "损坏文件不得被静默改写");
    const repaired = writeSharedStorageState(makeSiteAState(), { profileDir, replace: true });
    assert.equal(repaired.summary.cookieCount, 2);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);

    // 空文件视为「无既有登录态」
    writeFileSync(filePath, "");
    const fromEmpty = writeSharedStorageState(makeSiteBState(), { profileDir });
    assert.equal(fromEmpty.summary.cookieCount, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("pushStorageStateOverSsh: 非 --replace 先 cat 远端合并再经 stdin umask 077 + tmp + mv 原子写，命令行零明文", async () => {
  const { calls, runner } = makeRecordingRunner([
    { exitCode: 0, stdout: JSON.stringify(makeSiteAState()), stderr: "" },
    { exitCode: 0, stdout: "", stderr: "" },
  ]);

  const result = await pushStorageStateOverSsh(makeSiteBState(), {
    sshTarget: "macmini",
    remoteRoot: REMOTE_ROOT,
    execRunner: runner,
  });

  assert.equal(calls.length, 2, "必须恰好一次读 + 一次写");

  // 第 1 步：只读远端现有登录态（stdin 为空）
  assert.equal(calls[0]?.cmd, "ssh");
  assert.deepEqual(calls[0]?.args, ["macmini", "--", "cat", REMOTE_FILE]);
  assert.equal(calls[0]?.stdin, "");

  // 第 2 步：远端 sh -c 固定脚本 + 位置参数传目录，stdin 投递合并后的 JSON
  const write = calls[1];
  assert.ok(write);
  assert.equal(write.cmd, "ssh");
  assert.equal(write.args[0], "macmini");
  assert.equal(write.args[1], "--");
  assert.equal(write.args[2], "sh");
  assert.equal(write.args[3], "-c");
  const script = write.args[4] ?? "";
  assert.equal(write.args[5], "sh", "sh -c 的 $0 占位");
  assert.equal(write.args[6], `${REMOTE_ROOT}/default`);
  assert.match(script, /^umask 077 && mkdir -p "\$1" && /);
  assert.match(script, /f="\$1\/storage-state\.json"/);
  assert.match(script, /cat > "\$t"/);
  assert.match(script, /mv -f "\$t" "\$f"/);
  assert.match(script, /chmod 600 "\$f"/);
  assert.equal(script.includes("'"), false, "脚本不得含单引号，保证远端 shell 单引号包裹零转义风险");

  const sent = validateStorageState(JSON.parse(write.stdin));
  assert.deepEqual(sent.cookies.map((c) => c.name).sort(), ["b_session", "shared", "sid"]);
  assert.equal(sent.cookies.find((c) => c.name === "shared")?.expires, -1);
  assert.deepEqual(result.summary.domains, ["a.example.com", "b.example.com"]);
  assert.equal(result.summary.cookieCount, 3);

  for (const call of calls) {
    assert.ok(!call.args.join(" ").includes("from-B-new"), "命令行参数不得出现 cookie 值");
    assert.ok(!call.args.join(" ").includes("sess-val"), "命令行参数不得出现 cookie 值");
  }
});

test("pushStorageStateOverSsh: --replace 跳过读取直接覆盖；远端缺失视为空；读取 / 写入 / 损坏均 fail closed", async () => {
  // --replace：只写不读
  const replaceRun = makeRecordingRunner([{ exitCode: 0, stdout: "", stderr: "" }]);
  const replaced = await pushStorageStateOverSsh(makeSiteBState(), {
    sshTarget: "macmini",
    remoteRoot: REMOTE_ROOT,
    replace: true,
    execRunner: replaceRun.runner,
  });
  assert.equal(replaceRun.calls.length, 1);
  assert.equal(replaceRun.calls[0]?.args[2], "sh");
  assert.equal(JSON.parse(replaceRun.calls[0]?.stdin ?? "").cookies.length, 2);
  assert.equal(replaced.summary.cookieCount, 2);

  // 远端文件不存在（cat 非 0 且 stderr 提示 No such file）→ 视为无既有登录态，仍执行写入
  const missingRun = makeRecordingRunner([
    { exitCode: 1, stdout: "", stderr: `cat: /Users/x/yugang/var/browser-profiles/default/storage-state.json: No such file or directory` },
    { exitCode: 0, stdout: "", stderr: "" },
  ]);
  const fromMissing = await pushStorageStateOverSsh(makeSiteBState(), {
    sshTarget: "macmini",
    remoteRoot: REMOTE_ROOT,
    execRunner: missingRun.runner,
  });
  assert.equal(missingRun.calls.length, 2);
  assert.equal(fromMissing.summary.cookieCount, 2);

  // 读取失败（网络 / 鉴权）：抛错且绝不写入
  const readFail = makeRecordingRunner([
    { exitCode: 255, stdout: "", stderr: "ssh: connect to host macmini port 22: Operation timed out" },
  ]);
  await assert.rejects(
    () =>
      pushStorageStateOverSsh(makeSiteBState(), {
        sshTarget: "macmini",
        remoteRoot: REMOTE_ROOT,
        execRunner: readFail.runner,
      }),
    /读取远端登录态失败[\s\S]*timed out/,
  );
  assert.equal(readFail.calls.length, 1);

  // 写入失败：抛错并透出远端 stderr
  const writeFail = makeRecordingRunner([
    { exitCode: 1, stdout: "", stderr: "cat: No such file or directory" },
    { exitCode: 1, stdout: "", stderr: "mkdir: /x: Permission denied" },
  ]);
  await assert.rejects(
    () =>
      pushStorageStateOverSsh(makeSiteBState(), {
        sshTarget: "macmini",
        remoteRoot: REMOTE_ROOT,
        execRunner: writeFail.runner,
      }),
    /写入远端登录态失败[\s\S]*Permission denied/,
  );
  assert.equal(writeFail.calls.length, 2);

  // 远端既有文件损坏：fail closed 提示 --replace，不写入
  const corruptRun = makeRecordingRunner([{ exitCode: 0, stdout: "{not json", stderr: "" }]);
  await assert.rejects(
    () =>
      pushStorageStateOverSsh(makeSiteBState(), {
        sshTarget: "macmini",
        remoteRoot: REMOTE_ROOT,
        execRunner: corruptRun.runner,
      }),
    /--replace/,
  );
  assert.equal(corruptRun.calls.length, 1);

  // 远端返回非法结构同样拒绝
  const badShapeRun = makeRecordingRunner([{ exitCode: 0, stdout: JSON.stringify({ cookies: "bad" }), stderr: "" }]);
  await assert.rejects(
    () =>
      pushStorageStateOverSsh(makeSiteBState(), {
        sshTarget: "macmini",
        remoteRoot: REMOTE_ROOT,
        execRunner: badShapeRun.runner,
      }),
    (err: unknown) => err instanceof Error && !err.message.includes("sess-val"),
  );
  assert.equal(badShapeRun.calls.length, 1);

  // 非法 sshTarget / remoteRoot 在执行任何命令前拒绝
  const guard = makeRecordingRunner([]);
  for (const sshTarget of ["", "bad host", "host;rm -rf /", "a".repeat(200)]) {
    await assert.rejects(
      () => pushStorageStateOverSsh(makeSiteBState(), { sshTarget, remoteRoot: REMOTE_ROOT, execRunner: guard.runner }),
      /非法 sshTarget/,
    );
  }
  for (const remoteRoot of ["", "  ", "~/a b", "/x/y'z", "/x/y\n", "/x/y;rm", "~/", "/", "relative/path", "/x/y\\z"]) {
    await assert.rejects(
      () => pushStorageStateOverSsh(makeSiteBState(), { sshTarget: "macmini", remoteRoot, execRunner: guard.runner }),
      /remoteRoot/,
    );
  }
  assert.equal(guard.calls.length, 0);
});

test("parseExternalCookiesJson: 兼容 Playwright storageState（expirationDate / 大小写 sameSite）并规范化", () => {
  const raw = `${"\uFEFF"}  ${JSON.stringify({
    cookies: [
      { name: "sid", value: EXT_SECRET, domain: ".example.com", path: "/", expirationDate: 1_900_000_000.87, httpOnly: true, secure: true, sameSite: "strict", partitionKey: "ignored" },
      { name: "pref", value: "pref-value", domain: "example.com", path: "/", expires: 1_800_000_000.5, httpOnly: false, secure: false, sameSite: "None" },
      { name: "sess", value: "sess-value", domain: "example.com", path: "/app", httpOnly: false, secure: false, sameSite: "Lax" },
      { name: "neg", value: "neg", domain: "example.com", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "NONE" },
    ],
    origins: [{ origin: "https://example.com", localStorage: [{ name: "k", value: "v" }] }],
  })}\n`;
  const state = parseExternalCookiesJson(raw);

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
  assert.equal(state.cookies[1]?.expires, 1_800_000_000);
  assert.equal(state.cookies[1]?.sameSite, "Lax");
  // 会话 Cookie（缺失 / 负数过期）→ -1；大小写无关的 NONE + secure → None
  assert.equal(state.cookies[2]?.expires, -1);
  assert.equal(state.cookies[2]?.sameSite, "Lax");
  assert.equal(state.cookies[3]?.expires, -1);
  assert.equal(state.cookies[3]?.sameSite, "None");
  // 非白名单字段不透传
  assert.ok(!("partitionKey" in (state.cookies[0] ?? {})));
  assert.ok(!("expirationDate" in (state.cookies[0] ?? {})));
  assert.equal(state.origins.length, 1);
  assert.equal(state.origins[0]?.origin, "https://example.com");

  // origins 缺省时补空数组
  const noOrigins = parseExternalCookiesJson(JSON.stringify({ cookies: [{ name: "a", value: "b", domain: "x.com" }] }));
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

test("parseExternalCookiesJson: 兼容开源 Cookie-Editor JSON 数组（expirationDate / expires / sameSite no_restriction）", () => {
  const state = parseExternalCookiesJson(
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
  assert.equal(state.cookies[1]?.expires, -1);
  assert.equal(state.cookies[1]?.sameSite, "Lax");
  assert.equal(state.cookies[1]?.httpOnly, true);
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

  // 空数组合法（由调用方决定跳过写入）
  assert.deepEqual(parseExternalCookiesJson("[]"), { cookies: [], origins: [] });
});

test("parseExternalCookiesJson: 拒绝 Netscape cookies.txt 纯文本并给出改用 JSON 导出的中文提示（不回显秘密）", () => {
  const netscape = [
    "# Netscape HTTP Cookie File",
    "# https://curl.se/docs/http-cookies.html",
    "",
    `#HttpOnly_.e-hentai.org\tTRUE\t/\tTRUE\t1950000000\tipb_pass_hash\t${EXT_SECRET}`,
    ".e-hentai.org\tTRUE\t/\tFALSE\t0\tsess\tabc",
    "",
  ].join("\r\n");

  assert.throws(
    () => parseExternalCookiesJson(netscape),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /cookies\.txt/);
      assert.match(msg, /JSON/);
      assert.match(msg, /Cookie-Editor|Playwright/);
      assert.ok(!msg.includes(EXT_SECRET), "错误信息不得回显原始正文");
      return true;
    },
  );

  // 只有注释 / 空行的 cookies.txt 同样按纯文本拒绝
  assert.throws(() => parseExternalCookiesJson("# a\n\n# b"), /cookies\.txt/);
});

test("parseExternalCookiesJson: 识别闭源加密导出并给出可操作提示，非法输入报错且绝不回显秘密", () => {
  // Hotcleaner Cookie Editor 加密包装 { url, version, data }
  assert.throws(
    () => parseExternalCookiesJson(JSON.stringify({ url: "https://example.com", version: "1.0.0", data: `U2FsdGVkX1-${EXT_SECRET}` })),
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
    `this is not json ${EXT_SECRET}`,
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
    JSON.stringify({
      cookies: [{ name: "a", value: EXT_SECRET, domain: "example.com" }],
      origins: [{ origin: "https://example.com", localStorage: "bad" }],
    }),
  ];
  for (const bad of invalidInputs) {
    assert.throws(
      () => parseExternalCookiesJson(bad as string),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.length > 0, "必须给出可读错误");
        assert.ok(!msg.includes(EXT_SECRET), `错误信息不得回显原始正文: ${JSON.stringify(bad)}`);
        return true;
      },
      `应拒绝非法输入: ${JSON.stringify(bad)}`,
    );
  }
});

test("parseBrowserLoginArgs: 单 profile 参数集（--replace / --ssh / --compose-dir）与已删除的人格 / 共享池 / --fish 参数一律拒绝", () => {
  const defaults = parseBrowserLoginArgs([]);
  assert.deepEqual(defaults, {
    help: false,
    replace: false,
    url: undefined,
    proxy: undefined,
    channel: undefined,
    sshHost: undefined,
    composeDir: undefined,
    fromFile: undefined,
    fromClipboard: false,
    deleteFile: false,
  });

  const headed = parseBrowserLoginArgs([
    "--url",
    "https://a.example.com/login",
    "--proxy",
    "socks5://127.0.0.1:1080",
    "--channel",
    " chrome ",
    "--replace",
    "--ssh",
    "macmini",
    "--compose-dir",
    "~/yugang2",
  ]);
  assert.equal(headed.url, "https://a.example.com/login");
  assert.equal(headed.proxy, "socks5://127.0.0.1:1080");
  assert.equal(headed.channel, "chrome");
  assert.equal(headed.replace, true);
  assert.equal(headed.sshHost, "macmini");
  assert.equal(headed.composeDir, "~/yugang2");
  assert.equal(headed.fromFile, undefined);
  assert.equal(headed.fromClipboard, false);

  const full = parseBrowserLoginArgs([
    "--from-file",
    " /tmp/cookies.json ",
    "--delete-file",
    "--replace",
    "--ssh",
    "macmini",
    "--compose-dir",
    "~/yugang2",
  ]);
  assert.equal(full.fromFile, "/tmp/cookies.json");
  assert.equal(full.deleteFile, true);
  assert.equal(full.replace, true);
  assert.equal(full.sshHost, "macmini");
  assert.equal(full.composeDir, "~/yugang2");
  assert.equal(full.fromClipboard, false);
  assert.equal(full.url, undefined);
  assert.equal(full.proxy, undefined);
  assert.equal(full.channel, undefined);

  const clipboard = parseBrowserLoginArgs(["--from-clipboard"]);
  assert.equal(clipboard.fromClipboard, true);
  assert.equal(clipboard.fromFile, undefined);
  assert.equal(clipboard.deleteFile, false);

  // 已随单 profile 架构删除的参数：一律「未知参数」
  for (const argv of [
    ["--persona", "qwen"],
    ["--persona"],
    ["--shared"],
    ["--domains", "e-hentai.org"],
    ["--list"],
    ["--revoke", "e-hentai.org"],
    ["--fish"],
  ]) {
    assert.throws(
      () => parseBrowserLoginArgs(argv),
      /未知参数/,
      `应拒绝已删除参数: ${argv.join(" ")}`,
    );
  }

  const invalid: string[][] = [
    ["--from-file", "/tmp/a.json", "--from-clipboard"],
    ["--delete-file"],
    ["--from-clipboard", "--delete-file"],
    ["--from-file", "/tmp/a.json", "--url", "https://a.com"],
    ["--from-file", "/tmp/a.json", "--proxy", "http://127.0.0.1:7897"],
    ["--from-file", "/tmp/a.json", "--channel", "chrome"],
    ["--from-clipboard", "--url", "https://a.com"],
    ["--from-clipboard", "--proxy", "http://127.0.0.1:7897"],
    ["--from-clipboard", "--channel", "chrome"],
    ["--from-file"],
    ["--from-file", "-bad"],
    ["--from-file", ""],
    ["--from-file", "/tmp/a.json", "--from-file", "/tmp/b.json"],
    ["--channel", "bad channel!"],
    ["--channel", "a".repeat(33)],
    ["--channel", ""],
    ["--channel"],
    ["--url", "ftp://a.com/"],
    ["--url", "javascript:alert(1)"],
    ["--url"],
    ["--proxy", "http://"],
    ["--proxy", "file:///etc/passwd"],
    ["--proxy"],
    ["--ssh"],
    ["--ssh", ""],
    ["--ssh", "--replace"],
    ["--compose-dir"],
    ["--compose-dir", ""],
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
    () => parseBrowserLoginArgs(["--from-file", "/tmp/a.json", "--from-clipboard"]),
    /--from-file 与 --from-clipboard 不能同时指定/,
  );
  assert.throws(() => parseBrowserLoginArgs(["--delete-file"]), /--delete-file 必须搭配 --from-file/);

  // --help 短路：不做任何互斥校验
  assert.equal(parseBrowserLoginArgs(["--help", "--from-file", "/tmp/a.json", "--from-clipboard"]).help, true);
});
