import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = join(ROOT, "scripts/referee/protected-zone-guard.mjs");

function runGuard(payload: unknown, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [GUARD], {
    cwd: ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...env,
    },
  });
}

test("AGY 协议放行只读工具 read_file", () => {
  const res = runGuard({
    toolCall: { name: "read_file", args: { Path: join(ROOT, "AGENTS.md") } },
  });
  assert.equal(res.status, 0);
  const body = JSON.parse(res.stdout) as { decision: string };
  assert.equal(body.decision, "allow");
});

test("AGY 协议拦截写受保护区：exit 0 + stdout JSON deny", () => {
  const res = runGuard({
    toolCall: { name: "edit_file", args: { Path: join(ROOT, "spec/architecture.json") } },
  });
  assert.equal(res.status, 0);
  const body = JSON.parse(res.stdout) as { decision: string; reason?: string };
  assert.equal(body.decision, "deny");
  assert.match(body.reason ?? "", /YUGANG_ALLOW_PROTECTED_EDIT=1/);

  const hooksRes = runGuard({
    toolCall: { name: "edit_file", args: { Path: join(ROOT, ".agents/hooks.json") } },
  });
  assert.equal(hooksRes.status, 0);
  assert.equal((JSON.parse(hooksRes.stdout) as { decision: string }).decision, "deny");
});

test("AGY 协议 kernel 独立锁校验", () => {
  const payload = {
    toolCall: { name: "edit_file", args: { Path: join(ROOT, "scripts/referee/kernel/guard.ts") } },
  };
  const onlyProtected = runGuard(payload, { YUGANG_ALLOW_PROTECTED_EDIT: "1" });
  assert.equal(onlyProtected.status, 0);
  assert.equal((JSON.parse(onlyProtected.stdout) as { decision: string }).decision, "deny");

  const withKernel = runGuard(payload, { YUGANG_ALLOW_KERNEL_EDIT: "1" });
  assert.equal(withKernel.status, 0);
  assert.equal((JSON.parse(withKernel.stdout) as { decision: string }).decision, "allow");
});

test("Claude Code 协议拦截写工具 exit 2 + stderr；放行 Read", () => {
  const deny = runGuard({
    tool_name: "Edit",
    tool_input: { file_path: join(ROOT, "rules/no-hard-test-skip.yml") },
  });
  assert.equal(deny.status, 2);
  assert.match(deny.stderr, /protected/i);

  const allow = runGuard({
    tool_name: "Read",
    tool_input: { file_path: join(ROOT, "rules/no-hard-test-skip.yml") },
  });
  assert.equal(allow.status, 0);
});

test("拦截 symlink 逃逸、.. 遍历与 macOS APFS 大写绕过", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "yg-ref-pz-"));
  try {
    const linkPath = join(tmpDir, "tmp-link");
    symlinkSync(join(ROOT, "spec/architecture.json"), linkPath);
    const symRes = runGuard({
      toolCall: { name: "write_file", args: { Path: linkPath } },
    });
    assert.equal(symRes.status, 0);
    assert.equal((JSON.parse(symRes.stdout) as { decision: string }).decision, "deny");

    const dotdotRes = runGuard({
      toolCall: { name: "write_file", args: { Path: join(ROOT, "src/../spec/kernel.lock") } },
    });
    assert.equal(dotdotRes.status, 0);
    assert.equal((JSON.parse(dotdotRes.stdout) as { decision: string }).decision, "deny");

    const upperRes = runGuard({
      toolCall: { name: "write_file", args: { Path: join(ROOT, "SCRIPTS/REFEREE/KERNEL/new-file.ts") } },
    });
    assert.equal(upperRes.status, 0);
    assert.equal((JSON.parse(upperRes.stdout) as { decision: string }).decision, "deny");

    const normalFile = join(tmpDir, "ok.ts");
    mkdirSync(dirname(normalFile), { recursive: true });
    writeFileSync(normalFile, "export const x = 1;\n");
    const allowRes = runGuard({
      toolCall: { name: "write_file", args: { Path: normalFile } },
    });
    assert.equal(allowRes.status, 0);
    assert.equal((JSON.parse(allowRes.stdout) as { decision: string }).decision, "allow");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CI 环境忽略本地 YUGANG_ALLOW_PROTECTED_EDIT", () => {
  const res = runGuard(
    { toolCall: { name: "edit_file", args: { Path: join(ROOT, "spec/architecture.json") } } },
    { CI: "true", YUGANG_ALLOW_PROTECTED_EDIT: "1" },
  );
  assert.equal(res.status, 0);
  assert.equal((JSON.parse(res.stdout) as { decision: string }).decision, "deny");
});

