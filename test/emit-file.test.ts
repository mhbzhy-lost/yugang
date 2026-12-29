/**
 * 出站文件通道（2026-12-21）：`OutboundPayload.file`（+ 可选 `fileName`）→ createEmit 的 file 分支 → `adapter.sendFile`。
 *  - QQ：群聊 / 私聊都走适配器 sendFile（OneBot upload_*_file），绝对路径 = resolve(mediaRoot, file)，展示名原样透传；
 *  - 能力为 false / 未实现 sendFile 的适配器（微信）：notSent 的 ChannelSendFailure（drain 丢队首不卡死），零触达协议层；
 *  - 防御纵深：越界 / 非白名单类型 / 不存在的文件在 emit 层再被 validateFile 拦一次（哪怕入队方已校验过）；
 *  - 文件不记进原话簿文本行（items 为空）、sentIds 只含真实发出的条、幂等键照常记账。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createEmit } from "../src/app/emit.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../src/channel/chat-sandbox.ts";
import { createQqAdapter, QQ_CAPABILITIES, type QqOneBotClient } from "../src/adapters/qq/index.ts";
import { WECHAT_ILINK_CAPABILITIES } from "../src/adapters/wechat/index.ts";
import type { ChannelAdapter } from "../src/channel/adapter.ts";
import { isChannelSendFailure } from "../src/channel/types.ts";

type FileCall = { kind: "group" | "private"; id: number; filePath: string; name: string | undefined };

/** 最小 OneBot 窄客户端桩：只实现 emit file 分支会触达的方法。 */
function mockOnebot(options: { connected?: boolean } = {}) {
  const fileCalls: FileCall[] = [];
  const client = {
    selfId: 10001,
    isConnected: () => options.connected ?? true,
    async sendFileGroup(groupId: number, filePath: string, name?: string) {
      fileCalls.push({ kind: "group", id: groupId, filePath, name });
    },
    async sendFilePrivate(userId: number, filePath: string, name?: string) {
      fileCalls.push({ kind: "private", id: userId, filePath, name });
    },
  } as unknown as QqOneBotClient;
  return { client, fileCalls };
}

function makeRig(adapter: ChannelAdapter, mediaRoot: string, chatKey = "qq:group:9") {
  const marked: string[] = [];
  const appended: unknown[] = [];
  const emit = createEmit({
    sentStore: { has: () => false, mark: (key: string) => marked.push(key), size: 0 } as never,
    chatKeys: new Map([["1", chatKey]]),
    registry: { forChatKey: () => adapter } as never,
    mediaRoot,
    chatlog: { append: (entry: unknown) => appended.push(entry) },
  });
  return { emit, marked, appended };
}

const ZIP_REL = "sandbox/1734170000000-a1b2c3-pack.zip";

