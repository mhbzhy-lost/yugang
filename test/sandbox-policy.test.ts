import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildWhitelistBinDir,
  loadSandboxPolicy,
  parseSandboxPolicy,
  resolveSandboxConfigPath,
  validateExecRequest,
  validateScopeDir,
  validateSessionId,
} from "../src/sandbox/policy.ts";

const EXAMPLE_CONFIG = fileURLToPath(new URL("../config/sandbox/config.example.json", import.meta.url));

test("parseSandboxPolicy 接受 config/sandbox/config.example.json 合法模板", () => {
  const raw = JSON.parse(readFileSync(EXAMPLE_CONFIG, "utf8")) as unknown;
  const policy = parseSandboxPolicy(raw, { checkExecutable: () => true });
  assert.equal(policy.tools["python3"], "/opt/sandbox-venv/bin/python3");
  assert.equal(policy.tools["ls"], "/bin/ls", "模板必须把 /bin/ls 纳入白名单（标准 bash 五件套的目录列举）");
  assert.equal(policy.limits.defaultTimeoutMs, 10_000);
  assert.equal(policy.limits.maxTimeoutMs, 20_000);
  assert.equal(policy.limits.maxWorkspaceBytes, 268_435_456);
  assert.equal(policy.limits.maxImportBytes, 16_777_216);
  assert.equal(policy.limits.maxWorkspaceFiles, 2048);
  assert.equal(policy.limits.maxSessions, 128);
});

test("parseSandboxPolicy 的 maxImportBytes 可选：缺省取 min(maxWorkspaceBytes, 16 MiB)，显式值须落在 1024..maxWorkspaceBytes", () => {
  const base = JSON.parse(readFileSync(EXAMPLE_CONFIG, "utf8")) as { limits: Record<string, number> };
  const { maxImportBytes: _omitted, ...legacyLimits } = base.limits;
  assert.equal(typeof _omitted, "number", "模板必须显式声明 maxImportBytes");

  // 存量生产 config.json 与测试夹具未声明 maxImportBytes 时不得拒启
  const smallWs = parseSandboxPolicy(
    { ...base, limits: { ...legacyLimits, maxWorkspaceBytes: 8_388_608 } },
    { checkExecutable: () => true },
  );
  assert.equal(smallWs.limits.maxImportBytes, 8_388_608);
  const largeWs = parseSandboxPolicy(
    { ...base, limits: { ...legacyLimits, maxWorkspaceBytes: 33_554_432 } },
    { checkExecutable: () => true },
  );
  assert.equal(largeWs.limits.maxImportBytes, Math.min(33_554_432, 16_777_216));

  // 显式值：下界 1024 与上界 maxWorkspaceBytes 均可取
  const explicitMin = parseSandboxPolicy(
    { ...base, limits: { ...legacyLimits, maxWorkspaceBytes: 33_554_432, maxImportBytes: 1024 } },
    { checkExecutable: () => true },
  );
  assert.equal(explicitMin.limits.maxImportBytes, 1024);
  const explicitMax = parseSandboxPolicy(
    { ...base, limits: { ...legacyLimits, maxWorkspaceBytes: 33_554_432, maxImportBytes: 33_554_432 } },
    { checkExecutable: () => true },
  );
  assert.equal(explicitMax.limits.maxImportBytes, 33_554_432);

  for (const bad of [1023, 33_554_433, 0]) {
    assert.throws(
      () =>
        parseSandboxPolicy(
          { ...base, limits: { ...legacyLimits, maxWorkspaceBytes: 33_554_432, maxImportBytes: bad } },
          { checkExecutable: () => true },
        ),
      /maxImportBytes/,
      `maxImportBytes=${bad} 应被拒绝`,
    );
  }
  assert.throws(
    () =>
      parseSandboxPolicy(
        { ...base, limits: { ...legacyLimits, maxWorkspaceBytes: 33_554_432, maxImportBytes: null } },
        { checkExecutable: () => true },
      ),
    /maxImportBytes/,
  );
});