test(".agents/hooks.json 以 .agents/ 为 cwd 执行仍拦截受保护写操作且不报 MODULE_NOT_FOUND", () => {
  const hooksCfg = JSON.parse(readFileSync(join(ROOT, ".agents/hooks.json"), "utf8")) as Record<
    string,
    { PreToolUse: Array<{ matcher?: string; hooks: Array<{ type?: string; command: string }> }> }
  >;
  const group = hooksCfg["protected-zone-guard"];
  assert.ok(group, "顶层键必须为钩子名 protected-zone-guard");
  const entry = group.PreToolUse[0]!;
  assert.match(entry.matcher ?? "", /multi_edit/);
  const parts = entry.hooks[0]!.command.split(/\s+/);
  const res = spawnSync(parts[0]!, parts.slice(1), {
    cwd: join(ROOT, ".agents"),
    input: JSON.stringify({
      toolCall: { name: "edit_file", args: { Path: join(ROOT, "spec/architecture.json") } },
    }),
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  assert.equal(res.status, 0);
  assert.doesNotMatch(res.stderr, /MODULE_NOT_FOUND/);
  assert.equal((JSON.parse(res.stdout) as { decision: string }).decision, "deny");
});

test("protected-zone-guard 支持 apply_patch/MultiEdit 空目标 fail-closed、payload.cwd 相对路径、悬空 symlink 与损坏 AGY stdin", () => {
  // apply_patch targeting protected file
  const patchDeny = runGuard({
    toolCall: {
      name: "apply_patch",
      args: { patch: "*** Begin Patch\n*** Update File: spec/architecture.json\n@@\n*** End Patch\n" },
    },
    cwd: ROOT,
  });
  assert.equal(patchDeny.status, 0);
  assert.equal((JSON.parse(patchDeny.stdout) as { decision: string }).decision, "deny");

  // empty target on write tool must fail-closed
  const emptyDeny = runGuard({ toolCall: { name: "apply_patch", args: {} } });
  assert.equal(emptyDeny.status, 0);
  assert.equal((JSON.parse(emptyDeny.stdout) as { decision: string }).decision, "deny");

  // malformed AGY stdin returns exit 0 + deny JSON
  const badJson = spawnSync(process.execPath, [GUARD], {
    cwd: ROOT,
    input: '{"toolCall": broken',
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  assert.equal(badJson.status, 0);
  assert.equal((JSON.parse(badJson.stdout) as { decision: string }).decision, "deny");

  // subdirectory payload.cwd with relative ../spec/kernel.lock
  const subDeny = runGuard({
    cwd: join(ROOT, "src"),
    toolCall: { name: "write_file", args: { Path: "../spec/kernel.lock" } },
  });
  assert.equal(subDeny.status, 0);
  assert.equal((JSON.parse(subDeny.stdout) as { decision: string }).decision, "deny");

  // dangling symlink targeting non-existent file inside kernel dir
  const tmpDir = mkdtempSync(join(tmpdir(), "yg-ref-dangling-"));
  try {
    const dangling = join(tmpDir, "dangling-kernel-link");
    symlinkSync(join(ROOT, "scripts/referee/kernel/nonexistent-evil.ts"), dangling);
    const symDeny = runGuard({
      toolCall: { name: "write_file", args: { Path: dangling } },
    });
    assert.equal(symDeny.status, 0);
    assert.equal((JSON.parse(symDeny.stdout) as { decision: string }).decision, "deny");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
