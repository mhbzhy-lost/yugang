import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createWorkerVideoTool } from "../src/worker/stream-video-tools.ts";
import { deliverWorkerProducedMedia } from "../src/worker/media-delivery.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { createProductionWorkerToolset } from "../src/app/worker-wiring-tools.ts";
import { REPO_ROOT } from "../src/paths.ts";

function makeManifests() {
  return loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: ["开心"] });
}

test("Worker policy：群聊启用 streamRead/videoWatch，私聊关闭 streamRead，好友未开 chatDraw 返回 undefined", () => {
  const groupPolicy = resolveWorkerPolicy({ kind: "group", groupId: "174408629", isMaster: false });
  assert.ok(groupPolicy);
  assert.equal(groupPolicy.streamRead, true);
  assert.equal(groupPolicy.videoWatch, true);

  const privatePolicy = resolveWorkerPolicy({ kind: "private", isMaster: true });
  assert.ok(privatePolicy);
  assert.equal(privatePolicy.streamRead, false);
  assert.equal(privatePolicy.videoWatch, true);

  const friendDenied = resolveWorkerPolicy({ kind: "private", isMaster: false, isFriendPrivate: true, chatDrawEnabled: false });
  assert.equal(friendDenied, undefined);
});

test("createWorkerVideoTool：无 LiveDoc/subId 依赖，解析 B 站视频并通过 verifiedUrls 回传 canonical URL", async () => {
  const manifests = makeManifests();
  const manifest = manifests.get("video")!;
  const fakeBili = {
    view: async (bvid: string) => ({
      bvid,
      aid: 1,
      cid: 2,
      title: "测试视频标题",
      desc: "测试简介 https://unverified.example.com/ad",
      durationSeconds: 120,
      pubdate: 1_700_000_000,
      owner: { mid: 42, name: "测试UP主" },
      stat: { view: 1000, danmaku: 50, reply: 10, favorite: 20, coin: 30, share: 5, like: 88 },
    }),
    hotReplies: async () => [],
    danmakuXml: async () => "",
  };
  const tool = createWorkerVideoTool({
    manifest,
    biliClient: fakeBili,
  });
  const res = await tool.execute({ url: "https://www.bilibili.com/video/BV1xx411c7mD" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(res.isError, undefined);
  assert.match(res.text, /测试视频标题/);
  assert.deepEqual(res.verifiedUrls, ["https://www.bilibili.com/video/BV1xx411c7mD"]);
});

test("deliverWorkerProducedMedia：放行沙盒产出图并跳过已交付 draw 图，拒绝路径穿越与 meme-inbox", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "yg-worker-media-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const chatDir = join(root, "qq_group_174408629");
  mkdirSync(join(chatDir, "screenshots"), { recursive: true });
  mkdirSync(join(chatDir, "gen"), { recursive: true });
  mkdirSync(join(root, "meme-inbox"), { recursive: true });
  writeFileSync(join(chatDir, "screenshots", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(chatDir, "gen", "draw.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(root, "meme-inbox", "raw.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const sent: Array<Record<string, unknown>> = [];
  const res = await deliverWorkerProducedMedia({
    chatKey: "qq:group:174408629",
    sandboxDir: chatDir,
    mediaRoot: root,
    mediaPaths: [
      "screenshots/shot.png",
      "gen/draw.png",
      "../meme-inbox/raw.png",
      "meme-inbox/raw.png",
      "screenshots/missing.png",
    ],
    drawDeliveredPaths: new Set(["gen/draw.png"]),
    enqueue: async (payload) => {
      sent.push(payload as unknown as Record<string, unknown>);
    },
    now: () => 1_700_000_000_000,
  });

  assert.deepEqual(res.delivered, ["screenshots/shot.png"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.media, "screenshots/shot.png");
});

test("createProductionWorkerToolset：群聊 Worker 挂载 video 且不挂载 read_stream/grep_stream/recall_messages/say_*/react/config", () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "174408629", isMaster: false })!;
  const built = createProductionWorkerToolset({
    input: {
      conversationId: "1",
      chatKey: "qq:group:174408629",
      chatDir: "qq_group_174408629",
      kind: "group",
      groupId: "174408629",
      isMaster: false,
      deliveryMode: "inject",
      task: "test",
      jobId: "j1",
      drawScopeId: "d1",
    },
    policy,
    currentDate: "2026-12-28",
    drawScopeId: "d1",
    signal: new AbortController().signal,
    deps: {
      mediaRoot: "/tmp",
      chatlogRoot: "/tmp",
    },
  });
  const names = new Set(built.tools.map((x) => x.name));
  assert.equal(names.has("read_stream"), false);
  assert.equal(names.has("grep_stream"), false);
  assert.equal(names.has("recall_messages"), false);
  assert.equal(names.has("video"), true);
  for (const forbidden of ["say_words", "say_meme", "say_voice", "say_media", "react", "config"]) {
    assert.equal(names.has(forbidden), false, `Worker 不得暴露 ${forbidden}`);
  }
});
