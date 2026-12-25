import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHARACTER_LORA_WEIGHT,
  DRAW_MESSAGES,
  DRAW_STATUS_MESSAGES,
  classifyComfyWsMessage,
  getDrawStatusMessage,
  isBypassGroupAllowed,
  isDrawGroupAllowed,
  isValidComfyUiUrl,
  mergeCharacterLoras,
  parseDrawCommand,
  validateCharacterCard,
} from "../src/domain/draw_policy.ts";
import {
  DRAW_REMOTE_CHANNELS,
  DRAW_REMOTE_MESSAGES,
  classifyRemoteDrawFailure,
  detectImageFormat,
  precheckDrawRemote,
} from "../src/domain/draw_remote_policy.ts";
import {
  DEFAULT_DRAW_REMOTE_CONFIG,
  type DrawRemoteConfig,
} from "../src/domain/fish_config_ext.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const cfg = (o: Partial<DrawRemoteConfig> = {}): DrawRemoteConfig => ({
  ...DEFAULT_DRAW_REMOTE_CONFIG,
  models: { ...DEFAULT_DRAW_REMOTE_CONFIG.models },
  ...o,
});

describe("DRAW-01 & /draw command parsing", () => {
  it("enforces DRAW_GROUPS/BYPASS_GROUPS and always allows master", () => {
    expect(isDrawGroupAllowed("qq:group:70001", false, ["70001"])).toBe(true);
    expect(isDrawGroupAllowed("qq:group:70002", false, ["70001"])).toBe(false);
    expect(isDrawGroupAllowed("qq:group:70002", true, ["70001"])).toBe(true);
    expect(isDrawGroupAllowed("qq:group:70001", false, [])).toBe(false);
    expect(isBypassGroupAllowed("qq:group:70001", false, ["70001"])).toBe(true);
    expect(isBypassGroupAllowed("qq:group:70002", false, ["70001"])).toBe(false);
    expect(isBypassGroupAllowed("qq:group:70002", true, [])).toBe(true);
  });

  it("handles boundaries, placeholders (max 6 inbound), reset aliases, and bypass gate", () => {
    expect(parseDrawCommand("/drawing 一只猫", true, true)).toEqual({ kind: "none" });
    expect(parseDrawCommand("/draw-directx pos: 1girl", true, true)).toEqual({ kind: "none" });
    const refs = Array.from({ length: 8 }, (_, i) => `[图片 inbound/img${i}.png]`).join(" ");
    const res = parseDrawCommand(`${refs} /draw 一只猫 [图片 ../evil.png]`, false, false);
    expect(res.kind === "draw" && res.prompt === "一只猫" && res.images.length === 6).toBe(true);
    for (const kw of ["reset", "RESET", "重置", "新图", "清空"]) {
      expect(parseDrawCommand(`/draw ${kw}`, false, false)).toEqual({
        kind: "reset",
        message: DRAW_MESSAGES.reset,
      });
    }
    const denied = parseDrawCommand("/draw cat pos: 1cat neg: blurry", false, false);
    expect(denied.kind === "draw" && !denied.bypassAllowed && denied.bypassRejected).toBe(true);
    const allowed = parseDrawCommand("/draw cat pos: 1cat neg: blurry", false, true);
    expect(
      allowed.kind === "draw" &&
        allowed.bypassAllowed &&
        allowed.pos === "1cat" &&
        allowed.neg === "blurry",
    ).toBe(true);
  });
});

describe("DRAW-02 & /draw-direct + M2 messages", () => {
  it("ignores non-master, requires pos:, parses multiline CN/EN colons and duplicate tags", () => {
    expect(parseDrawCommand("/draw-direct pos: 1girl", false, false)).toEqual({
      kind: "ignored",
      reason: "not_master",
    });
    expect(parseDrawCommand("/draw-direct neg: bad hands", true, false)).toEqual({
      kind: "direct_usage",
      message: DRAW_MESSAGES.directUsage,
    });
    const ok = parseDrawCommand(
      "/draw-direct 高清 竖图\nneg：bad hands\npos: 1girl,\nsmile\npos：best quality\nneg: lowres",
      true,
      false,
    );
    expect(ok).toEqual({
      kind: "draw_direct",
      meta: "高清 竖图",
      pos: "1girl,\nsmile, best quality",
      neg: "bad hands, lowres",
      images: [],
    });
    expect(Object.keys(DRAW_STATUS_MESSAGES)).toHaveLength(10);
    expect(getDrawStatusMessage("unconfigured")).toContain("127.0.0.1 COMFYUI_URL");
  });
});

