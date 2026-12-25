import { describe, expect, it } from "vitest";
import {
  type CompactionMeta,
  type ProfileCard,
  parseAndVerifyProfileCard,
  renderCompactedPage,
  resolveCompactThreshold,
  shouldTriggerCompaction,
} from "../src/domain/compaction_policy.ts";
import {
  buildProtocolHttpRequest,
  normalizeProtocolBaseUrl,
  parseProtocolHttpResponse,
} from "../src/domain/model_protocol.ts";
import {
  ONEBOT_ACTION_TIMEOUT_MS,
  ONEBOT_CONNECT_TIMEOUT_MS,
  ONEBOT_HEARTBEAT_IDLE_MS,
  ONEBOT_PROBE_TIMEOUT_MS,
  buildOneBotWsUrl,
  classifyOneBotFrame,
  computeReconnectDelayMs,
  formatOneBotEcho,
  interpretActionResponse,
} from "../src/domain/onebot_protocol.ts";
import type { ModelRequest, SessionEntry } from "../src/domain/ports.ts";

describe("compaction_policy", () => {
  it("CMP-01: resolves threshold by provider/model > provider > maxTokens > 100000", () => {
    const cfg = { maxTokens: 100_000, byModel: { p: 90_000, "p/special": 50_000 } };
    expect(resolveCompactThreshold("p", "special", cfg)).toBe(50_000);
    expect(resolveCompactThreshold("p", "default", cfg)).toBe(90_000);
    expect(resolveCompactThreshold("other", "m", cfg)).toBe(100_000);
    expect(resolveCompactThreshold("other", "m", {})).toBe(100_000);
    expect(resolveCompactThreshold("other", "m", undefined)).toBe(100_000);
  });

  it("CMP-01: triggers compaction correctly based on usage and force", () => {
    expect(shouldTriggerCompaction({ input: 20_000, cacheRead: 85_000 }, 90_000, false)).toBe(true);
    expect(shouldTriggerCompaction({ input: 20_000, cacheRead: 75_000 }, 100_000, false)).toBe(
      false,
    );
    expect(shouldTriggerCompaction(undefined, 100_000, false)).toBe(false);
    expect(shouldTriggerCompaction(null, 100_000, false)).toBe(false);
    expect(shouldTriggerCompaction(undefined, 100_000, true)).toBe(true);
  });

  it("verifies profile card verbatim quotes, anchors, limits, and prevCard merge", () => {
    const pageTexts = [
      "今天去吃火锅吗",
      "周末一起打球吧",
      "我答应发你攻略",
      "老话头还在继续",
      "已经说完了的梗",
    ];
    const prevCard: ProfileCard = {
      threads: [
        { quote: "老话头还在继续", anchor: "[m:1]", status: "open" },
        { quote: "本页零命中旧话头", anchor: "[m:2]", status: "open" },
        { quote: "已完结旧话头", anchor: "[m:3]", status: "done" },
      ],
      promises: [{ quote: "旧未兑现承诺", status: "open" }],
      mood: "旧氛围",
    };
    const raw = JSON.stringify({
      threads: [
        { quote: "今天去吃火锅吗", anchor: "[m:10]", status: "open" },
        { quote: "捏造的根本没说过", anchor: "[m:11]", status: "open" },
        { quote: "周末一起打球吧", anchor: "bad-anchor", status: "open" },
        {
          quote: "这是一段超过四十个字符的超长引用文本用于测试机械上限是否生效一二三四五六七八九十",
          anchor: "[m:12]",
          status: "open",
        },
        { quote: "已经说完了的梗", anchor: "[m:13]", status: "done" },
      ],
      promises: [
        { quote: "我答应发你攻略", status: "open" },
        { quote: "根本没答应过", status: "open" },
      ],
      mood: "热热闹闹的一晚上，氛围超级轻松愉快开心大家都在聊吃的喝的",
    });

    const card = parseAndVerifyProfileCard(raw, pageTexts, prevCard);
    expect(card?.threads).toEqual([
      { quote: "今天去吃火锅吗", anchor: "[m:10]", status: "open" },
      { quote: "已经说完了的梗", anchor: "[m:13]", status: "done" },
      { quote: "老话头还在继续", anchor: "[m:1]", status: "open" },
    ]);
    expect(card?.promises).toEqual([{ quote: "我答应发你攻略", status: "open" }]);
    expect(card?.mood.length).toBeLessThanOrEqual(30);
  });

  it("caps threads/promises at 5 and handles invalid/fenced JSON", () => {
    const pages = ["a1", "a2", "a3", "a4", "a5", "a6", "p1", "p2", "p3", "p4", "p5", "p6"];
    const payload = JSON.stringify({
      threads: ["a1", "a2", "a3", "a4", "a5", "a6"].map((q, i) => ({
        quote: q,
        anchor: `[m:${i}]`,
        status: "open",
      })),
      promises: ["p1", "p2", "p3", "p4", "p5", "p6"].map((q) => ({ quote: q, status: "open" })),
      mood: "ok",
    });
    const card = parseAndVerifyProfileCard(`\`\`\`json\n${payload}\n\`\`\``, pages, null);
    expect(card?.threads).toHaveLength(5);
    expect(card?.promises).toHaveLength(5);
    expect(parseAndVerifyProfileCard("not json", pages, null)).toBeNull();
    expect(parseAndVerifyProfileCard("[]", pages, null)).toBeNull();
  });

  it("CMP-02: renders card <= 300 chars with tail 50 entries and null fallback", () => {
    const meta: CompactionMeta = {
      count: 120,
      start: "2026-12-25 10:00",
      end: "2026-12-25 12:00",
      members: ["甲", "乙", "丙", "丁", "戊", "己"],
    };
    const entries: SessionEntry[] = Array.from({ length: 65 }, (_, i) => ({
      id: `e${i + 1}`,
      role: i % 2 === 0 ? "user" : "assistant",
      ...(i % 2 === 0 ? { sender: "甲" } : {}),
      text: `msg-${i + 1}`,
      timestampMs: 1000 + i,
      ...(i === 64 ? { mediaTag: "[已发送图片]" } : {}),
    }));

    const fallback = renderCompactedPage(null, meta, entries);
    expect(fallback).toContain("（前情 120 条 · 2026-12-25 10:00 ~ 2026-12-25 12:00）");
    expect(fallback).not.toContain("msg-15");
    expect(fallback).toContain("msg-16");
    expect(fallback).toContain("msg-65 [已发送图片]");

    const hugeCard: ProfileCard = {
      threads: [
        { quote: "甲".repeat(38), anchor: "[m:1]", status: "done" },
        { quote: "乙".repeat(38), anchor: "[m:2]", status: "open" },
        { quote: "丙".repeat(38), anchor: "[m:3]", status: "open" },
        { quote: "丁".repeat(38), anchor: "[m:4]", status: "open" },
      ],
      promises: [
        { quote: "戊".repeat(38), status: "done" },
        { quote: "己".repeat(38), status: "open" },
        { quote: "庚".repeat(38), status: "open" },
      ],
      mood: "氛围".repeat(15),
    };
    const [cardPart, tailPart] = renderCompactedPage(hugeCard, meta, entries).split("\n\n");
    expect((cardPart ?? "").length).toBeLessThanOrEqual(300);
    expect(cardPart).toContain("活跃成员：甲、乙、丙、丁、戊");
    expect(cardPart).not.toContain("己、");
    expect(tailPart?.split("\n")).toHaveLength(50);
  });
});

