/**
 * 原 CodingSessionStore 已于统一全能一次性（One-Shot）Worker 重构中彻底移除；
 * 本测试文件守卫新不变量：无跨轮历史状态机、原子单飞锁按 chatKey 严格隔离、策略与指南 fail-closed。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { tryAcquireWorkerLock, releaseWorkerLock } from "../src/worker/host.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { createReadGuideTool } from "../src/worker/guides.ts";

test("CodingSessionStore 已彻底移除（全一次性无跨轮历史与 epoch）", () => {
  assert.equal(existsSync(join(process.cwd(), "src/coding/session-store.ts")), false);
  assert.equal(existsSync(join(process.cwd(), "src/tools/dispatch_coding/tool.ts")), false);
  assert.equal(existsSync(join(process.cwd(), "src/tools/dispatch_research/tool.ts")), false);
  assert.equal(existsSync(join(process.cwd(), "src/tools/dispatch_draw/tool.ts")), false);
  assert.equal(existsSync(join(process.cwd(), "src/tools/dispatch_meme_ingest/tool.ts")), false);
  assert.equal(existsSync(join(process.cwd(), "src/tools/job_control/tool.ts")), false);
  assert.equal(existsSync(join(process.cwd(), "src/worker/host.ts")), true);
  assert.equal(existsSync(join(process.cwd(), "src/worker/runner.ts")), false);
  assert.equal(existsSync(join(process.cwd(), "src/worker/policy.ts")), true);
  assert.equal(existsSync(join(process.cwd(), "src/worker/guides.ts")), true);
  assert.equal(existsSync(join(process.cwd(), "src/tools/dispatch/tool.ts")), true);
  assert.equal(existsSync(join(process.cwd(), "src/commands/worker.ts")), true);
});

test("tryAcquireWorkerLock / releaseWorkerLock 按 chatKey 严格隔离且支持并发压力", () => {
  const locks = new Set<string>();
  for (let i = 0; i < 10; i++) {
    const key = `qq:group:${1000 + i}`;
    assert.equal(tryAcquireWorkerLock(key, locks), true);
    assert.equal(tryAcquireWorkerLock(key, locks), false);
    assert.equal(locks.has(key), true);
  }
  assert.equal(locks.size, 10);
  for (let i = 0; i < 10; i++) {
    const key = `qq:group:${1000 + i}`;
    releaseWorkerLock(key, locks);
    assert.equal(locks.has(key), false);
    assert.equal(tryAcquireWorkerLock(key, locks), true);
    releaseWorkerLock(key, locks);
  }
  assert.equal(locks.size, 0);
});

test("resolveWorkerPolicy 矩阵：群聊/主人/好友私聊权限边界全覆盖", () => {
  const friendOff = resolveWorkerPolicy({ kind: "private", isMaster: false, isFriendPrivate: true, chatDrawEnabled: false, aria2Configured: true });
  assert.equal(friendOff, undefined);

  const friendOn = resolveWorkerPolicy({ kind: "private", isMaster: false, isFriendPrivate: true, chatDrawEnabled: true, aria2Configured: true });
  assert.ok(friendOn);
  assert.equal(friendOn.chatDrawFastOnly, true);
  assert.equal(friendOn.draw, true);
  assert.equal(friendOn.sandbox, false);
  assert.equal(friendOn.web, false);
  assert.equal(friendOn.download, false);
  assert.equal(friendOn.eh, false);
  assert.equal(friendOn.memeRead, false);
  assert.equal(friendOn.memeAdd, false);
  assert.equal(friendOn.memeMasterManage, false);
  assert.equal(friendOn.remind, false);
  assert.equal(friendOn.screenshot, false);
  assert.equal(friendOn.recall, false);

  const master = resolveWorkerPolicy({ kind: "private", isMaster: true, aria2Configured: true });
  assert.ok(master);
  assert.equal(master.download, true);
  assert.equal(master.eh, true);
  assert.equal(master.memeMasterManage, true);
  assert.equal(master.memeAdd, true);
  assert.equal(master.sandbox, true);
  assert.equal(master.web, true);
  assert.equal(master.chatDrawFastOnly, false);

  const nonMaster = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, ehGroups: new Set(["2"]), aria2Configured: true });
  assert.ok(nonMaster);
  assert.equal(nonMaster.download, false);
  assert.equal(nonMaster.eh, false);
  assert.equal(nonMaster.memeMasterManage, false);
  assert.equal(nonMaster.memeRead, true);
  assert.equal(nonMaster.remind, true);
  assert.equal(nonMaster.screenshot, true);
});

test("createReadGuideTool 严格 fail-closed 拦截未授权 SOP", async () => {
  const memberPolicy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, ehGroups: new Set(), aria2Configured: true })!;
  const loaded = new Set<string>();
  const tool = createReadGuideTool({ policy: memberPolicy, agentsRoot: AGENTS_ROOT, promptRoot: PROMPT_ROOT, loadedGuides: loaded });
  const ctx = { signal: new AbortController().signal, step: 1 };
  for (const denied of ["download", "eh", "", "unknown_topic", "../secret"]) {
    const res = await tool.execute({ topic: denied }, ctx);
    assert.equal(res.isError, true);
    assert.equal(res.text, "guide_not_allowed");
  }
  const okMeme = await tool.execute({ topic: "meme" }, ctx);
  assert.equal(okMeme.isError, undefined);
  assert.equal(loaded.has("meme"), true);
  assert.ok(okMeme.text.length > 0);
});

test("resolveWorkerPolicy 细粒度布尔开关与 allowedMediaRefs 逐项断言", () => {
  const gMaster = resolveWorkerPolicy({
    kind: "group",
    groupId: "100",
    isMaster: true,
    aria2Configured: true,
    ehGroups: new Set(),
    gifAutoCollect: false,
    roundMediaRefs: ["inbound/x.png", "inbound/y.gif"],
  })!;
  assert.ok(gMaster);
  assert.equal(gMaster.sandbox, true);
  assert.equal(gMaster.web, true);
  assert.equal(gMaster.download, true);
  assert.equal(gMaster.draw, false);
  assert.equal(gMaster.chatDrawFastOnly, false);
  assert.equal(gMaster.eh, true);
  assert.equal(gMaster.memeRead, true);
  assert.equal(gMaster.memeAdd, true);
  assert.equal(gMaster.memeMasterManage, true);
  assert.equal(gMaster.remind, true);
  assert.equal(gMaster.screenshot, true);
  assert.equal(gMaster.recall, true);
  assert.equal(gMaster.allowedMediaRefs.size, 2);
  assert.equal(gMaster.allowedMediaRefs.has("inbound/x.png"), true);
  assert.equal(gMaster.allowedMediaRefs.has("inbound/y.gif"), true);
  assert.equal(gMaster.allowedMediaRefs.has("inbound/z.gif"), false);

  const gMemberNoAria2 = resolveWorkerPolicy({
    kind: "group",
    groupId: "200",
    isMaster: false,
    aria2Configured: false,
    ehGroups: new Set(["200"]),
    gifAutoCollect: true,
    roundMediaRefs: [],
  })!;
  assert.ok(gMemberNoAria2);
  assert.equal(gMemberNoAria2.download, false);
  assert.equal(gMemberNoAria2.eh, true);
  assert.equal(gMemberNoAria2.memeAdd, false);
  assert.equal(gMemberNoAria2.memeMasterManage, false);
  assert.equal(gMemberNoAria2.allowedMediaRefs.size, 0);
  assert.equal(gMemberNoAria2.sandbox, true);
  assert.equal(gMemberNoAria2.web, true);
});
