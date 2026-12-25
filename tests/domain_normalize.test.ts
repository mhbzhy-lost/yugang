import { describe, expect, it } from "vitest";
import { normalizeInboundMessage, parseCqSegments } from "../src/domain/message_normalize.js";
import { formatSessionKey, isValidQqId, parseSessionKey } from "../src/domain/session_key.js";

describe("session_key", () => {
  it("validates QQ ids strictly", () => {
    expect(isValidQqId("10001")).toBe(true);
    expect(isValidQqId("1")).toBe(true);
    expect(isValidQqId("9".repeat(24))).toBe(true);
    expect(isValidQqId("0")).toBe(false);
    expect(isValidQqId("01234")).toBe(false);
    expect(isValidQqId("123a")).toBe(false);
    expect(isValidQqId("9".repeat(25))).toBe(false);
  });

  it("parses valid group/private keys with optional persona and fails closed", () => {
    expect(parseSessionKey("qq:group:70001")).toEqual({
      kind: "group",
      id: "70001",
      baseKey: "qq:group:70001",
      fullKey: "qq:group:70001",
    });
    expect(parseSessionKey("qq:group:70001#凯尔希")).toEqual({
      kind: "group",
      id: "70001",
      persona: "凯尔希",
      baseKey: "qq:group:70001",
      fullKey: "qq:group:70001#凯尔希",
    });
    expect(parseSessionKey("qq:private:20001")).toEqual({
      kind: "private",
      id: "20001",
      baseKey: "qq:private:20001",
      fullKey: "qq:private:20001",
    });
    expect(parseSessionKey("wx:group:70001")).toBeNull();
    expect(parseSessionKey("qq:group:0123")).toBeNull();
    expect(parseSessionKey("qq:group:70001#")).toBeNull();
    expect(parseSessionKey("qq:group:70001#bad/name")).toBeNull();
    expect(parseSessionKey("")).toBeNull();
  });

  it("formats session keys and rejects invalid inputs", () => {
    expect(formatSessionKey("group", "70001")).toBe("qq:group:70001");
    expect(formatSessionKey("private", "10001", "默认")).toBe("qq:private:10001#默认");
    expect(() => formatSessionKey("group", "0")).toThrow();
    expect(() => formatSessionKey("group", "70001", "a b")).toThrow();
  });
});