describe("DRAW-03 & ComfyUI URL/WS", () => {
  it("accepts only bare http://127.0.0.1[:port] and classifies WS events", () => {
    expect(isValidComfyUiUrl("http://127.0.0.1:8188")).toBe(true);
    expect(isValidComfyUiUrl("http://127.0.0.1")).toBe(true);
    for (const bad of [
      "http://192.168.1.50:8188",
      "http://u:p@127.0.0.1:8188",
      "http://127.0.0.1:8188/api",
      "http://127.0.0.1:8188?a=1",
      "http://127.0.0.1:8188#h",
      "https://127.0.0.1:8188",
    ]) {
      expect(isValidComfyUiUrl(bad)).toBe(false);
    }
    expect(
      classifyComfyWsMessage({ type: "executing", data: { node: "KSampler_sketch" } }),
    ).toEqual({ kind: "stage", stage: "sketch" });
    expect(classifyComfyWsMessage({ type: "executing", data: { node: "refine_pass" } })).toEqual({
      kind: "stage",
      stage: "refine",
    });
    expect(classifyComfyWsMessage({ type: "progress", data: { stage: "detail" } })).toEqual({
      kind: "stage",
      stage: "detail",
    });
    expect(classifyComfyWsMessage({ type: "execution_success" })).toEqual({
      kind: "terminal",
      reason: "execution_success",
      ok: true,
    });
    expect(
      classifyComfyWsMessage({ type: "execution_error", data: { exception_message: "oom" } }),
    ).toEqual({ kind: "terminal", reason: "execution_error", ok: false, error: "oom" });
    expect(classifyComfyWsMessage({ type: "execution_interrupted" })).toEqual({
      kind: "terminal",
      reason: "execution_interrupted",
      ok: false,
    });
    expect(classifyComfyWsMessage({ type: "executed" })).toEqual({
      kind: "terminal",
      reason: "executed",
      ok: true,
    });
    expect(classifyComfyWsMessage({ type: "executing", data: { node: null } })).toEqual({
      kind: "terminal",
      reason: "executing_null",
      ok: true,
    });
  });
});

describe("Character card & LoRA boundaries (S2/M5)", () => {
  it("validates filename, size <= 15 MiB, symlink, LoRA weights, cap=3, and dedupe", () => {
    const base = { fileName: "char_01-a.png", sizeBytes: 1024 };
    expect(validateCharacterCard(base)).toEqual({
      ok: true,
      normalizedWeight: DEFAULT_CHARACTER_LORA_WEIGHT,
    });
    expect(validateCharacterCard({ ...base, loraWeight: 0 }).ok).toBe(true);
    expect(validateCharacterCard({ ...base, loraWeight: 0.39 }).ok).toBe(false);
    expect(validateCharacterCard({ ...base, loraWeight: 0.4 }).ok).toBe(true);
    expect(validateCharacterCard({ ...base, loraWeight: 0.6 }).ok).toBe(true);
    expect(validateCharacterCard({ ...base, loraWeight: 0.61 }).ok).toBe(false);
    expect(validateCharacterCard({ ...base, sizeBytes: 15 * 1024 * 1024 }).ok).toBe(true);
    expect(validateCharacterCard({ ...base, sizeBytes: 15 * 1024 * 1024 + 1 }).ok).toBe(false);
    expect(validateCharacterCard({ ...base, fileName: "Bad.png" }).ok).toBe(false);
    expect(validateCharacterCard({ ...base, fileName: "a.webp" }).ok).toBe(false);
    expect(validateCharacterCard({ ...base, isSymlink: true }).ok).toBe(false);
    const card = {
      fileName: "a.png",
      sizeBytes: 100,
      loraName: "style_a",
      loraWeight: 0.45,
      visualTags: ["blue hair", "ribbon"],
    };
    expect(
      mergeCharacterLoras([
        card,
        { ...card, fileName: "b.jpg" },
        { ...card, fileName: "c.jpeg" },
        { ...card, fileName: "d.png" },
      ]).ok,
    ).toBe(false);
    expect(
      mergeCharacterLoras([
        card,
        {
          fileName: "b.jpg",
          sizeBytes: 100,
          loraName: "style_a",
          loraWeight: 0.5,
          visualTags: ["ribbon", "twin tails"],
        },
        {
          fileName: "c.jpeg",
          sizeBytes: 100,
          loraName: "disabled_lora",
          loraWeight: 0,
          visualTags: ["glasses"],
        },
      ]),
    ).toEqual({
      ok: true,
      loras: [{ name: "style_a", weight: 0.45 }],
      visualTags: ["blue hair", "ribbon", "twin tails", "glasses"],
    });
  });
});

