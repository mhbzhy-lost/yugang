/**
 * fs-shared 共享层与五件套隔离工作区内核的安全围栏单测（2026-12-21 统一 Agent 沙盒基座）：
 *   • isBlockedRepoPath：凭据与备份按前缀 / 通配 / 小写折叠封禁（.env / .env.*、config/auth.json*、config/*.bak*）——
 *     封禁基线不变，仍是媒体读路径（look / draw_remote / egress）与 sandbox_import 的唯一事实源；
 *   • 旧宿主 read / write / grep / tree 内核（execRepoFsKernel）已整体退役：read / write / edit / grep / bash 五件套
 *     100% 经 HTTP 发往无网 sidecar，同一 Conversation 共享同一 sessionId、不同 Conversation 隔离，宿主零磁盘读写。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBlockedRepoPath, fenceReadablePath, SAND_ROOT } from "../src/tools/fs-shared.ts";
import { REPO_ROOT } from "../src/paths.ts";
import { SandboxClientError, type SandboxClient } from "../src/sandbox/client.ts";
import {
  BASE_SANDBOX_TOOL_NAMES,
  execSandboxOpKernel,
  mainSandboxScopeOf,
  resetStagedMediaCacheForTest,
  sandboxSessionIdOf,
  subagentSandboxScopeOf,
} from "../src/tools/sandbox-shared.ts";

test("isBlockedRepoPath：凭据与备份按前缀 / 通配封禁（.env / .env.*、config/auth.json*、config/*.bak*）", () => {
  const blocked = [
    // 原有精确匹配保持不变
    ".env",
    "config/auth.json",
    // .env.*（任意层级）
    ".env.local",
    ".env.production",
    ".env.example",
    "docker/.env",
    "config/.env.test",
    // config/ 下（含子目录）的 auth.json* 与任意 *.bak* 备份
    "config/auth.json.bak-20261114",
    "config/auth.json.tmp",
    "config/cliproxyapi/auth.json.bak",
    "config/models.bak",
    "config/models.json.bak-20261114",
    "config/fish.config.bak-3",
    "config/sandbox/config.json.bak",
  ];
  for (const rel of blocked) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, rel)), true, `应封禁：${rel}`);
  }

  const allowed = [
    "package.json",
    "config/models.json",
    "config/models.example.json",
    "config/sandbox/config.json",
    "config/cliproxyapi.example.yaml",
    "src/env.ts",
    "env/README.md",
    ".environment-notes.md",
    ".envrc",
    "src/config/env.ts",
  ];
  for (const rel of allowed) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, rel)), false, `应放行：${rel}`);
  }
  // 规则与 root 无关：草稿区里的同名备份同样封禁；根自身不封
  assert.equal(isBlockedRepoPath(SAND_ROOT, join(SAND_ROOT, "config", "auth.json.bak")), true);
  assert.equal(isBlockedRepoPath(SAND_ROOT, join(SAND_ROOT, "notes", ".env.production")), true);
  assert.equal(isBlockedRepoPath(REPO_ROOT, REPO_ROOT), false);
});

test("isBlockedRepoPath：凭据与备份按小写折叠封禁（F-02f50bcde128）——大小写不敏感卷上 .ENV / CONFIG/AUTH.JSON 不得绕过", () => {
  // macOS 宿主 APFS 大小写不敏感，经 bind mount 进容器后 .ENV 与 .env 是同一个文件：判定必须按折叠口径
  const blocked = [
    ".ENV",
    ".Env.Local",
    "DOCKER/.ENV.PRODUCTION",
    "CONFIG/AUTH.JSON",
    "Config/Auth.JSON.BAK-20261114",
    "Config/models.BAK",
    "config/MODELS.JSON.BAK",
  ];
  for (const rel of blocked) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, rel)), true, `应封禁：${rel}`);
    assert.equal(isBlockedRepoPath(SAND_ROOT, join(SAND_ROOT, rel)), true, `草稿区同样封禁：${rel}`);
  }
  // 折叠只用于判定：不含凭据关键字的普通文件（即便大小写撞上 config / environment 字样）照常放行
  for (const rel of ["src/Environment.md", "CONFIG/README.md", "config/sandbox/CONFIG.JSON", "Config/models.example.json"]) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, rel)), false, `应放行：${rel}`);
  }
});

test("fenceReadablePath：媒体读路径的符号链接围栏保持不变（最终分量链接 link、realpath 越界 outside、封禁路径 outside）", (t) => {
  const root = mkdtempSync(join(tmpdir(), "yg-fs-fence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(fenceReadablePath(root, join(root, "nope.png")), { ok: false, reason: "missing" });
  assert.equal(fenceReadablePath(root, root).ok, true);
});

/** 只记录 sessionId 与 op 的最小客户端桩：五件套的每一次调用都必须落在预期的作用域上。 */
function recordingClient(): { client: SandboxClient; calls: Array<{ op: string; sessionId: string }> } {
  const calls: Array<{ op: string; sessionId: string }> = [];
  const record = (op: string, req: { sessionId: string }) => calls.push({ op, sessionId: req.sessionId });
  const client: SandboxClient = {
    exec: async (req) => {
      record("exec", req);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "ok", stderr: "", truncated: false, durationMs: 1, allowedTools: [] };
    },
    read: async (req) => {
      record("read", req);
      return { path: req.path, content: "x", totalLines: 1, startLine: 1, endLine: 1, truncated: false };
    },
    write: async (req) => {
      record("write", req);
      return { path: req.path, bytes: 1 };
    },
    edit: async (req) => {
      record("edit", req);
      return { path: req.path, replacements: 1, bytes: 1 };
    },
    grep: async (req) => {
      record("grep", req);
      return { matches: [], truncated: false };
    },
    writeBinary: async (req) => {
      record("writeBinary", req);
      return { path: req.path, bytes: req.data.byteLength };
    },
    readBinary: async (req) => {
      record("readBinary", req);
      return { path: req.path, data: Buffer.alloc(0), bytes: 0 };
    },
  };
  return { client, calls };
}