describe("message_normalize", () => {
  const selfId = "99999";

  it("parses CQ code segments with entity unescaping", () => {
    const segs = parseCqSegments("你好[CQ:at,qq=99999] &#91;test&#93;&amp;x");
    expect(segs).toEqual([
      { type: "text", data: { text: "你好" } },
      { type: "at", data: { qq: "99999" } },
      { type: "text", data: { text: " [test]&x" } },
    ]);
  });

  it("drops messages missing group_id or user_id", () => {
    expect(
      normalizeInboundMessage({ message_type: "group", user_id: "10001", message: "hi" }, selfId),
    ).toEqual({
      dropped: true,
      reason: "missing_group_id",
    });
    expect(normalizeInboundMessage({ message_type: "private", message: "hi" }, selfId)).toEqual({
      dropped: true,
      reason: "missing_user_id",
    });
  });

  it("prioritizes nickname as card -> nickname -> userId", () => {
    const r1 = normalizeInboundMessage(
      {
        message_type: "group",
        group_id: "70001",
        user_id: "10001",
        sender: { card: "名片", nickname: "昵称" },
        message: "你好",
      },
      selfId,
    );
    const r2 = normalizeInboundMessage(
      {
        message_type: "group",
        group_id: "70001",
        user_id: "10001",
        sender: { card: "  ", nickname: "昵称" },
        message: "你好",
      },
      selfId,
    );
    const r3 = normalizeInboundMessage(
      { message_type: "group", group_id: "70001", user_id: "10001", sender: {}, message: "你好" },
      selfId,
    );
    expect(r1.dropped === false && r1.message.senderName).toBe("名片");
    expect(r2.dropped === false && r2.message.senderName).toBe("昵称");
    expect(r3.dropped === false && r3.message.senderName).toBe("10001");
  });

  it("restores face and mface only in modelText, excluding them from gateText", () => {
    const res = normalizeInboundMessage(
      {
        message_type: "group",
        group_id: "70001",
        user_id: "10001",
        message: [
          { type: "text", data: { text: "  今天  " } },
          { type: "face", data: { id: "178" } },
          { type: "mface", data: { summary: "[吃瓜]" } },
          { type: "text", data: { text: " 开心 " } },
        ],
      },
      selfId,
    );
    expect(res.dropped).toBe(false);
    if (!res.dropped) {
      expect(res.message.gateText).toBe("今天 开心");
      expect(res.message.modelText).toBe("今天 [斜眼笑][动画表情：吃瓜] 开心");
    }
  });

  it("renders media and json cards and records reply/forward ids", () => {
    const res = normalizeInboundMessage(
      {
        message_type: "group",
        group_id: "70001",
        user_id: "10001",
        message: [
          { type: "reply", data: { id: "555" } },
          { type: "forward", data: { id: "fwd-1" } },
          { type: "image", data: { file: "a.png" } },
          { type: "video", data: {} },
          { type: "record", data: {} },
          { type: "json", data: { id: "c1" } },
          { type: "json", data: {} },
        ],
      },
      selfId,
    );
    expect(res.dropped).toBe(false);
    if (!res.dropped) {
      expect(res.message.hasReply).toBe(true);
      expect(res.message.replyId).toBe("555");
      expect(res.message.hasForward).toBe(true);
      expect(res.message.forwardIds).toEqual(["fwd-1"]);
      expect(res.message.mediaCount).toBe(5);
      expect(res.message.imageIds).toEqual(["a.png"]);
      expect(res.message.gateText).toBe("[图片#1][视频#1][语音#1][卡片#c1][卡片]");
    }
  });

  it("treats private messages as mentioned and converts bare @ to placeholder", () => {
    const priv = normalizeInboundMessage(
      { message_type: "private", user_id: "20001", message: "在吗" },
      selfId,
    );
    expect(priv.dropped === false && priv.message.mentioned).toBe(true);

    const bareAt = normalizeInboundMessage(
      {
        message_type: "group",
        group_id: "70001",
        user_id: "10001",
        message: `[CQ:at,qq=${selfId}]  `,
      },
      selfId,
    );
    expect(bareAt.dropped).toBe(false);
    if (!bareAt.dropped) {
      expect(bareAt.message.mentioned).toBe(true);
      expect(bareAt.message.isBareAt).toBe(true);
      expect(bareAt.message.gateText).toBe("（被 @ 了一下，没说话）");
    }
  });

  it("drops non-@ non-reply non-forward punctuation/emoji/face-only or empty messages", () => {
    expect(
      normalizeInboundMessage(
        { message_type: "group", group_id: "70001", user_id: "10004", message: "？！！[斜眼笑]" },
        selfId,
      ).dropped,
    ).toBe(true);
    expect(
      normalizeInboundMessage(
        { message_type: "group", group_id: "70001", user_id: "10004", message: "😂👍" },
        selfId,
      ).dropped,
    ).toBe(true);
    expect(
      normalizeInboundMessage(
        { message_type: "group", group_id: "70001", user_id: "10004", message: "   " },
        selfId,
      ).dropped,
    ).toBe(true);
    expect(
      normalizeInboundMessage(
        {
          message_type: "group",
          group_id: "70001",
          user_id: "10004",
          message: [{ type: "face", data: { id: "178" } }],
        },
        selfId,
      ).dropped,
    ).toBe(true);
    // Media-only message is NOT dropped
    expect(
      normalizeInboundMessage(
        {
          message_type: "group",
          group_id: "70001",
          user_id: "10004",
          message: [{ type: "image", data: { file: "x.png" } }],
        },
        selfId,
      ).dropped,
    ).toBe(false);
  });
});
