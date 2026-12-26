/**
 * test/download-input.test.ts — 引用消息无截断拉取与合集消息递归展开器单测。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelMessage } from "../src/channel/types.ts";
import {
  createQqDownloadFetcher,
  expandDownloadInput,
  type DownloadMessageFetcher,
  type RawForwardNode,
} from "../src/commands/download-input.ts";

const HASH_A = "0123456789abcdef0123456789abcdef01234567";
const HASH_B = "fedcba9876543210fedcba9876543210fedcba98";
const HASH_C = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
const MAGNET_A = `magnet:?xt=urn:btih:${HASH_A}&dn=ShowA`;
const MAGNET_B = `magnet:?xt=urn:btih:${HASH_B}&dn=ShowB`;
const MAGNET_C = `magnet:?xt=urn:btih:${HASH_C}&dn=ShowC`;

function baseMsg(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    messageId: "m1",
    platform: "qq",
    chatKey: "qq:group:12345",
    kind: "group",
    groupId: "12345",
    userId: "10001",
    nickname: "主人",
    text: "/download",
    mentionsBot: false,
    replyIds: [],
    ts: Date.now(),
    ...overrides,
  } as ChannelMessage;
}

describe("expandDownloadInput", () => {
  it("fetches full quoted message beyond 200-char truncation and detects magnet", async () => {
    const longPrefix = "甲".repeat(260);
    const msg = baseMsg({
      replyIds: ["m-long"],
      quoted: {
        id: "m-long",
        userId: "20002",
        nickname: "群友",
        text: longPrefix.slice(0, 200),
        images: [],
      },
    });
    const fetcher: DownloadMessageFetcher = {
      async fetchMessage(_chatKey, id) {
        if (id !== "m-long") return null;
        return {
          messageId: id,
          nickname: "群友",
          userId: "20002",
          segments: [{ type: "text", data: { text: `${longPrefix} ${MAGNET_A} http://127.0.0.1:8080/admin` } }],
        };
      },
    };

    const res = await expandDownloadInput({ msg, bodyText: "", fetcher });
    assert.equal(res.hasSourceContent, true);
    assert.equal(res.truncated, false);
    const supported = res.detectedLinks.filter((l) => l.supported);
    assert.equal(supported.length, 1);
    assert.equal(supported[0].infoHash, HASH_A);
    assert.ok(!res.detectedLinks.some((l) => l.raw.includes("127.0.0.1")));
  });

  it("expands quoted forward message when bot was not mentioned and extracts magnet + share card", async () => {
    const msg = baseMsg({
      replyIds: ["m-fwd"],
      mentionsBot: false,
      quoted: { id: "m-fwd", userId: "20002", nickname: "搬运工", text: "[聊天记录]", images: [] },
    });
    const cardJson = JSON.stringify({
      meta: {
        news: {
          title: "合集资源包",
          desc: MAGNET_B,
          jumpUrl: "https://example.com/pack.zip",
        },
      },
    });
    const fetcher: DownloadMessageFetcher = {
      async fetchMessage() {
        return {
          messageId: "m-fwd",
          nickname: "搬运工",
          segments: [{ type: "forward", data: { id: "fwd-1" } }],
        };
      },
      async fetchForwardNodes(_chatKey, id) {
        if (id !== "fwd-1") return null;
        return [
          {
            sender: { nickname: "A" },
            message: [{ type: "text", data: { text: `第一集 ${MAGNET_A}` } }],
          },
          {
            sender: { nickname: "B" },
            message: [{ type: "json", data: { data: cardJson } }],
          },
          {
            sender: { nickname: "C" },
            message: [{ type: "file", data: { file: "readme.torrent" } }],
          },
        ];
      },
    };

    const res = await expandDownloadInput({ msg, bodyText: "", fetcher });
    assert.equal(res.hasSourceContent, true);
    assert.equal(res.expandedForwardCount, 1);
    assert.equal(res.expandedNodeCount, 3);
    const hashes = res.detectedLinks.filter((l) => l.kind === "magnet" && l.supported).map((l) => l.infoHash);
    assert.deepEqual(hashes, [HASH_A, HASH_B]);
    assert.ok(res.detectedLinks.some((l) => l.kind === "direct_file" && l.supported && l.displayName === "pack.zip"));
    assert.match(res.expandedSourceText, /readme\.torrent/);
  });

  it("enforces maxDepth=3 for nested forwards and breaks cycles via visitedForwardIds", async () => {
    const graph: Record<string, RawForwardNode[]> = {
      "d1": [{ sender: { nickname: "u1" }, message: [{ type: "forward", data: { id: "d2" } }] }],
      "d2": [{ sender: { nickname: "u2" }, message: [{ type: "forward", data: { id: "d3" } }] }],
      "d3": [{ sender: { nickname: "u3" }, message: [{ type: "forward", data: { id: "d4" } }] }],
      "d4": [{ sender: { nickname: "u4" }, message: [{ type: "text", data: { text: MAGNET_C } }] }],
    };
    const msg = baseMsg({
      replyIds: ["m-nest"],
      quoted: { id: "m-nest", userId: "20002", nickname: "u", text: "[聊天记录]", images: [] },
    });
    const fetcher: DownloadMessageFetcher = {
      async fetchMessage() {
        return { messageId: "m-nest", segments: [{ type: "forward", data: { id: "d1" } }] };
      },
      async fetchForwardNodes(_chatKey, id) {
        return graph[id] ?? null;
      },
    };

    const nested = await expandDownloadInput({ msg, bodyText: "", fetcher, maxDepth: 3 });
    assert.equal(nested.truncated, true);
    assert.match(nested.expandedSourceText, /超出展开深度/);
    assert.equal(nested.detectedLinks.length, 0);

    // Cycle: A -> B -> A
    const cycleFetcher: DownloadMessageFetcher = {
      async fetchMessage() {
        return { messageId: "m-nest", segments: [{ type: "forward", data: { id: "cyc-A" } }] };
      },
      async fetchForwardNodes(_chatKey, id) {
        if (id === "cyc-A") return [{ sender: { nickname: "a" }, message: [{ type: "forward", data: { id: "cyc-B" } }] }];
        if (id === "cyc-B") return [{ sender: { nickname: "b" }, message: [{ type: "forward", data: { id: "cyc-A" } }, { type: "text", data: { text: MAGNET_A } }] }];
        return null;
      },
    };
    const cycled = await expandDownloadInput({ msg, bodyText: "", fetcher: cycleFetcher });
    assert.match(cycled.expandedSourceText, /已展开合集引用/);
    assert.deepEqual(cycled.detectedLinks.map((l) => l.infoHash), [HASH_A]);
  });

  it("caps oversized forward messages at maxNodes=50 and marks truncated", async () => {
    const nodes: RawForwardNode[] = Array.from({ length: 60 }, (_, i) => ({
      sender: { nickname: `u${i}` },
      message: [{ type: "text", data: { text: i === 49 ? MAGNET_A : i === 55 ? MAGNET_B : `msg-${i}` } }],
    }));
    const msg = baseMsg({
      replyIds: ["m-big"],
      quoted: { id: "m-big", userId: "20002", nickname: "u", text: "[聊天记录]", images: [] },
    });
    const fetcher: DownloadMessageFetcher = {
      async fetchMessage() {
        return { messageId: "m-big", segments: [{ type: "forward", data: { id: "fwd-big" } }] };
      },
      async fetchForwardNodes() {
        return nodes;
      },
    };

    const res = await expandDownloadInput({ msg, bodyText: "", fetcher, maxNodes: 50 });
    assert.equal(res.expandedNodeCount, 50);
    assert.equal(res.truncated, true);
    assert.deepEqual(res.detectedLinks.map((l) => l.infoHash), [HASH_A]);
  });

  it("supports inline nested forward nodes (seg.data.content) and falls back when fetcher fails", async () => {
    const msg = baseMsg({
      replyIds: ["m-inline"],
      quoted: { id: "m-inline", userId: "20002", nickname: "u", text: `fallback ${MAGNET_A}`, images: [] },
    });
    const inlineFetcher: DownloadMessageFetcher = {
      async fetchMessage() {
        return {
          messageId: "m-inline",
          segments: [
            {
              type: "forward",
              data: {
                id: "fwd-inline",
                content: [
                  {
                    sender: { nickname: "inline-user" },
                    message: `[CQ:text]${MAGNET_B}`,
                  },
                ],
              },
            },
          ],
        };
      },
      async fetchForwardNodes() {
        return null;
      },
    };
    const inlineRes = await expandDownloadInput({ msg, bodyText: "", fetcher: inlineFetcher });
    assert.ok(inlineRes.detectedLinks.some((l) => l.infoHash === HASH_B));

    // Numeric forward.id + empty inline forward followed by valid inline forward (no key collision)
    let fetchedIds: string[] = [];
    const mixedFetcher: DownloadMessageFetcher = {
      async fetchMessage() {
        return {
          messageId: "m-mixed",
          segments: [
            { type: "forward", data: { id: 987654 } },
            { type: "forward", data: { content: [] } },
            { type: "forward", data: { content: [{ sender: { nickname: "second" }, message: [{ type: "text", data: { text: MAGNET_C } }] }] } },
          ],
        };
      },
      async fetchForwardNodes(_chatKey, id) {
        fetchedIds.push(id);
        if (id === "987654") return [{ sender: { nickname: "num" }, message: [{ type: "text", data: { text: MAGNET_A } }] }];
        return null;
      },
    };
    const mixedRes = await expandDownloadInput({ msg, bodyText: "", fetcher: mixedFetcher });
    assert.deepEqual(fetchedIds, ["987654"]);
    assert.ok(mixedRes.detectedLinks.some((l) => l.infoHash === HASH_A));
    assert.ok(mixedRes.detectedLinks.some((l) => l.infoHash === HASH_C));

    // AbortSignal stops expansion immediately
    const ac = new AbortController();
    ac.abort();
    let abortedCalled = false;
    await expandDownloadInput({
      msg,
      bodyText: "",
      signal: ac.signal,
      fetcher: {
        async fetchMessage() {
          abortedCalled = true;
          return null;
        },
      },
    });
    assert.equal(abortedCalled, false);

    const brokenFetcher: DownloadMessageFetcher = {
      async fetchMessage() {
        throw new Error("network boom");
      },
    };
    const fallbackRes = await expandDownloadInput({ msg, bodyText: MAGNET_A, fetcher: brokenFetcher });
    assert.equal(fallbackRes.hasSourceContent, true);
    assert.deepEqual(fallbackRes.detectedLinks.map((l) => l.infoHash), [HASH_A]);
  });
});

describe("createQqDownloadFetcher", () => {
  it("handles both array and CQ string get_msg payloads and skips non-qq platforms", async () => {
    const calls: Array<{ action: string; params: Record<string, unknown> | undefined }> = [];
    const fetcher = createQqDownloadFetcher({
      async call(action, params) {
        calls.push({ action, params });
        if (params?.message_id === "env") {
          return {
            status: "ok",
            retcode: 0,
            data: {
              message_id: 1,
              sender: { nickname: "信封用户", user_id: 20004 },
              message: [{ type: "text", data: { text: MAGNET_B } }],
            },
          };
        }
        if (params?.message_id === "arr") {
          return {
            message_id: "arr",
            sender: { card: "群名片", nickname: "昵称", user_id: 20002 },
            message: [{ type: "text", data: { text: "hello" } }],
          };
        }
        return {
          message_id: "cq",
          sender: { nickname: "CQ用户", user_id: 20003 },
          message: `前文 ${MAGNET_A}`,
        };
      },
      async getForwardMsg() {
        return [];
      },
    });

    assert.equal(await fetcher.fetchMessage?.("wx:group:1", "arr"), null);
    assert.equal(calls.length, 0);

    const arr = await fetcher.fetchMessage?.("qq:group:1", "arr");
    assert.equal(arr?.nickname, "群名片");
    assert.equal(arr?.userId, "20002");
    assert.equal(arr?.segments[0].type, "text");

    const cq = await fetcher.fetchMessage?.("qq:group:1", "cq");
    assert.equal(cq?.nickname, "CQ用户");
    assert.ok((cq?.segments ?? []).some((s) => s.type === "text" && String(s.data?.text).includes(MAGNET_A)));

    const env = await fetcher.fetchMessage?.("qq:group:1", "env");
    assert.equal(env?.nickname, "信封用户");
    assert.equal(env?.userId, "20004");
    assert.ok((env?.segments ?? []).some((s) => s.type === "text" && String(s.data?.text).includes(MAGNET_B)));
  });
});