describe("DRAW-04..06 & remote draw precheck/failure classification", () => {
  it("covers channels, DRAW-05 gemini, DRAW-06 qwen, 6-step order, and redaction", () => {
    expect([detectImageFormat(PNG), detectImageFormat(GIF), detectImageFormat(JPG)]).toEqual([
      "png",
      "gif",
      "jpg",
    ]);
    expect(DRAW_REMOTE_CHANNELS).toEqual({
      gpt: "cliproxyapi-codex",
      wan: "qwen-token-plan-cn",
      qwen: "qwen-token-plan-cn",
      gemini: "cliproxyapi-gemini",
    });
    const gem = cfg({ provider: "gemini" });
    const aspectRes = precheckDrawRemote({ prompt: "wallpaper", aspectRatio: "9:19.5" }, gem, {});
    expect(
      !aspectRes.ok &&
        !aspectRes.submitted &&
        !aspectRes.locksRound &&
        aspectRes.message === DRAW_REMOTE_MESSAGES.unsupportedAspectRatio("gemini", "9:19.5"),
    ).toBe(true);
    const gifRes = precheckDrawRemote(
      { prompt: "redraw", refs: [{ ref: "inbound/sample.gif", bytes: GIF }] },
      gem,
      {},
    );
    expect(!gifRes.ok && !gifRes.submitted && gifRes.code === "invalid_ref").toBe(true);
    const qwen = cfg({ provider: "qwen" });
    expect(
      precheckDrawRemote(
        {
          prompt: "test",
          refs: ["a", "b", "c", "d"].map((n) => ({ ref: `inbound/${n}.png`, bytes: PNG })),
        },
        qwen,
        {},
      ).ok,
    ).toBe(false);
    expect(precheckDrawRemote({ prompt: "a".repeat(4001) }, qwen, {}).ok).toBe(false);
    expect(
      precheckDrawRemote({ prompt: "" }, cfg({ enabled: false }), { groupInFlight: true }),
    ).toMatchObject({ ok: false, code: "disabled" });
    expect(precheckDrawRemote({ prompt: "" }, cfg(), { groupInFlight: true })).toMatchObject({
      ok: false,
      message: DRAW_REMOTE_MESSAGES.groupBusy,
    });
    expect(precheckDrawRemote({ prompt: "" }, cfg(), { roundSubmitted: true })).toMatchObject({
      ok: false,
      message: DRAW_REMOTE_MESSAGES.roundDuplicate,
    });
    expect(
      precheckDrawRemote(
        { prompt: "ok", refs: [{ ref: "inbound/fake.png", bytes: JPG }] },
        qwen,
        {},
      ).ok,
    ).toBe(false);
    expect(
      precheckDrawRemote(
        {
          prompt: "ok",
          refs: [
            { ref: "inbound/a.png", sizeBytes: 8 * 1024 * 1024 },
            { ref: "inbound/b.png", sizeBytes: 8 * 1024 * 1024 },
          ],
        },
        gem,
        {},
      ).ok,
    ).toBe(false);
    const gptOk = precheckDrawRemote(
      { prompt: "hello", aspectRatio: "9:19.5" },
      cfg({ provider: "gpt" }),
      { hasCredentials: true },
    );
    expect(
      gptOk.ok &&
        gptOk.aspectRatio === undefined &&
        gptOk.channel === "cliproxyapi-codex" &&
        gptOk.message === DRAW_REMOTE_MESSAGES.accepted("gpt"),
    ).toBe(true);
    expect(precheckDrawRemote({ prompt: "hello" }, cfg(), { hasCredentials: false })).toMatchObject(
      { ok: false, code: "missing_credentials" },
    );
    const f400 = classifyRemoteDrawFailure({ status: 400, message: "bad sk-1234567890abcdef" });
    expect([f400.submitted, f400.retryable]).toEqual([false, true]);
    expect(f400.sanitizedMessage).not.toContain("sk-1234567890abcdef");
    const fTimeout = classifyRemoteDrawFailure(new Error("request timeout Bearer abc.def.ghi"));
    expect([fTimeout.submitted, fTimeout.retryable]).toEqual([true, false]);
    expect(fTimeout.sanitizedMessage).not.toContain("abc.def.ghi");
  });
});
