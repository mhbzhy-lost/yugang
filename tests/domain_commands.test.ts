import { describe, expect, it } from "vitest";
import * as cmd from "../src/domain/commands.ts";
import * as personas from "../src/domain/personas.ts";

const EXPECTED_PERSONAS = [
  "claude",
  "gemini",
  "grok",
  "qwen",
  "凯尔希",
  "爱莉希雅",
  "长征机",
  "鲸鱼娘",
  "默认",
];

describe("personas registry", () => {
  it("lists 9 builtin personas in localized order with openers on the first 6", () => {
    expect(personas.BUILTIN_PERSONA_NAMES).toEqual(EXPECTED_PERSONAS);
    expect(personas.BUILTIN_PERSONAS).toHaveLength(9);
    for (const p of personas.BUILTIN_PERSONAS.slice(0, 6)) {
      expect(p.hasOpener).toBe(true);
      expect(p.opener).toBeTruthy();
      expect(p.imagePath).toBe(`personas/${p.name}.png`);
    }
    for (const p of personas.BUILTIN_PERSONAS.slice(6)) {
      expect(p.hasOpener).toBe(false);
      expect(p.opener).toBeUndefined();
      expect(p.imagePath).toBe(`personas/${p.name}.png`);
    }
  });

  it("falls back to 默认 for dangling or empty persona names", () => {
    expect(personas.resolvePersona("凯尔希")).toBe("凯尔希");
    expect(personas.resolvePersona("不存在")).toBe("默认");
    expect(personas.resolvePersona(undefined)).toBe("默认");
    expect(personas.resolvePersona("")).toBe("默认");
    expect(personas.resolvePersona("凯尔希", ["默认", "claude"])).toBe("默认");
    expect(personas.getBuiltinPersona("鲸鱼娘")?.hasOpener).toBe(false);
    expect(personas.getBuiltinPersona("不存在")).toBeUndefined();
    expect(personas.formatPersonaList()).toBe(EXPECTED_PERSONAS.join("、"));
  });
});