test("parseSandboxPolicy 拒绝非法 tools 与越界 limits", () => {
  const base = JSON.parse(readFileSync(EXAMPLE_CONFIG, "utf8")) as {
    tools: Record<string, string>;
    limits: Record<string, number>;
  };

  assert.throws(() => parseSandboxPolicy({ ...base, tools: {} }, { checkExecutable: () => true }), /tools/);
  assert.throws(
    () => parseSandboxPolicy({ ...base, tools: { "../evil": "/bin/echo" } }, { checkExecutable: () => true }),
    /工具名/,
  );
  assert.throws(
    () => parseSandboxPolicy({ ...base, tools: { "bad name": "/bin/echo" } }, { checkExecutable: () => true }),
    /工具名/,
  );
  assert.throws(
    () => parseSandboxPolicy({ ...base, tools: { python3: "relative/python3" } }, { checkExecutable: () => true }),
    /绝对路径/,
  );
  assert.throws(
    () => parseSandboxPolicy({ ...base, tools: { python3: "/bin/bad'quote" } }, { checkExecutable: () => true }),
    /非法字符/,
  );
  assert.throws(
    () => parseSandboxPolicy({ ...base, tools: { python3: "/nonexistent/bin" } }, { checkExecutable: () => false }),
    /不可执行/,
  );
  assert.throws(
    () =>
      parseSandboxPolicy(
        { ...base, limits: { ...base.limits, defaultTimeoutMs: 25_000, maxTimeoutMs: 20_000 } },
        { checkExecutable: () => true },
      ),
    /defaultTimeoutMs/,
  );
  assert.throws(
    () =>
      parseSandboxPolicy(
        { ...base, limits: { ...base.limits, maxConcurrent: 0 } },
        { checkExecutable: () => true },
      ),
    /maxConcurrent/,
  );
});

test("loadSandboxPolicy 与 resolveSandboxConfigPath 按优先级解析配置", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-sb-cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const examplePath = join(dir, "config.example.json");
  const customPath = join(dir, "config.json");
  const sample = readFileSync(EXAMPLE_CONFIG, "utf8");
  writeFileSync(examplePath, sample, "utf8");

  assert.equal(resolveSandboxConfigPath({}, dir), examplePath);
  writeFileSync(customPath, sample, "utf8");
  assert.equal(resolveSandboxConfigPath({}, dir), customPath);
  assert.equal(resolveSandboxConfigPath({ SANDBOX_CONFIG_PATH: "/custom/p.json" }, dir), "/custom/p.json");

  const loaded = loadSandboxPolicy(customPath, { checkExecutable: () => true });
  assert.equal(loaded.tools["bc"], "/usr/bin/bc");
});