test("emit file：QQ 群聊 / 私聊都委托 sendFile（绝对路径 + 展示名原样透传）；items 为空不落文本行；sentIds 为空；幂等键照常记账", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-emit-file-"));
  try {
    const chatRoot = chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:9")!;
    mkdirSync(join(chatRoot, "sandbox"), { recursive: true });
    writeFileSync(join(chatRoot, ZIP_REL), Buffer.from("PK\x03\x04 pack"));
    const abs = realpathSync(join(chatRoot, ZIP_REL));

    // 群聊 + 展示名
    const group = mockOnebot();
    const rig = makeRig(createQqAdapter(group.client), mediaRoot);
    const ids = await rig.emit("1" as never, { items: [], file: ZIP_REL, fileName: "fries-4404649-p1-5.zip", quote: false, at: 1, key: "cmd-eh-file:g:0" } as never);
    assert.deepEqual(ids, [], "文件消息没有 message_id，sentIds 为空");
    assert.deepEqual(group.fileCalls, [{ kind: "group", id: 9, filePath: abs, name: "fries-4404649-p1-5.zip" }], "resolve(chatRoot, file) 的绝对路径 + 展示名原样透传");
    assert.deepEqual(rig.marked, ["cmd-eh-file:g:0"], "发完立即记账幂等键");
    assert.deepEqual(rig.appended, [], "items 为空不拼伪文本行进原话簿");

    // 私聊 + 不传 fileName（适配器收到 undefined，客户端取路径末段）
    const privChatRoot = chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:private:2000")!;
    mkdirSync(join(privChatRoot, "sandbox"), { recursive: true });
    writeFileSync(join(privChatRoot, ZIP_REL), Buffer.from("PK\x03\x04 pack"));
    const privAbs = realpathSync(join(privChatRoot, ZIP_REL));
    const priv = mockOnebot();
    const privRig = makeRig(createQqAdapter(priv.client), mediaRoot, "qq:private:2000");
    await privRig.emit("1" as never, { items: [], file: ZIP_REL, quote: false, at: 1, key: "f:p" } as never);
    assert.deepEqual(priv.fileCalls, [{ kind: "private", id: 2000, filePath: privAbs, name: undefined }]);
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("emit file：适配器没有 file 能力 / 未实现 sendFile（微信）→ notSent 的 ChannelSendFailure，零触达协议层", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-emit-file-"));
  try {
    mkdirSync(join(mediaRoot, "sandbox"), { recursive: true });
    writeFileSync(join(mediaRoot, ZIP_REL), Buffer.from("PK\x03\x04"));
    assert.equal(WECHAT_ILINK_CAPABILITIES.file, false);
    const wechat: ChannelAdapter = { platform: "wechat", capabilities: WECHAT_ILINK_CAPABILITIES, selfId: "bot", start: async () => {}, stop: () => {}, isConnected: () => true, onMessage: () => () => {}, onSent: () => () => {}, sendText: async () => [] };
    let textCalls = 0;
    const noMethod: ChannelAdapter = { ...wechat, capabilities: { ...QQ_CAPABILITIES, file: true }, sendText: async () => { textCalls += 1; return []; } };
    assert.equal(noMethod.sendFile, undefined, "前置：能力声明为 true 但没实现 sendFile");

    for (const adapter of [wechat, noMethod]) {
      const rig = makeRig(adapter, mediaRoot);
      await assert.rejects(
        rig.emit("1" as never, { items: [], file: ZIP_REL, quote: false, at: 1, key: "k" } as never),
        (error: unknown) => isChannelSendFailure(error) && error.notSent === true && /不支持发送文件/.test(error.message),
        "file 能力缺失 / 未实现 sendFile 一律 notSent（drain 丢队首不卡死）",
      );
      assert.deepEqual(rig.marked, [], "没发出去绝不记账");
    }
    assert.equal(textCalls, 0);
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("emit file：防御纵深——越界 / 0 字节空文件 / 不存在 / 禁区文件在 emit 层被 validateFile 拦下（notSent），sendFile 零调用", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-emit-file-"));
  try {
    const chatRoot = chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:9")!;
    mkdirSync(join(chatRoot, "sandbox"), { recursive: true });
    mkdirSync(join(mediaRoot, "browser"), { recursive: true });
    writeFileSync(join(chatRoot, "sandbox", "1734170000000-a1b2c3-tool.exe"), Buffer.alloc(0));
    writeFileSync(join(mediaRoot, "browser", "shot.zip"), Buffer.from("PK\x03\x04"));
    const outside = mkdtempSync(join(tmpdir(), "yg-emit-file-out-"));
    try {
      writeFileSync(join(outside, "x.zip"), Buffer.from("PK\x03\x04"));
      const cases: [string, RegExp][] = [
        ["../x.zip", /outside/],
        [join(outside, "x.zip"), /outside/],
        ["browser/shot.zip", /missing|outside/],
        ["sandbox/1734170000000-a1b2c3-tool.exe", /missing/],
        ["sandbox/1734170000000-a1b2c3-missing.zip", /missing/],
      ];
      for (const [file, code] of cases) {
        const mock = mockOnebot();
        const rig = makeRig(createQqAdapter(mock.client), mediaRoot);
        await assert.rejects(
          rig.emit("1" as never, { items: [], file, quote: false, at: 1, key: `k:${file}` } as never),
          (error: unknown) => isChannelSendFailure(error) && error.notSent === true && code.test(error.message),
          `${file} 应被出口校验拦下`,
        );
        assert.deepEqual(mock.fileCalls, [], `${file} 绝不触达协议层`);
        assert.deepEqual(rig.marked, []);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("emit file：通用文件围栏——.gif / .mp4 / .py / 无后缀文件一律放行并真实委托 adapter.sendFile", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-emit-file-generic-"));
  try {
    const chatRoot = chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:9")!;
    mkdirSync(join(chatRoot, "sandbox"), { recursive: true });
    const rels = ["gen/pelican.gif", "clip.mp4", "work/script.py", "README"] as const;
    for (const rel of rels) {
      mkdirSync(join(chatRoot, dirname(rel)), { recursive: true });
      writeFileSync(join(chatRoot, rel), Buffer.from("x"));
    }
    for (const [i, rel] of rels.entries()) {
      const mock = mockOnebot();
      const rig = makeRig(createQqAdapter(mock.client), mediaRoot);
      await rig.emit("1" as never, { items: [], file: rel, quote: false, at: 1, key: `generic:${i}` } as never);
      assert.deepEqual(
        mock.fileCalls,
        [{ kind: "group", id: 9, filePath: realpathSync(join(chatRoot, rel)), name: undefined }],
        `${rel} 应真实触达协议层 sendFile`,
      );
    }
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("emit file：先发文本再发文件（sentIds 只含文本 id、原话簿只记文本行、幂等键记账）；文件中途失败保留文本 id 且不置 notSent、不记账；幂等命中零触达", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-emit-file-"));
  try {
    const chatRoot = chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:9")!;
    mkdirSync(join(chatRoot, "sandbox"), { recursive: true });
    writeFileSync(join(chatRoot, ZIP_REL), Buffer.from("PK\x03\x04"));
    const abs = realpathSync(join(chatRoot, ZIP_REL));
    const ok = mockOnebot();
    // 文本由适配器 sendText 发（最小桩：直接回 id）；文件走真实 createQqAdapter.sendFile 委托
    const textAdapter: ChannelAdapter = { ...createQqAdapter(ok.client), sendText: async () => ["m1"] };
    const rig = makeRig(textAdapter, mediaRoot);
    const ids = await rig.emit("1" as never, { items: ["两本都打包好了"], file: ZIP_REL, fileName: "pack.zip", quote: true, at: 1, key: "k:txt+file" } as never);
    assert.deepEqual(ids, ["m1"], "sentIds 只含文本 id（文件消息没有 message_id）");
    assert.deepEqual(ok.fileCalls, [{ kind: "group", id: 9, filePath: abs, name: "pack.zip" }], "文本之后才发文件");
    assert.equal(rig.appended.length, 1, "原话簿只记文本行，文件不拼伪文本");
    assert.deepEqual(rig.marked, ["k:txt+file"], "整条发完才记账");

    // 文件在发送中途失败（协议层普通异常，不带 sentIds / notSent）：bail 保留已发出的文本 id，且不置 notSent、不记账
    const bad = mockOnebot();
    (bad.client as unknown as { sendFileGroup: (id: number, path: string, name?: string) => Promise<void> }).sendFileGroup = async () => {
      throw new Error("upload_group_file failed");
    };
    const badRig = makeRig({ ...createQqAdapter(bad.client), sendText: async () => ["m1"] }, mediaRoot);
    await assert.rejects(
      badRig.emit("1" as never, { items: ["两本都打包好了"], file: ZIP_REL, fileName: "pack.zip", quote: true, at: 1, key: "k:txt+badfile" } as never),
      (error: unknown) => {
        assert.ok(isChannelSendFailure(error));
        assert.deepEqual(error.sentIds, ["m1"], "已发出的文本 id 保留在失败里");
        assert.equal(error.notSent, undefined, "文本已送出，不算整条未送出");
        return true;
      },
    );
    assert.deepEqual(badRig.marked, [], "没发完绝不记账");

    // 幂等命中：sentStore.has → 直接返回，零触达协议层
    const seen = mockOnebot();
    const emit = createEmit({
      sentStore: { has: (key: string) => key === "dup", mark: () => {}, size: 1 } as never,
      chatKeys: new Map([["1", "qq:group:9"]]),
      registry: { forChatKey: () => createQqAdapter(seen.client) } as never,
      mediaRoot,
      chatlog: { append: () => {} },
    });
    assert.deepEqual(await emit("1" as never, { items: [], file: ZIP_REL, quote: false, at: 1, key: "dup" } as never), undefined);
    assert.deepEqual(seen.fileCalls, [], "幂等命中绝不重发");
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});
