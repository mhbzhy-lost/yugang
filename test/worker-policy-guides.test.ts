import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { createReadGuideTool } from "../src/worker/guides.ts";

test("resolveWorkerPolicy enforces fine-grained download, meme master/mediaRef, ehGroups, and friend-private chatDrawFastOnly", () => {
  const friendOff = resolveWorkerPolicy({
    kind: "private",
    isMaster: false,
    isFriendPrivate: true,
    chatDrawEnabled: false,
    aria2Configured: true,
  });
  assert.equal(friendOff, undefined);

  const friendOn = resolveWorkerPolicy({
    kind: "private",
    isMaster: false,
    isFriendPrivate: true,
    chatDrawEnabled: true,
    aria2Configured: true,
  });
  assert.ok(friendOn);
  assert.equal(friendOn.chatDrawFastOnly, true);
  assert.equal(friendOn.draw, true);
  assert.equal(friendOn.sandbox, false);
  assert.equal(friendOn.web, false);
  assert.equal(friendOn.download, false);
  assert.equal(friendOn.eh, false);
  assert.equal(friendOn.memeAdd, false);
  assert.equal(friendOn.memeMasterManage, false);
  assert.equal(friendOn.remind, false);
  assert.equal(friendOn.screenshot, false);

  const member = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: false,
    ehGroups: new Set(["99999"]),
    gifAutoCollect: true,
    roundMediaRefs: ["inbound/a.gif", "inbound/b.png"],
    aria2Configured: true,
  });
  assert.ok(member);
  assert.equal(member.download, false);
  assert.equal(member.eh, false);
  assert.equal(member.memeMasterManage, false);
  assert.equal(member.memeAdd, true);
  assert.equal(member.memeRead, true);
  assert.equal(member.sandbox, true);
  assert.equal(member.web, true);
  assert.equal(member.chatDrawFastOnly, false);
  assert.deepEqual([...member.allowedMediaRefs], ["inbound/a.gif", "inbound/b.png"]);

  const memberNoAuto = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: false,
    ehGroups: new Set(["10001"]),
    gifAutoCollect: false,
    roundMediaRefs: ["inbound/a.gif"],
    aria2Configured: true,
  });
  assert.ok(memberNoAuto);
  assert.equal(memberNoAuto.eh, true);
  assert.equal(memberNoAuto.memeAdd, false);
  assert.equal(memberNoAuto.download, false);

  const masterPrivate = resolveWorkerPolicy({
    kind: "private",
    isMaster: true,
    aria2Configured: true,
  });
  assert.ok(masterPrivate);
  assert.equal(masterPrivate.download, true);
  assert.equal(masterPrivate.eh, true);
  assert.equal(masterPrivate.memeMasterManage, true);
  assert.equal(masterPrivate.memeAdd, true);
  assert.equal(masterPrivate.remind, false);
  assert.equal(masterPrivate.screenshot, false);

  const masterNoAria2 = resolveWorkerPolicy({
    kind: "private",
    isMaster: true,
    aria2Configured: false,
  });
  assert.ok(masterNoAria2);
  assert.equal(masterNoAria2.download, false);
});

test("createReadGuideTool reads 3 domain SOPs (reusing agents/{meme-ingest,eh,download}/system.md) and TOOL.md guide bodies fail-closed", async () => {
  const manifests = [...loadToolManifests(join(process.cwd(), "src/tools"), {
    memeTags: ["开心", "疑惑"],
  }).values()];
  const loadedGuides = new Set<string>();

  const memberPolicy = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: false,
    ehGroups: new Set(["99999"]),
    gifAutoCollect: true,
    roundMediaRefs: ["inbound/a.gif"],
    aria2Configured: true,
  })!;
  const memberGuide = createReadGuideTool({
    policy: memberPolicy,
    agentsRoot: AGENTS_ROOT,
    promptRoot: PROMPT_ROOT,
    manifests,
    loadedGuides,
  });

  const deniedDownload = await memberGuide.execute({ topic: "download" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(deniedDownload.isError, true);
  assert.equal(deniedDownload.text, "guide_not_allowed");
  assert.equal(loadedGuides.has("download"), false);

  const deniedEh = await memberGuide.execute({ topic: "eh" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(deniedEh.isError, true);
  assert.equal(deniedEh.text, "guide_not_allowed");
  assert.equal(loadedGuides.has("eh"), false);

  // 群聊 streamRead / videoWatch 开启：read_stream / grep_stream / video 的 TOOL.md 指南可读
  for (const topic of ["read_stream", "grep_stream", "video"]) {
    const res = await memberGuide.execute({ topic }, { signal: new AbortController().signal, step: 1 });
    assert.equal(res.isError, undefined, `${topic} 指南应可读`);
    assert.ok((res.text as string).length > 0);
    assert.equal(loadedGuides.has(topic), true);
  }
  // 主人私聊 streamRead 关闭：read_stream / grep_stream 严格 fail-closed
  const privateGuide = createReadGuideTool({
    policy: resolveWorkerPolicy({ kind: "private", isMaster: true })!,
    agentsRoot: AGENTS_ROOT,
    promptRoot: PROMPT_ROOT,
    manifests,
  });
  for (const topic of ["read_stream", "grep_stream"]) {
    const res = await privateGuide.execute({ topic }, { signal: new AbortController().signal, step: 1 });
    assert.equal(res.isError, true, `${topic} 在 streamRead=false 时必须拒绝`);
    assert.equal(res.text, "guide_not_allowed");
  }

  const memeRes = await memberGuide.execute({ topic: "meme" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(memeRes.isError, undefined);
  assert.ok(loadedGuides.has("meme"));
  const memeTags = readFileSync(join(PROMPT_ROOT, "meme-tags.md"), "utf8").trim().split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  assert.ok(memeTags.length > 0);
  assert.ok(memeRes.text.includes(memeTags[0]!), "meme SOP should include meme-tags lexicon");

  const remindRes = await memberGuide.execute({ topic: "remind" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(remindRes.isError, undefined);
  assert.ok(loadedGuides.has("remind"));
  const remindManifest = manifests.find((m) => m.name === "remind")!;
  assert.equal(remindRes.text, remindManifest.guide);

  const masterPolicy = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: true,
    aria2Configured: true,
  })!;
  const masterLoaded = new Set<string>();
  const masterGuide = createReadGuideTool({
    policy: masterPolicy,
    agentsRoot: AGENTS_ROOT,
    promptRoot: PROMPT_ROOT,
    manifests,
    loadedGuides: masterLoaded,
  });

  const ehRes = await masterGuide.execute({ topic: "eh" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(ehRes.isError, undefined);
  assert.ok(masterLoaded.has("eh"));
  assert.ok(ehRes.text.includes("eh_browse"));

  const dlRes = await masterGuide.execute({ topic: "download" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(dlRes.isError, undefined);
  assert.ok(masterLoaded.has("download"));
  assert.ok(dlRes.text.includes("magnet_download"));

  const systemMd = readFileSync(join(AGENTS_ROOT, "worker/system.md"), "utf8");
  assert.ok(systemMd.length <= 2000, `agents/worker/system.md too long: ${systemMd.length}`);
  assert.ok(systemMd.includes("{{currentDate}}"), "agents/worker/system.md must include {{currentDate}}");
  assert.ok(!systemMd.includes("draw-model-guides"), "system.md must not inline draw-model-guides");
  assert.ok(!systemMd.includes("meme-tags"), "system.md must not inline meme-tags");
});