test("buildWhitelistBinDir 生成 0555 exec wrapper 保留真实目标 argv[0] 并清理旧残留", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-sb-bin-"));
  t.after(() => {
    try {
      chmodSync(join(dir, "bin"), 0o755);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  const targetDir = mkdtempSync(join(tmpdir(), "yg-sb-target-"));
  t.after(() => rmSync(targetDir, { recursive: true, force: true }));

  const fakeTool = join(targetDir, "echo-argv0.sh");
  writeFileSync(fakeTool, '#!/bin/sh\nprintf "%s|%s" "$0" "$1"\n', { mode: 0o755 });

  const base = JSON.parse(readFileSync(EXAMPLE_CONFIG, "utf8")) as { limits: Record<string, number> };
  const policy1 = parseSandboxPolicy({ tools: { mytool: fakeTool, stale: fakeTool }, limits: base.limits });
  const binDir1 = buildWhitelistBinDir(policy1, dir);
  assert.equal(binDir1, join(dir, "bin"));
  assert.ok(existsSync(join(binDir1, "stale")));

  // 重建时清理 stale，并验证 wrapper 执行时 $0 为真实目标路径（模拟 venv 激活依据 argv[0] 找 pyvenv.cfg）
  const policy2 = parseSandboxPolicy({ tools: { mytool: fakeTool }, limits: base.limits });
  const binDir2 = buildWhitelistBinDir(policy2, dir);
  assert.equal(existsSync(join(binDir2, "stale")), false);

  const out = execFileSync(join(binDir2, "mytool"), ["arg42"], { encoding: "utf8" });
  assert.equal(out, `${fakeTool}|arg42`);
});

test("validateScopeDir 接受会话沙盒目录、系统目录及 Task 1–2 过渡期旧 hex ID", () => {
  assert.equal(validateScopeDir("qq_group_123456"), "qq_group_123456");
  assert.equal(validateScopeDir("qq_private_10001"), "qq_private_10001");
  assert.equal(validateScopeDir("wechat_private_h" + "a".repeat(32)), "wechat_private_h" + "a".repeat(32));
  assert.equal(validateScopeDir("_system_news_0123456789abcdef"), "_system_news_0123456789abcdef");
  // Task 1–2 过渡期兼容旧 16–64 位 hex sessionId
  assert.equal(validateScopeDir("0123456789abcdef"), "0123456789abcdef");
  assert.throws(() => validateScopeDir("short"), /scopeDir|sessionId/);
  assert.throws(() => validateScopeDir("qq_group_ABC"), /scopeDir|sessionId/);
  assert.throws(() => validateScopeDir("../qq_group_123"), /scopeDir|sessionId/);
  assert.throws(() => validateScopeDir("qq/group/123"), /scopeDir|sessionId/);
});

test("validateSessionId 仅接受合法 scopeDir / 过渡期 16-64 位小写字母数字", () => {
  assert.equal(validateSessionId("0123456789abcdef"), "0123456789abcdef");
  assert.throws(() => validateSessionId("short"), /sessionId|scopeDir/);
  assert.throws(() => validateSessionId("0123456789ABCDEF"), /sessionId|scopeDir/);
  assert.throws(() => validateSessionId("../0123456789abcdef"), /sessionId|scopeDir/);
});

test("validateExecRequest 校验 command/files 并钳制 timeoutMs", () => {
  const policy = parseSandboxPolicy(JSON.parse(readFileSync(EXAMPLE_CONFIG, "utf8")), { checkExecutable: () => true });
  const validSession = "a1b2c3d4e5f60718";

  const ok = validateExecRequest(
    {
      sessionId: validSession,
      command: "python3 calc.py",
      files: [{ name: "calc.py", content: "print(1)" }],
      timeoutMs: 99_999,
    },
    policy.limits,
  );
  assert.equal(ok.timeoutMs, policy.limits.maxTimeoutMs);
  assert.equal(ok.files.length, 1);

  const clampedLow = validateExecRequest(
    { sessionId: validSession, command: "printf ok", timeoutMs: 10 },
    policy.limits,
  );
  assert.equal(clampedLow.timeoutMs, 1000);

  assert.throws(() => validateExecRequest({ sessionId: validSession, command: "   " }, policy.limits), /command/);
  assert.throws(
    () =>
      validateExecRequest(
        { sessionId: validSession, command: "printf ok", files: [{ name: "../x.py", content: "1" }] },
        policy.limits,
      ),
    /文件名/,
  );
  assert.throws(
    () =>
      validateExecRequest(
        { sessionId: validSession, command: "printf ok", files: [{ name: ".bashrc", content: "1" }] },
        policy.limits,
      ),
    /文件名/,
  );
  assert.throws(
    () =>
      validateExecRequest(
        {
          sessionId: validSession,
          command: "printf ok",
          files: [
            { name: "a.py", content: "1" },
            { name: "a.py", content: "2" },
          ],
        },
        policy.limits,
      ),
    /重复/,
  );
  assert.throws(
    () =>
      validateExecRequest(
        { sessionId: validSession, command: "x".repeat(policy.limits.maxScriptBytes + 1) },
        policy.limits,
      ),
    /大小超限/,
  );
});