describe("onebot_protocol", () => {
  it("OB-01: builds ws url with encoded token and computes reconnect backoff", () => {
    expect(buildOneBotWsUrl("ws://127.0.0.1:3001", "abc")).toBe(
      "ws://127.0.0.1:3001?access_token=abc",
    );
    expect(buildOneBotWsUrl("ws://127.0.0.1:3001?foo=1", "a b&c")).toBe(
      "ws://127.0.0.1:3001?foo=1&access_token=a%20b%26c",
    );
    expect(buildOneBotWsUrl("ws://127.0.0.1:3001", "")).toBe("ws://127.0.0.1:3001");
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => computeReconnectDelayMs(n, 0))).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000,
    ]);
    expect(computeReconnectDelayMs(0, 0.999)).toBe(1199);
    expect(computeReconnectDelayMs(2, 0.999)).toBe(4799);
    expect(computeReconnectDelayMs(5, 0.999)).toBe(30999);
  });

  it("OB-02 / OB-03: exports timing constants, echo format, and action interpretation", () => {
    expect(ONEBOT_CONNECT_TIMEOUT_MS).toBe(15_000);
    expect(ONEBOT_HEARTBEAT_IDLE_MS).toBe(90_000);
    expect(ONEBOT_PROBE_TIMEOUT_MS).toBe(10_000);
    expect(ONEBOT_ACTION_TIMEOUT_MS).toBe(20_000);
    expect(formatOneBotEcho(42)).toBe("yg42");
    expect(interpretActionResponse({ retcode: 0 })).toEqual({ ok: true });
    expect(interpretActionResponse({})).toEqual({ ok: true });
    expect(interpretActionResponse({ retcode: 1404 })).toEqual({
      ok: false,
      error: "OneBot 返回 1404",
    });
  });

  it("classifies OneBot inbound frames", () => {
    expect(classifyOneBotFrame('{"echo":"yg1","retcode":0,"data":{"ok":true}}')).toMatchObject({
      kind: "action_response",
      echo: "yg1",
      retcode: 0,
    });
    expect(
      classifyOneBotFrame(
        '{"post_type":"meta_event","meta_event_type":"heartbeat","self_id":12345}',
      ),
    ).toMatchObject({ kind: "meta_event", selfId: "12345", metaEventType: "heartbeat" });
    expect(
      classifyOneBotFrame('{"post_type":"notice","notice_type":"friend_recall"}'),
    ).toMatchObject({ kind: "notice", noticeKind: "friend_recall" });
    expect(
      classifyOneBotFrame('{"post_type":"notice","notice_type":"group_upload"}'),
    ).toMatchObject({ kind: "notice", noticeKind: "group_upload" });
    expect(
      classifyOneBotFrame('{"post_type":"notice","notice_type":"notify","sub_type":"poke"}'),
    ).toMatchObject({ kind: "notice", noticeKind: "poke" });
    expect(
      classifyOneBotFrame('{"post_type":"notice","notice_type":"group_increase"}'),
    ).toMatchObject({ kind: "notice", noticeKind: "other" });
    expect(classifyOneBotFrame('{"post_type":"message","message_type":"group"}')).toMatchObject({
      kind: "message",
    });
    expect(classifyOneBotFrame("{bad")).toMatchObject({ kind: "invalid" });
  });
});

