/**
 * 多平台隔离修复回归（阶段 ③ code-review r-mxehhwa3-95f59e 三透镜核验确认项）。
 *
 * 覆盖：
 *  - engagementOf 参数顺序（Critical）：engageModeOf(chatKey, groups)，runtime 接线不得颠倒；
 *  - fish.drain 的 drainableOf 谓词：掉线平台的 outbox 队列在补发时原地留着，不被 emit 的 notSent 丢掉；
 *  - 私聊入站图片与群聊同一规划（planRoundImages，私聊单条即整轮）：QQ / 微信私聊 inline 直读，fallback 给 look 提示；
 *  - 私聊记忆主体按会话平台派生（formatSubjectId），不写死 qq:<号>；
 *  - QQ_ENABLED=false 时不把 MASTER_QQ / GROUPS 注入 masters / groupsByPlatform；
 *  - fs 围栏对齐 WECHAT_STATE_DIR 的绝对路径 + realpath 封禁（YUGANG_HOME 覆写、符号链接绕过）；
 *  - watch 工具放开非数字平台 id（微信）且按平台拦截关注主人；
 *  - mastersOf 合并旧单字符串与多平台映射并过滤空串。
 *
 * runtime.ts 是模块加载即建 OneBot 的单例，不可在单测里 import：其接线以源码守卫断言
 *（与 test/local-draw-command.test.ts 的「接线守卫」同款），可导入的纯函数一律行为测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, type Conversation } from "@earendil-works/pi-durable";
import { openFish, type Fish } from "../src/harness.ts";
import type { WatchedPerson } from "../src/store.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import { engageModeOf } from "../src/channel/engage-mode.ts";
import { formatSubjectId, platformOfChatKey } from "../src/channel/address.ts";
import { planRoundImages } from "../src/qq/round-images.ts";
import { withContext } from "../src/channel/debounce.ts";
import { fenceReadablePath, isBlockedRepoPath, mastersOf } from "../src/tools/fs-shared.ts";
import { runWatchCommand, type WatchCommandDeps } from "../src/commands/watch.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { ShrinkResult } from "../src/media/shrink-image.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STATE_SRC = readFileSync(join(ROOT, "src/app/state.ts"), "utf8");
const BOOT_SRC = readFileSync(join(ROOT, "src/app/boot.ts"), "utf8");
const INBOUND_SRC = readFileSync(join(ROOT, "src/inbound/pipeline.ts"), "utf8");
const LIFECYCLE_SRC = readFileSync(join(ROOT, "src/app/lifecycle.ts"), "utf8");
const ctx = BACKGROUND_CONTEXT;
const prompts = loadPrompts(join(ROOT, "prompt"));
const manifests = loadToolManifests(join(ROOT, "src/tools"), { memeTags: prompts.memeTags });
mergeToolMessages(manifests, prompts.messages);

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function rm(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

// ───────────────────────── ① engagementOf 参数顺序（Critical） ─────────────────────────

test("engageModeOf(chatKey, groups)：群名单按平台隔离，白名单群 free、其余 legacy", () => {
  const groups = { qq: ["1001"], wechat: ["room_1"] };
  assert.equal(engageModeOf("qq:group:1001", groups), "free");
  assert.equal(engageModeOf("qq:group:1001#凯尔希", groups), "free", "人格后缀不影响判群");
  assert.equal(engageModeOf("qq:group:2002", groups), "legacy");
  assert.equal(engageModeOf("wechat:group:room_1", groups), "free");
  assert.equal(engageModeOf("wechat:private:wx_1", groups), "legacy", "私聊恒 legacy");
  assert.equal(engageModeOf("qq:private:1001", groups), "legacy");
  // 颠倒传参（线上根因：groups 当 chatKey）：chatKey 位置收到对象，parseChatAddress 直接 TypeError
  assert.throws(() => engageModeOf(groups as unknown as string, "qq:group:1001" as unknown as typeof groups), TypeError);
});

test("接线守卫：runtime 的 engagementOf 必须是 engageModeOf(chatKey, groupsByPlatform)，不得颠倒参数", () => {
  assert.match(BOOT_SRC, /engagementOf:\s*\(chatKey: string\)\s*=>\s*engageModeOf\(chatKey,\s*groupsByPlatform\)/);
  assert.equal(/engageModeOf\(\s*groupsByPlatform/.test(BOOT_SRC), false, "engageModeOf 第一参必须是 chatKey");
});

// ───────────────────────── ② fish.drain 的平台故障隔离 ─────────────────────────

function makeModels() {
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  return models;
}

test("fish.drain：drainableOf 返回 false 的会话不冲刷、队列原地留着，平台恢复后再 drain 能补发出来", async (t) => {
  const mediaRoot = tempDir("yg-drainable-m-");
  const workspaceRoot = tempDir("yg-drainable-w-");
  t.after(() => {
    rm(mediaRoot);
    rm(workspaceRoot);
  });
  const emitted: string[] = [];
  // 掉线平台的会话 id（fish.group 之后才有）；drainableOf 是 openFish 时注入的闭包，引用这个可变集合
  const offline = new Set<number>();
  const fish = await openFish({
    storage: new MemoryStorage(),
    models: makeModels(),
    model: { provider: "faux", modelId: "faux-1" },
    promptRoot: join(ROOT, "prompt"),
    mediaRoot,
    workspaceRoot,
    drainableOf: (conversationId) => !offline.has(Number(conversationId)),
    emit: (_id, payload) => {
      emitted.push(payload.items[0] ?? payload.media ?? "");
      return [emitted.length];
    },
    react: () => {},
  });
  t.after(async () => {
    await fish.close();
  });
  const online = await fish.group("qq:group:1001");
  const dropped = await fish.group("wechat:private:wx_1");
  offline.add(Number(dropped.id));
  await fish.enqueue(online.id, { items: ["QQ 在线"], quote: false, at: Date.now(), key: "mech:qq" });
  await fish.enqueue(dropped.id, { items: ["微信掉线"], quote: false, at: Date.now(), key: "mech:wx" });

  // 微信掉线：只冲 QQ 会话；微信的队列不能被碰（否则 emit 的 notSent:true 会把队首永久丢掉）
  assert.equal(await fish.drain(), 1);
  assert.deepEqual(emitted, ["QQ 在线"]);
  // 显式把掉线会话塞进 extra 也无效（extra 是并集不是白名单，谓词才是闸）
  assert.equal(await fish.drain([dropped.id]), 0);
  assert.deepEqual(emitted, ["QQ 在线"]);

  // 微信重连：同一条队列原样补发
  offline.clear();
  assert.equal(await fish.drain(), 1);
  assert.deepEqual(emitted, ["QQ 在线", "微信掉线"]);
});

test("fish.drain：没有 drainableOf 时保持全量冲刷（旧接线 / 单平台行为不变）", async (t) => {
  const mediaRoot = tempDir("yg-drainable-legacy-m-");
  const workspaceRoot = tempDir("yg-drainable-legacy-w-");
  t.after(() => {
    rm(mediaRoot);
    rm(workspaceRoot);
  });
  let count = 0;
  const fish = await openFish({
    storage: new MemoryStorage(),
    models: makeModels(),
    model: { provider: "faux", modelId: "faux-1" },
    promptRoot: join(ROOT, "prompt"),
    mediaRoot,
    workspaceRoot,
    emit: () => [++count],
    react: () => {},
  });
  t.after(async () => {
    await fish.close();
  });
  const a = await fish.group("qq:group:1001");
  const b = await fish.group("wechat:private:wx_1");
  await fish.enqueue(a.id, { items: ["a"], quote: false, at: Date.now(), key: "a" });
  await fish.enqueue(b.id, { items: ["b"], quote: false, at: Date.now(), key: "b" });
  assert.equal(await fish.drain(), 2);
});

test("接线守卫：runtime 给 openFish 注入 drainableOf=conversationDrainable，drainLoop 不再拿 fish.drain(ids) 当白名单", () => {
  assert.match(BOOT_SRC, /drainableOf:\s*\(conversationId\)\s*=>\s*conversationDrainable\(Number\(conversationId\)\)/);
  const loop = STATE_SRC.slice(STATE_SRC.indexOf("async function drainLoop"), STATE_SRC.indexOf("function drainableConversationIds"));
  assert.match(loop, /await fish\.drain\(\)/, "drainLoop 必须走全量 drain 由谓词过滤");
  assert.equal(/fish\.drain\(drainIds\)/.test(loop), false, "fish.drain(extra) 是并集不是白名单，不能用它隔离掉线平台");
});

// ───────────────────────── ④ 私聊入站图片规划 ─────────────────────────

const shrink = (_input: { file: string }): ShrinkResult => ({ ok: true, buffer: Buffer.from("compressed"), mimeType: "image/jpeg" });

/**
 * 私聊单条即整轮：与已退役的 planPrivateRoundImages 同语义，直接走存活的 planRoundImages 内核
 * （burst 只含 anchor 自身；planRoundImages 未改动该行时按引用相等透传 anchor）。
 */