describe("routeCommand", () => {
  const run = (input: cmd.CommandInput) => cmd.routeCommand(input);

  it("returns not_command for normal chat text", () => {
    expect(run({ text: "今天天气不错", chatKind: "group", isMaster: false })).toEqual({
      kind: "not_command",
    });
  });

  it("CMD-01: enforces /help group allowlist, 30s non-master cooldown, and quote reply", () => {
    const base = { text: "/help", chatKind: "group" as const, groupId: "70001", isMaster: false };
    expect(run(base)).toEqual({ kind: "silent", reason: "help_group_denied" });

    const emptyAllow = run({ ...base, text: "/帮助", helpAllowedGroups: [], nowMs: 100_000 });
    expect(emptyAllow.kind).toBe("help");
    if (emptyAllow.kind === "help") {
      expect(emptyAllow.quote).toBe(true);
      expect(emptyAllow.updateCooldown).toBe(true);
      expect(emptyAllow.text).toContain("群聊");
      expect(emptyAllow.text).not.toContain("主人专属");
      expect(emptyAllow.text).not.toContain("/draw");
    }

    const first = run({ ...base, helpAllowedGroups: ["70001"], drawAllowed: true, nowMs: 100_000 });
    expect(first.kind === "help" && first.text.includes("/draw")).toBe(true);

    expect(cmd.isHelpCooldownActive(100_000 + cmd.HELP_COOLDOWN_MS - 1, 100_000)).toBe(true);
    expect(cmd.isHelpCooldownActive(100_000 + cmd.HELP_COOLDOWN_MS, 100_000)).toBe(false);
    expect(
      run({
        ...base,
        helpAllowedGroups: ["70001"],
        nowMs: 100_000 + cmd.HELP_COOLDOWN_MS - 1,
        lastHelpAtMs: 100_000,
      }),
    ).toEqual({ kind: "silent", reason: "help_cooldown" });
    expect(
      run({
        ...base,
        helpAllowedGroups: ["70001"],
        nowMs: 100_000 + cmd.HELP_COOLDOWN_MS,
        lastHelpAtMs: 100_000,
      }).kind,
    ).toBe("help");

    const masterHelp = run({ ...base, isMaster: true, nowMs: 100_001, lastHelpAtMs: 100_000 });
    expect(masterHelp.kind === "help" && !masterHelp.updateCooldown).toBe(true);
    expect(masterHelp.kind === "help" && masterHelp.text.includes("主人专属")).toBe(true);

    const masterPriv = run({ text: "/help", chatKind: "private", isMaster: true });
    expect(masterPriv.kind === "help" && masterPriv.text.includes("主人私聊")).toBe(true);
    const friendPriv = run({
      text: "/help",
      chatKind: "private",
      isMaster: false,
      isFriendPrivate: true,
    });
    expect(
      friendPriv.kind === "help" &&
        friendPriv.text.includes("好友私聊") &&
        !friendPriv.text.includes("/压缩"),
    ).toBe(true);
  });

  it("CMD-02..04: queries and switches personas with exact replies", () => {
    const listText =
      "可用人格：claude、gemini、grok、qwen、凯尔希、爱莉希雅、长征机、鲸鱼娘、默认（用 /切换人格 <名> 切换）";
    expect(run({ text: "/查询可用人格", chatKind: "group", isMaster: true })).toEqual({
      kind: "reply",
      text: listText,
    });
    expect(run({ text: "/人格", chatKind: "private", isMaster: true })).toEqual({
      kind: "reply",
      text: listText,
    });
    expect(run({ text: "/切换人格 凯尔希", chatKind: "group", isMaster: true })).toEqual({
      kind: "switch_persona",
      persona: "凯尔希",
      reply: "切换完成，当前人格：凯尔希",
      imagePath: "personas/凯尔希.png",
      opener: personas.getBuiltinPersona("凯尔希")?.opener,
      openerQuote: false,
    });
    expect(
      run({ text: "/人格 长征机", chatKind: "private", isMaster: false, isFriendPrivate: true }),
    ).toEqual({
      kind: "switch_persona",
      persona: "长征机",
      reply: "切换完成，当前人格：长征机",
      imagePath: "personas/长征机.png",
      openerQuote: false,
    });
    expect(run({ text: "/切换人格 不存在", chatKind: "group", isMaster: true })).toEqual({
      kind: "reply",
      text: "没有这个人格：不存在。claude、gemini、grok、qwen、凯尔希、爱莉希雅、长征机、鲸鱼娘、默认",
    });
  });

  it("CMD-05: handles /new in group, idle private, and busy private", () => {
    expect(run({ text: "/new", chatKind: "group", isMaster: true })).toEqual({
      kind: "reply",
      text: cmd.NEW_GROUP_DENIED_REPLY,
    });
    expect(run({ text: "/new", chatKind: "private", isMaster: true })).toEqual({
      kind: "new_session",
      reply: cmd.NEW_SUCCESS_REPLY,
    });
    expect(
      run({
        text: "/new",
        chatKind: "private",
        isMaster: false,
        isFriendPrivate: true,
        sessionBusy: true,
      }),
    ).toEqual({ kind: "reply", text: cmd.BUSY_REPLY });
  });

  it("CMD-06: matches /meta case-insensitively after stripping image placeholders", () => {
    expect(run({ text: "/meta", chatKind: "private", isMaster: true })).toEqual({
      kind: "reply",
      text: cmd.META_NO_IMAGE_REPLY,
    });
    expect(
      run({
        text: "[图片#1] /META",
        chatKind: "private",
        isMaster: true,
        hasPlaceholderImage: true,
      }),
    ).toEqual({ kind: "meta", source: "placeholder" });
    expect(
      run({
        text: "/meta [图片#2]",
        chatKind: "group",
        isMaster: true,
        hasReplyImage: true,
        hasPlaceholderImage: true,
      }),
    ).toEqual({ kind: "meta", source: "reply" });
    expect(
      run({ text: "/meta", chatKind: "private", isMaster: false, isFriendPrivate: true }),
    ).toEqual({ kind: "silent", reason: "friend_private_subset" });
  });

  it("CMD-07: handles unknown master commands, /压缩, and vision toggles", () => {
    expect(run({ text: "/foo", chatKind: "private", isMaster: true })).toEqual({
      kind: "reply",
      text: "不认识的指令：/foo。可用：/help、/查询可用人格、/切换人格 <名>、/记忆、/压缩、/new（仅私聊）、/开看图、/关看图、/截图、/coding",
    });
    expect(run({ text: "/压缩", chatKind: "group", isMaster: true })).toEqual({ kind: "compact" });
    expect(run({ text: "/压缩", chatKind: "group", isMaster: true, sessionBusy: true })).toEqual({
      kind: "reply",
      text: cmd.BUSY_REPLY,
    });
    expect(cmd.formatCompactSuccess(12345, 42, 6789)).toBe(
      "已压缩：12345 tokens 换成新页（原 42 条/6789 字）",
    );
    expect(cmd.COMPACT_EMPTY_REPLY).toBe("这个会话没什么可压的");
    expect(run({ text: "/开看图", chatKind: "group", isMaster: true })).toEqual({
      kind: "vision_toggle",
      enabled: true,
      reply: cmd.VISION_ON_REPLY,
    });
    expect(run({ text: "/关看图", chatKind: "group", isMaster: true })).toEqual({
      kind: "vision_toggle",
      enabled: false,
      reply: cmd.VISION_OFF_REPLY,
    });
  });

  it("handles /draw receipts, permissions, /draw-direct, and reserved slots", () => {
    expect(run({ text: "/draw cat", chatKind: "group", isMaster: false })).toEqual({
      kind: "silent",
      reason: "draw_forbidden",
    });
    expect(
      run({
        text: "/draw cat",
        chatKind: "group",
        isMaster: false,
        drawAllowed: true,
        drawEnabled: false,
      }),
    ).toEqual({ kind: "reply", text: cmd.DRAW_DISABLED_REPLY });
    expect(
      run({ text: "/draw cat", chatKind: "group", isMaster: true, drawConfigured: false }),
    ).toEqual({ kind: "reply", text: cmd.DRAW_UNCONFIGURED_REPLY });
    expect(run({ text: "/draw cat", chatKind: "group", isMaster: true, drawBusy: true })).toEqual({
      kind: "reply",
      text: cmd.DRAW_BUSY_REPLY,
    });
    expect(run({ text: "/draw", chatKind: "group", isMaster: true })).toEqual({
      kind: "reply",
      text: cmd.DRAW_USAGE_REPLY,
    });
    expect(
      run({
        text: "/draw sunset",
        chatKind: "group",
        isMaster: false,
        drawAllowed: true,
        bypassAllowed: true,
      }),
    ).toEqual({ kind: "draw", prompt: "sunset", bypassAllowed: true });
    expect(run({ text: "/draw-direct raw prompt", chatKind: "group", isMaster: true })).toEqual({
      kind: "draw_direct",
      prompt: "raw prompt",
    });
    expect(run({ text: "/draw-direct raw prompt", chatKind: "group", isMaster: false })).toEqual({
      kind: "silent",
      reason: "non_master",
    });

    for (const [text, slot] of [
      ["/截图 5", "screenshot"],
      ["/screenshot 3", "screenshot"],
      ["/coding fix", "coding"],
    ] as const) {
      expect(run({ text, chatKind: "group", isMaster: true })).toMatchObject({
        kind: "reserved",
        slot,
      });
      expect(run({ text, chatKind: "group", isMaster: false })).toMatchObject({
        kind: "reserved",
        slot,
      });
    }
    for (const [text, slot] of [
      ["/记忆", "memory"],
      ["/关注 123 备注", "follow"],
      ["/取消关注 123", "follow"],
      ["/关注列表", "follow"],
    ] as const) {
      expect(run({ text, chatKind: "group", isMaster: true })).toMatchObject({
        kind: "reserved",
        slot,
      });
      expect(run({ text, chatKind: "group", isMaster: false }).kind).toBe("silent");
    }
    expect(run({ text: "/关注一下我", chatKind: "group", isMaster: true }).kind).toBe("reply");
    expect(run({ text: "/eh tag", chatKind: "group", isMaster: true }).kind).toBe("reply");
    expect(run({ text: "/avscan x", chatKind: "group", isMaster: true }).kind).toBe("reply");
    expect(run({ text: "/chat-draw hi", chatKind: "group", isMaster: true }).kind).toBe("reply");
  });
});