describe("model_protocol", () => {
  const sampleReq: ModelRequest = {
    provider: "demo",
    model: "test-model",
    baseUrl: "https://api.example.com",
    apiKey: "secret-key",
    api: "openai-completions",
    system: "You are helpful.",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      {
        name: "say_words",
        description: "speak",
        parameters: { type: "object", properties: { text: { type: "string" } } },
      },
    ],
    maxTokens: 256,
  };

  it("normalizes protocol base URLs", () => {
    expect(normalizeProtocolBaseUrl("openai-completions", "https://api.example.com/")).toBe(
      "https://api.example.com/v1",
    );
    expect(normalizeProtocolBaseUrl("openai-completions", "https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1",
    );
    expect(normalizeProtocolBaseUrl("openai-responses", "https://api.example.com")).toBe(
      "https://api.example.com/v1",
    );
    expect(normalizeProtocolBaseUrl("anthropic-messages", "https://api.example.com/v1/")).toBe(
      "https://api.example.com",
    );
    expect(normalizeProtocolBaseUrl("google-generative-ai", "https://api.example.com")).toBe(
      "https://api.example.com/v1beta",
    );
  });

  it("builds and parses openai-completions", () => {
    const req = buildProtocolHttpRequest(
      "openai-completions",
      sampleReq.baseUrl,
      sampleReq.apiKey,
      sampleReq,
    );
    expect(req.url).toBe("https://api.example.com/v1/chat/completions");
    expect(req.headers.authorization).toBe("Bearer secret-key");
    const parsed = parseProtocolHttpResponse(
      "openai-completions",
      200,
      JSON.stringify({
        choices: [
          {
            message: {
              content: "hello",
              tool_calls: [
                { id: "c1", function: { name: "say_words", arguments: '{"text":"yo"}' } },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 100,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens: 10,
        },
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      response: {
        text: "hello",
        toolCalls: [{ id: "c1", name: "say_words", args: { text: "yo" } }],
        usage: { input: 60, cacheRead: 40, output: 10 },
      },
    });
  });

  it("builds and parses openai-responses", () => {
    const req = buildProtocolHttpRequest(
      "openai-responses",
      sampleReq.baseUrl,
      sampleReq.apiKey,
      sampleReq,
    );
    expect(req.url).toBe("https://api.example.com/v1/responses");
    const parsed = parseProtocolHttpResponse(
      "openai-responses",
      200,
      JSON.stringify({
        output: [
          { type: "message", content: [{ type: "output_text", text: "resp text" }] },
          { type: "function_call", call_id: "fc1", name: "say_words", arguments: '{"text":"hi"}' },
        ],
        usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 20 }, output_tokens: 5 },
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      response: {
        text: "resp text",
        toolCalls: [{ id: "fc1", name: "say_words", args: { text: "hi" } }],
        usage: { input: 30, cacheRead: 20, output: 5 },
      },
    });
  });

  it("builds and parses anthropic-messages", () => {
    const req = buildProtocolHttpRequest(
      "anthropic-messages",
      "https://api.example.com/v1",
      sampleReq.apiKey,
      sampleReq,
    );
    expect(req.url).toBe("https://api.example.com/v1/messages");
    expect(req.headers["x-api-key"]).toBe("secret-key");
    const parsed = parseProtocolHttpResponse(
      "anthropic-messages",
      200,
      JSON.stringify({
        content: [
          { type: "text", text: "claude hi" },
          { type: "tool_use", id: "tu1", name: "say_words", input: { text: "ok" } },
        ],
        usage: { input_tokens: 12, cache_read_input_tokens: 80, output_tokens: 7 },
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      response: {
        text: "claude hi",
        toolCalls: [{ id: "tu1", name: "say_words", args: { text: "ok" } }],
        usage: { input: 12, cacheRead: 80, output: 7 },
      },
    });
  });

  it("builds and parses google-generative-ai and structured errors", () => {
    const req = buildProtocolHttpRequest(
      "google-generative-ai",
      sampleReq.baseUrl,
      sampleReq.apiKey,
      sampleReq,
    );
    expect(req.url).toBe("https://api.example.com/v1beta/models/test-model:generateContent");
    expect(req.headers["x-goog-api-key"]).toBe("secret-key");
    const parsed = parseProtocolHttpResponse(
      "google-generative-ai",
      200,
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { text: "gemini hi" },
                { functionCall: { name: "say_words", args: { text: "g" } } },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 30,
          cachedContentTokenCount: 10,
          candidatesTokenCount: 6,
        },
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      response: {
        text: "gemini hi",
        toolCalls: [{ id: "call_0", name: "say_words", args: { text: "g" } }],
        usage: { input: 20, cacheRead: 10, output: 6 },
      },
    });
    expect(
      parseProtocolHttpResponse(
        "openai-completions",
        401,
        JSON.stringify({ error: { code: "invalid_api_key", message: "bad key" } }),
      ),
    ).toEqual({
      ok: false,
      status: 401,
      code: "invalid_api_key",
      message: "bad key",
    });
  });
});