async function planPrivateRound(anchor: ChannelMessage, mediaRoot: string, inline: boolean) {
  const line = { ...anchor, at: 0 } as never;
  const plan = await planRoundImages(anchor, [line], mediaRoot, inline, prompts.messages, shrink);
  const rewritten = plan.messages[0];
  if (rewritten === undefined || (rewritten as unknown) === line) return { ...plan, anchor };
  return {
    ...plan,
    anchor: {
      ...anchor,
      text: rewritten.text,
      ...(rewritten.forward !== undefined ? { forward: rewritten.forward } : {}),
      ...(rewritten.quoted !== undefined ? { quoted: rewritten.quoted } : {}),
    },
  };
}

function privateChat(platform: "qq" | "wechat", partial: Partial<ChannelMessage> = {}): ChannelMessage {
  const id = platform === "qq" ? "1001" : "wx_master";
  return {
    chatKey: `${platform}:private:${id}`,
    platform,
    kind: "private",
    userId: id,
    nickname: platform === "qq" ? "主人" : "微信主人",
    text: "这是什么",
    mentionsBot: false,
    images: [],
    imageSegments: [],
    replyIds: [],
    ...partial,
  };
}

test("私聊图片（inline）：QQ / 微信私聊的直发图都换成 [图片#1] 编号 + 压缩 block，引用图按编号对齐", async (t) => {
  const mediaRoot = tempDir("yg-private-img-");
  t.after(() => rm(mediaRoot));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound/a.jpg"), "fixture");
  writeFileSync(join(mediaRoot, "inbound/q.jpg"), "fixture");
  for (const platform of ["qq", "wechat"] as const) {
    const msg = privateChat(platform, {
      text: "[图片 inbound/a.jpg] 这是什么",
      images: [{ ref: "inbound/a.jpg", index: 0 }],
      replyIds: ["m1"],
      quoted: { id: "m1", nickname: "群友", userId: "9", text: "", images: ["inbound/q.jpg"] },
    });
    const plan = await planPrivateRound(msg, mediaRoot, true);
    assert.equal(plan.lookHint, false, `${platform}：inline 模式不给 look 提示`);
    assert.equal(plan.blocks.length, 2, `${platform}：直发图 + 引用图各一个 block`);
    assert.equal(plan.numbers.get("inbound/a.jpg"), 1, `${platform}：直发图优先占 1 号`);
    assert.equal(plan.numbers.get("inbound/q.jpg"), 2);
    assert.match(plan.anchor.text, /\[图片#1[^\]]*inbound\/a\.jpg[^\]]*\]/, `${platform}：anchor 正文已换编号标签`);
    assert.equal(plan.anchor.chatKey, msg.chatKey, "重写后的 anchor 保留会话键等原字段");
    const round = withContext(plan.anchor, [], [], {
      master: {},
      messages: prompts.messages,
      imageNumbers: plan.numbers,
      gifFrames: plan.gifFrames,
    });
    assert.match(round.content, /\[图片#1/, `${platform}：私聊上下文里出现编号图`);
    assert.match(round.content, /\[图片#2/, `${platform}：引用原文里的图也按编号对齐`);
    assert.doesNotMatch(round.content, /\[图片 inbound\/a\.jpg\]/, "原 inbound 引用不再裸露");
  }
});

test("私聊图片（fallback）：保留 [图片 inbound/…] 并触发 look 提示，不产生 image block", async (t) => {
  const mediaRoot = tempDir("yg-private-img-fb-");
  t.after(() => rm(mediaRoot));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound/a.jpg"), "fixture");
  for (const platform of ["qq", "wechat"] as const) {
    const msg = privateChat(platform, { text: "[图片 inbound/a.jpg] 这是什么", images: [{ ref: "inbound/a.jpg" }] });
    const plan = await planPrivateRound(msg, mediaRoot, false);
    assert.equal(plan.blocks.length, 0);
    assert.equal(plan.tags.length, 0);
    assert.equal(plan.lookHint, true, `${platform}：fallback 模式给 look 提示`);
    assert.equal(plan.anchor.text, msg.text, "fallback 不改正文（look 要拿 inbound 路径）");
  }
});

test("私聊没图：规划是恒等（无 block、无标签、无提示），anchor 原样返回", async (t) => {
  const mediaRoot = tempDir("yg-private-img-none-");
  t.after(() => rm(mediaRoot));
  const msg = privateChat("wechat");
  const plan = await planPrivateRound(msg, mediaRoot, true);
  assert.equal(plan.anchor, msg, "无图时 anchor 应是同一引用");
  assert.equal(plan.blocks.length, 0);
  assert.equal(plan.tags.length, 0);
  assert.equal(plan.lookHint, false);
});

test("接线守卫：privateChatStage / runPreparedPrivateBatch 接入与群聊一致的图片规划（imageBlocks / tags / lookHint / imageNumbers / sameSentByRef）", () => {
  const start = INBOUND_SRC.indexOf("async function runPreparedPrivateBatch");
  const end = INBOUND_SRC.indexOf("/** 入站接线", start);
  const stage = INBOUND_SRC.slice(start, end);
  assert.match(stage, /planRoundImages\(\s*anchor,\s*burstMessages,\s*mediaRoot,\s*inlineVisionOn\(chatKey\),\s*fish\.prompts\.messages,/);
  assert.match(stage, /matchSameSent/);
  assert.match(stage, /withContext\(anchor, recentBucket, plan\.messages, \{/);
  assert.match(stage, /imageNumbers: plan\.numbers/);
  assert.match(stage, /gifFrames: plan\.gifFrames/);
  assert.match(stage, /sameSentByRef: plan\.sameSentByRef/);
  assert.match(stage, /tags: plan\.tags/);
  assert.match(stage, /hasMasterSpeaker: entries\.some\([^\n]*isMasterUserOn\(masters, platformOfChatKey\(chatKey\), entry\.msg\.userId\)\), \.\.\.\(plan\.lookHint \? \{ hasLookImages: true \} : \{\}\),/, "look 提示经 hasLookImages 走 finalizeRoundText，并按本批发言人传 hasMasterSpeaker");
  assert.match(stage, /imageBlocks: plan\.blocks/);
});

// ───────────────────────── ⑩ 私聊记忆主体按平台派生 ─────────────────────────

test("私聊记忆主体：formatSubjectId(platform, id) 按会话平台派生，不写死 qq:<号>", () => {
  assert.equal(formatSubjectId("wechat", "wx_master"), "wechat:wx_master");
  assert.equal(formatSubjectId("qq", 1001), "qq:1001");
  assert.equal(platformOfChatKey("wechat:private:wx_master"), "wechat");
  const start = INBOUND_SRC.indexOf("async function runPreparedPrivateBatch");
  const stage = INBOUND_SRC.slice(start, INBOUND_SRC.indexOf("/** 入站接线", start));
  assert.match(stage, /const platform = platformOfChatKey\(chatKey\) \?\? "qq";/);
  assert.match(stage, /formatSubjectId\(platform, anchor\.userId\)/);
  assert.match(stage, /formatSubjectId\(platform, qq\)/);
  assert.equal(stage.includes("`qq:${qq}`"), false, "私聊发言人主体不得写死 qq: 前缀");
});

// ───────────────────────── ⑪ QQ_ENABLED=false 不注入 QQ 主人 / 群 ─────────────────────────

test("接线守卫：QQ 关闭时 MASTER_QQ / GROUPS 不进 masters / groupsByPlatform（不空跑 QQ，也不掩盖缺主告警）", () => {
  const mastersDecl = STATE_SRC.slice(STATE_SRC.indexOf("const masters: MasterMap"), STATE_SRC.indexOf("/** 可搭话（GROUPS"));
  assert.match(mastersDecl, /\.\.\.\(config\.qqEnabled \? \{ qq: config\.master \} : \{\}\)/);
  assert.match(mastersDecl, /\.\.\.\(config\.wechatEnabled \? \{ wechat: config\.masterWechat \} : \{\}\)/);
  assert.equal(/\{\s*qq: config\.master,/.test(mastersDecl), false, "不得无条件登记 QQ 主人");
  assert.match(mastersDecl, /\.\.\.\(config\.qqEnabled \? \{ qq: config\.groups \} : \{\}\)/);
  assert.equal(/^\s*qq: config\.groups,/m.test(mastersDecl), false, "不得无条件登记 QQ 群白名单");
  // 缺主告警仍然以归一化后的 masters 为准（QQ 关闭 + 微信未配 → 告警）
  assert.match(LIFECYCLE_SRC, /if \(!hasAnyMaster\(masters\)\) \{\s*console\.error\("\[鱼缸\] 没设 MASTER_QQ \/ MASTER_WECHAT"\);/);
});

test("mastersOf：旧单字符串与多平台映射合并，空串一律剔除", () => {
  assert.deepEqual(mastersOf({ masters: {}, master: "1001" }), { qq: "1001" }, "空 masters 不吞掉旧单字符串主人");
  assert.deepEqual(mastersOf({ master: "1001" }), { qq: "1001" });
  assert.deepEqual(mastersOf({ masters: { qq: "" } }), {}, "空串主人不注册主人工具");
  assert.deepEqual(mastersOf({ masters: { wechat: "wx" }, master: "" }), { wechat: "wx" });
  assert.deepEqual(mastersOf({ masters: { qq: "2000" }, master: "1001" }), { qq: "2000" }, "masters 里的非空值优先于旧单字符串");
  assert.deepEqual(mastersOf({ masters: { qq: "", wechat: "wx" }, master: "1001" }), { qq: "1001", wechat: "wx" }, "masters.qq 为空串时回退旧单字符串");
  assert.deepEqual(mastersOf({}), {});
});

// ───────────────────────── ⑫ fs 围栏：WECHAT_STATE_DIR 绝对路径 + realpath ─────────────────────────

test("isBlockedRepoPath：对任意 root 都封 var/wechat（含归一化穿越），仓库内其它路径不受影响", () => {
  const root = tempDir("yg-fence-root-");
  try {
    assert.equal(isBlockedRepoPath(root, join(root, "var", "wechat")), true);
    assert.equal(isBlockedRepoPath(root, join(root, "var", "wechat", "state.json")), true);
    assert.equal(isBlockedRepoPath(root, join(root, "var", "x", "..", "wechat", "state.json")), true, "穿越归一化后仍封");
    assert.equal(isBlockedRepoPath(root, join(root, "var", "wechat-other")), false, "只封 var/wechat 本身与子路径");
    assert.equal(isBlockedRepoPath(root, join(root, "src", "index.ts")), false);
    assert.equal(isBlockedRepoPath(root, root), false, "根自身不封");
    // 旧宿主 read / write / grep / tree 已退役（五件套只经 sidecar）：封禁基线保留给媒体读路径与沙盒透明同步
    assert.equal(isBlockedRepoPath(root, join(root, "var", "x", "..", "wechat")), true, "目录本身同样封");
  } finally {
    rm(root);
  }
});

test("fenceReadablePath：仓库内指向 var/wechat 的符号链接别名也封（realpath 比对），链接本身不跟随", () => {
  const root = tempDir("yg-fence-link-");
  try {
    mkdirSync(join(root, "var", "wechat"), { recursive: true });
    writeFileSync(join(root, "var", "wechat", "state.json"), "{}");
    // 别名目录 → var/wechat：字面路径 data/state.json 不在封禁前缀，但 realpath 落在 var/wechat 内
    symlinkSync(join(root, "var", "wechat"), join(root, "data"));
    assert.equal(isBlockedRepoPath(root, join(root, "data", "state.json")), false, "纯字面判定看不出别名（所以 fence 必须比 realpath）");
    assert.deepEqual(fenceReadablePath(root, join(root, "data", "state.json")), { ok: false, reason: "outside" });
    // 最终分量本身是链接：一律 link（不跟随）
    symlinkSync(join(root, "var", "wechat", "state.json"), join(root, "alias.json"));
    assert.deepEqual(fenceReadablePath(root, join(root, "alias.json")), { ok: false, reason: "link" });
    // 正常文件照常可读
    writeFileSync(join(root, "README.md"), "x");
    assert.equal(fenceReadablePath(root, join(root, "README.md")).ok, true);
  } finally {
    rm(root);
  }
});

test("YUGANG_HOME 覆写后（微信状态目录不在 var/wechat）：改写后的位置同样硬封禁", () => {
  // 子进程里改 env：paths.ts 在模块加载时按 env 派生 WECHAT_STATE_DIR，纯路径判定、不落任何文件
  const probe = join(ROOT, "data-probe-wechat");
  const script = [
    "const p = await import('./src/paths.ts');",
    "const m = await import('./src/tools/fs-shared.ts');",
    "const full = p.REPO_ROOT + '/data-probe-wechat/wechat/state.json';",
    "console.log(JSON.stringify({ stateDir: p.WECHAT_STATE_DIR, blocked: m.isBlockedRepoPath(p.REPO_ROOT, full), fenced: m.fenceReadablePath(p.REPO_ROOT, full).ok }));",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    env: { ...process.env, YUGANG_HOME: probe },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `子进程失败：${result.stderr}`);
  const out = JSON.parse(result.stdout.trim()) as { stateDir: string; blocked: boolean; fenced: boolean };
  assert.equal(out.stateDir, join(probe, "wechat"));
  assert.equal(out.blocked, true, "YUGANG_HOME 改写后的微信状态目录必须硬封禁");
  assert.equal(out.fenced, false, "媒体读路径的符号链接围栏同样拒绝");
});

// ───────────────────────── ⑬ /关注 命令：非数字平台 id ─────────────────────────

function watchRig(members: { userId: string; nickname: string }[]) {
  const watch = { people: [] as WatchedPerson[] };
  const fish = {
    prompts: { messages: prompts.messages },
    harness: {
      snapshot: async () => watch,
      commit: async (fn: (tx: { doc: () => Promise<typeof watch> }) => Promise<void>) => {
        await fn({ doc: async () => watch });
      },
    },
  } as unknown as Fish;
  const conv = { id: "conv-watch" } as unknown as Conversation;
  const deps: WatchCommandDeps = {
    getFish: () => fish,
    ctx,
    master: { qq: "1001", wechat: "wx_master" },
    groupMembersOf: async () => members,
  };
  return { watch, conv, deps };
}

const watchMsg = (chatKey: string, userId: string): ChannelMessage =>
  ({ chatKey, userId, text: "/关注", mentionsBot: false, messageId: "m-1" }) as ChannelMessage;

test("/关注 命令：微信 ilink 用户 id（含字母 / 下划线）可加入特别关注，非法 id 拒绝，主人按平台拦截", async () => {
  // 微信群：字母下划线 id 由引用 / @ 机器给出（targetToken），通过形态校验且在成员名单内 → 入名单
  const wx = watchRig([{ userId: "wx_friend_01", nickname: "朋友" }, { userId: "wx_master", nickname: "主人" }]);
  const wxMsg = watchMsg("wechat:group:room_1", "wx_master");
  const added = await runWatchCommand(wx.deps, wx.conv, wxMsg, { action: "add", targetToken: "wx_friend_01", note: "下次叫他宝宝" });
  assert.doesNotMatch(added, /得给我那个人的号/);
  assert.deepEqual(
    wx.watch.people.map((p) => p.userId),
    ["wx_friend_01"],
  );

  // 形态校验：空、含空白、含会话键分隔符的 id 机械拒绝（这些会让 platform:kind:id 地址拒解）
  const needId = prompts.messages["watch_need_id"]!;
  for (const bad of ["", "  ", "wx 1", "wx#1", "wx:1"]) {
    assert.equal(
      await runWatchCommand(wx.deps, wx.conv, wxMsg, { action: "add", targetToken: bad, note: "n" }),
      needId,
      `id ${JSON.stringify(bad)} 应被拒绝`,
    );
  }
  // 不在当前群成员名单的 id 拒绝（抄错号）
  assert.match(await runWatchCommand(wx.deps, wx.conv, wxMsg, { action: "add", targetToken: "wx_nobody", note: "n" }), /不在这个群里/);
  // 主人不入名单：按会话平台判主人（微信主人在微信群被拦；QQ 主人的号出现在微信群不算主人）
  assert.match(await runWatchCommand(wx.deps, wx.conv, wxMsg, { action: "add", targetToken: "wx_master", note: "n" }), /你是我的主人/);
  assert.match(
    await runWatchCommand(wx.deps, wx.conv, wxMsg, { action: "add", targetToken: "1001", note: "n" }),
    /不在这个群里/,
    "QQ 主人的号在微信群不是主人，按成员名单校验拒绝",
  );

  // QQ 群仍可按数字号加（触发者是 QQ 主人）
  const qq = watchRig([{ userId: "2000", nickname: "群友" }]);
  assert.equal(
    await runWatchCommand(qq.deps, qq.conv, watchMsg("qq:group:42", "1001"), { action: "add", targetToken: "2000", note: "群友" }),
    "记住了：群友(2000)——群友",
  );
});
