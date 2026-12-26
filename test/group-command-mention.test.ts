/**
 * test/group-command-mention.test.ts — 群聊全量 /command 强制 @本鱼 + 宽松语法/空格兼容单测。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelMessage } from "../src/channel/types.ts";
import { prepareCommandMessage } from "../src/commands/group-mention.ts";
import { createCommandHandler } from "../src/commands/index.ts";
import { promoteDegradedSelfMentions } from "../src/qq/onebot-parse.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT } from "../src/paths.ts";

function baseMsg(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    messageId: "m1",
    platform: "qq",
    chatKey: "qq:group:12345",
    kind: "group",
    groupId: "12345",
    userId: "10001",
    nickname: "主人",
    text: "/help",
    mentionsBot: false,
    replyIds: [],
    ts: Date.now(),
    ...overrides,
  } as ChannelMessage;
}

describe("prepareCommandMessage", () => {
  it("returns null for non-wechat group messages without mentionsBot", () => {
    for (const text of ["/download", "/draw cat", "/eh tag", "/coding hi", "/help", "/人格", "/unknown"]) {
      assert.equal(prepareCommandMessage(baseMsg({ text, mentionsBot: false })), null, text);
    }
  });

  it("allows private messages and wechat group messages without mentionsBot", () => {
    const priv = prepareCommandMessage(
      baseMsg({ chatKey: "qq:private:10001", kind: "private", groupId: undefined, text: "/help", mentionsBot: false }),
    );
    assert.ok(priv);
    assert.equal(priv.text, "/help");

    const wx = prepareCommandMessage(
      baseMsg({ platform: "wechat", chatKey: "wechat:group:abc", kind: "group", groupId: "abc", text: "/help", mentionsBot: false }),
    );
    assert.ok(wx);
    assert.equal(wx.text, "/help");
  });

  it("normalizes @bot spacing variants, no-space, fullwidth spaces, image prefixes, and trailing @bot", () => {
    const cases: Array<{ input: Partial<ChannelMessage>; expected: string }> = [
      {
        input: { text: "@鱼 /help", mentionsBot: true, mentions: [{ qq: "10000", name: "鱼", kind: "bot" }] },
        expected: "/help",
      },
      {
        input: { text: "@鱼/help", mentionsBot: true, mentions: [{ qq: "10000", name: "鱼", kind: "bot" }] },
        expected: "/help",
      },
      {
        input: { text: "@鱼(10000)　　/download　查进度", mentionsBot: true, mentions: [{ qq: "10000", name: "鱼", kind: "bot" }] },
        expected: "/download 查进度",
      },
      {
        input: { text: "@小鱼/draw cat", mentionsBot: true },
        expected: "/draw cat",
      },
      {
        input: {
          text: "[图片 inbound/a.jpg] @鱼 /avscan",
          mentionsBot: true,
          mentions: [{ qq: "10000", name: "鱼", kind: "bot" }],
        },
        expected: "[图片 inbound/a.jpg] /avscan",
      },
      {
        input: {
          text: "@鱼 [图片 inbound/a.jpg] /avscan",
          mentionsBot: true,
          mentions: [{ qq: "10000", name: "鱼", kind: "bot" }],
        },
        expected: "[图片 inbound/a.jpg] /avscan",
      },
      {
        input: {
          text: "/download 查进度 @鱼",
          mentionsBot: true,
          mentions: [{ qq: "10000", name: "鱼", kind: "bot" }],
        },
        expected: "/download 查进度",
      },
      {
        input: {
          text: "@搬运工(20002) @鱼 /download",
          mentionsBot: true,
          quoted: { id: "q1", userId: "20002", nickname: "搬运工", text: "magnet:...", images: [] },
          mentions: [
            { qq: "20002", name: "搬运工", kind: "other" },
            { qq: "10000", name: "鱼", kind: "bot" },
          ],
        },
        expected: "/download",
      },
      {
        input: {
          text: "@搬运工 /help",
          mentionsBot: true,
          quoted: { id: "q1", userId: "20002", nickname: "搬运工", text: "hi", images: [] },
          mentions: [
            { qq: "20002", name: "搬运工", kind: "other" },
            { qq: "10000", name: "鱼", kind: "bot" },
          ],
        },
        expected: "/help",
      },
      {
        input: {
          text: "@鱼 /coding　line1\nline2\n  line3",
          mentionsBot: true,
          mentions: [{ qq: "10000", name: "鱼", kind: "bot" }],
        },
        expected: "/coding line1\nline2\n  line3",
      },
    ];

    for (const c of cases) {
      const res = prepareCommandMessage(baseMsg(c.input));
      assert.ok(res, `expected non-null for ${JSON.stringify(c.input.text)}`);
      assert.equal(res.text, c.expected, `input=${JSON.stringify(c.input.text)}`);
    }
  });

  it("does not strip non-quoted @other mentions, handles spaced quoted cards, avoids prefix truncation, and protects private @scope/pkg", () => {
    const res = prepareCommandMessage(
      baseMsg({
        text: "@别人 /help",
        mentionsBot: true,
        quoted: { id: "q1", userId: "20002", nickname: "搬运工", text: "hi", images: [] },
        mentions: [
          { qq: "99999", name: "别人", kind: "other" },
          { qq: "10000", name: "鱼", kind: "bot" },
        ],
      }),
    );
    assert.ok(res);
    assert.equal(res.text, "@别人 /help");

    // Quoted author card containing spaces
    const spaced = prepareCommandMessage(
      baseMsg({
        text: "@John Doe(20002) /download",
        mentionsBot: true,
        quoted: { id: "q1", userId: "20002", nickname: "John Doe", text: "magnet:...", images: [] },
        mentions: [
          { qq: "20002", name: "John Doe", kind: "other" },
          { qq: "10000", name: "鱼", kind: "bot" },
        ],
      }),
    );
    assert.equal(spaced?.text, "/download");

    // Must not truncate @鱼雷(99999) by prefix @鱼
    const torpedo = prepareCommandMessage(
      baseMsg({
        text: "@鱼雷(99999) /help",
        mentionsBot: true,
        mentions: [
          { qq: "99999", name: "鱼雷", kind: "other" },
          { qq: "10000", name: "鱼", kind: "bot" },
        ],
      }),
    );
    assert.equal(torpedo?.text, "@鱼雷(99999) /help");

    // Private chat with mentionsBot: true and no mentions must NOT hijack @types/node or @scope/new
    const privPkg = prepareCommandMessage(
      baseMsg({
        chatKey: "qq:private:10001",
        kind: "private",
        groupId: undefined,
        text: "@types/node 怎么装",
        mentionsBot: true,
      }),
    );
    assert.equal(privPkg?.text, "@types/node 怎么装");

    const privNew = prepareCommandMessage(
      baseMsg({
        chatKey: "qq:private:10001",
        kind: "private",
        groupId: undefined,
        text: "@scope/new",
        mentionsBot: true,
      }),
    );
    assert.equal(privNew?.text, "@scope/new");

    // Degraded self mention immediately followed by `/` (e.g. @鱼/download) must be promoted
    const promoted = promoteDegradedSelfMentions(
      [{ type: "text", data: { text: "@鱼/download" } }],
      10000,
      ["鱼"],
    );
    assert.equal(promoted.promoted, true);
    assert.equal(promoted.segments[0]?.type, "at");
  });
});

describe("createCommandHandler enforces @bot in QQ groups", () => {
  function setup() {
    const prompts = loadPrompts(PROMPT_ROOT);
    const enqueued: unknown[] = [];
    let scrubbed = 0;
    let convCalls = 0;
    const handler = createCommandHandler({
      homeDir: "/tmp/yugang-test",
      mediaRoot: "/tmp/yugang-test/media",
      master: "10001",
      drawGroups: new Set(["12345"]),
      ehGroups: new Set(["12345"]),
      avscanGroups: new Set(["12345"]),
      codingGroups: new Set(["12345"]),
      helpGroups: new Set(["12345"]),
      scrubRecentMessage: () => { scrubbed += 1; },
      conversationFor: async (chatKey: string) => {
        convCalls += 1;
        return { id: `conv-${chatKey}` } as any;
      },
      getFish: () => ({
        prompts,
        enqueue: async (_convId: string, payload: unknown) => { enqueued.push(payload); },
      }) as any,
      drainLoop: async () => {},
      drawRemoteAbort: () => new AbortController(),
      workingTextOf: () => "",
      drawStageTextOf: () => "",
      drawEnabled: () => true,
      drawBackend: () => "anima3.8b",
      comfyUrl: () => undefined,
      localDrawLlmUrl: () => undefined,
      compactNow: async () => ({ status: "skipped" }) as any,
      prepareMemoryApproval: async () => null as any,
      personaOf: () => "default",
      setPersona: async () => {},
      toggleLook: () => true,
    } as any);
    return { handler, enqueued, getScrubbed: () => scrubbed, getConvCalls: () => convCalls };
  }

  it("silently returns null in QQ group without mentionsBot for both master and non-master", async () => {
    const s = setup();
    for (const userId of ["10001", "20002"]) {
      for (const text of ["/download", "/draw cat", "/eh tag", "/coding hi", "/help", "/人格", "/unknown"]) {
        const res = await s.handler(baseMsg({ userId, text, mentionsBot: false }));
        assert.equal(res, null, `userId=${userId} text=${text}`);
      }
    }
    assert.equal(s.getScrubbed(), 0);
    assert.equal(s.getConvCalls(), 0);
    assert.equal(s.enqueued.length, 0);
  });

  it("dispatches normally in private without mentionsBot and in group with mentionsBot variants", async () => {
    const s = setup();
    const privHelp = await s.handler(
      baseMsg({ chatKey: "qq:private:10001", kind: "private", groupId: undefined, text: "/help", mentionsBot: false }),
    );
    assert.ok(privHelp && privHelp.includes("/download"));

    const groupHelp = await s.handler(
      baseMsg({
        text: "@鱼/help",
        mentionsBot: true,
        mentions: [{ qq: "10000", name: "鱼", kind: "bot" }],
      }),
    );
    assert.ok(groupHelp && groupHelp.includes("/download"));
  });
});