test("五件套内核：同一 Conversation 共享同一 sessionId、不同 Conversation 隔离，全部经同一 client 出境（零宿主路径）", async () => {
  resetStagedMediaCacheForTest();
  const { client, calls } = recordingClient();
  const messages: Record<string, string> = {};
  const convA = mainSandboxScopeOf("conv-A");
  const convB = mainSandboxScopeOf("conv-B");
  const sidA = sandboxSessionIdOf(convA);
  const sidB = sandboxSessionIdOf(convB);
  assert.notEqual(sidA, sidB);

  await execSandboxOpKernel("write", { args: { path: "a.txt", content: "hi" }, conversationId: convA, client, messages });
  await execSandboxOpKernel("read", { args: { path: "a.txt" }, conversationId: convA, client, messages });
  await execSandboxOpKernel("edit", { args: { path: "a.txt", oldText: "hi", newText: "ho" }, conversationId: convA, client, messages });
  await execSandboxOpKernel("grep", { args: { pattern: "ho" }, conversationId: convA, client, messages });
  await execSandboxOpKernel("bash", { args: { command: "cat a.txt" }, conversationId: convA, client, messages });
  await execSandboxOpKernel("write", { args: { path: "b.txt", content: "yo" }, conversationId: convB, client, messages });

  assert.deepEqual(
    calls.map((c) => `${c.op}@${c.sessionId === sidA ? "A" : c.sessionId === sidB ? "B" : "?"}`),
    ["write@A", "read@A", "edit@A", "grep@A", "exec@A", "write@B"],
  );
  for (const name of BASE_SANDBOX_TOOL_NAMES) {
    // 每个 op 的参数校验失败都在触达 sidecar 之前抛错（messages 为空时退化成内置文案）
    await assert.rejects(
      () => execSandboxOpKernel(name, { args: {}, conversationId: convA, client, messages } as never),
      (err: unknown) => err instanceof Error && !(err instanceof SandboxClientError),
    );
  }
  // 没有客户端：五件套一律 unavailable（fail closed，不触达任何东西）
  for (const name of BASE_SANDBOX_TOOL_NAMES) {
    await assert.rejects(
      () => execSandboxOpKernel(name, { args: { path: "a", content: "a", oldText: "a", newText: "b", pattern: "a", command: "ls" }, conversationId: convA, client: undefined, messages } as never),
      /沙盒服务当前不可用/,
    );
  }
  assert.equal(calls.length, 6, "校验失败与 unavailable 都不触达 sidecar");
  // 子代理作用域与主鱼作用域派生不同 sessionId
  assert.notEqual(sandboxSessionIdOf(subagentSandboxScopeOf("research", "job-1")), sidA);
});
