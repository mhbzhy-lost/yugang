import { describe, expect, it } from "vitest";
import { DEFAULT_NEWS_CONFIG, parseSlangBlock } from "../src/domain/fish_config_ext.ts";
import {
  MEME_COOLDOWN_REPLY,
  MEME_NO_MATCH_REPLY,
  checkMemeCooldown,
  parseMemesCliArgs,
  parseSlangCliArgs,
  selectMemeCandidate,
  validateMemeIngestDispatch,
} from "../src/domain/meme_slang_policy.ts";
import {
  NEWS_SECTION_SPACING_MS,
  assembleNewsSections,
  formatNewsCandidates,
  formatShanghaiDate,
  parseSmokeNewsArgs,
} from "../src/domain/news_policy.ts";
import {
  formatCredsReport,
  formatQuotaReport,
  parseBrowserLoginArgs,
  parseCredsArgs,
  parseQuotaArgs,
  parseTtsArgs,
  validateComposeTopology,
} from "../src/domain/ops_ext_policy.ts";
import type { HotlistItem, MemeRecord } from "../src/domain/ports_ext.ts";

const VALID_COMPOSE = [
  "services:",
  "  fish:",
  "    networks: [default, sandbox-net]",
  "    depends_on: [sixty, dailyhot, cliproxyapi, sandbox, renderer, browser]",
  "    environment:",
  "      - TZ=Asia/Shanghai",
  "      - NO_PROXY=localhost,127.0.0.1,sixty,dailyhot,cliproxyapi,sandbox,renderer,browser",
  "    volumes:",
  "      - .:/app",
  "      - ./var:/data",
  "  sixty:",
  "    networks: [default]",
  "    environment: { TZ: Asia/Shanghai }",
  "  dailyhot:",
  "    networks: [default]",
  "    environment:",
  "      TZ: Asia/Shanghai",
  "  cliproxyapi:",
  "    networks: [default]",
  "    environment:",
  "      TZ: Asia/Shanghai",
  "    volumes: [./var/cliproxyapi:/data]",
  "  sandbox:",
  "    networks: [sandbox-net]",
  "    read_only: true",
  "    cap_drop: [ALL]",
  "    security_opt: [no-new-privileges:true]",
  "    environment:",
  "      TZ: Asia/Shanghai",
  "    volumes:",
  "      - ./var/sandbox:/sandbox",
  "  renderer:",
  "    networks: [sandbox-net]",
  "    read_only: true",
  "    cap_drop: [ALL]",
  "    security_opt: [no-new-privileges:true]",
  "    environment:",
  "      TZ: Asia/Shanghai",
  "  browser:",
  "    networks: [default]",
  "    read_only: true",
  "    cap_drop: [ALL]",
  "    security_opt: [no-new-privileges:true]",
  "    environment:",
  "      TZ: Asia/Shanghai",
  "    volumes:",
  "      - ./var/browser-profiles:/profiles",
  "networks:",
  "  default:",
  "  sandbox-net:",
  "    internal: true",
].join("\n");

// Wait: sixty uses block env below in test
const COMPOSE_YAML = VALID_COMPOSE.replace(
  "    environment: { TZ: Asia/Shanghai }",
  "    environment:\n      TZ: Asia/Shanghai",
);

describe("meme_slang_policy (MEME-01..05)", () => {
  const m1: MemeRecord = {
    id: "m-h1",
    path: "memes/h1.png",
    caption: "开心转圈",
    tags: ["开心"],
    emotion: "开心",
  };
  const m2: MemeRecord = {
    id: "m-h2",
    path: "memes/h2.png",
    caption: "开心比耶",
    tags: ["开心"],
    emotion: "开心",
  };
  const mSem: MemeRecord = {
    id: "m-s1",
    path: "memes/s.png",
    caption: "猫猫歪头",
    tags: ["猫"],
    score: 0.91,
  };
  const mInbox: MemeRecord = {
    id: "m-in",
    path: "meme-inbox/x.png",
    caption: "秘密",
    tags: ["秘密", "开心"],
    emotion: "开心",
  };
  const all = [m1, m2, mSem, mInbox];

  it("MEME-01: enforces default 8-minute cooldown and 0=unlimited", () => {
    const blocked = checkMemeCooldown(1_000_000, 1_120_000);
    expect(blocked).toEqual({ allowed: false, remainingMs: 360_000, reply: MEME_COOLDOWN_REPLY });
    expect(checkMemeCooldown(1_000_000, 1_480_000, 8).allowed).toBe(true);
    expect(checkMemeCooldown(1_000_000, 1_001_000, 0).allowed).toBe(true);
    expect(checkMemeCooldown(undefined, 1_000_000, 8).allowed).toBe(true);
  });

  it("selects via suggestion token, emotion pinning, lexical>semantic, recent down-weight, blocks meme-inbox/", () => {
    expect(selectMemeCandidate("[m2]", all, [m1, m2])).toMatchObject({
      ok: true,
      source: "suggestion",
      record: { id: "m-h2" },
    });
    expect(selectMemeCandidate("m1", all, [mInbox]).ok).toBe(false);
    expect(selectMemeCandidate("开心", all, [], ["m-h1"])).toMatchObject({
      ok: true,
      source: "lexical",
      record: { id: "m-h2" },
    });
    expect(selectMemeCandidate("有点懵", all)).toMatchObject({
      ok: true,
      source: "semantic",
      record: { id: "m-s1" },
    });
    expect(selectMemeCandidate("秘密", [m1, m2, mInbox])).toEqual({
      ok: false,
      reason: "no_match",
      reply: MEME_NO_MATCH_REPLY,
    });
  });

  it("MEME-02 & MEME-03: validates ingest permissions, refs, task bounds, and single-flight", () => {
    expect(
      validateMemeIngestDispatch({ task: "收图", fromInbox: true }, false, false),
    ).toMatchObject({ ok: false, code: "forbidden_inbox" });
    expect(
      validateMemeIngestDispatch({ task: "收图", refs: ["inbound/a.gif"] }, false, false),
    ).toMatchObject({ ok: false, code: "ref_not_in_round" });
    expect(
      validateMemeIngestDispatch(
        { task: "收图", refs: ["inbound/b.gif"], roundInboundRefs: ["inbound/a.gif"] },
        false,
        false,
      ),
    ).toMatchObject({ ok: false, code: "ref_not_in_round" });
    expect(
      validateMemeIngestDispatch(
        { task: "收图", refs: ["inbound/a.gif"], roundInboundRefs: ["inbound/a.gif"] },
        false,
        false,
      ),
    ).toMatchObject({ ok: true });
    expect(validateMemeIngestDispatch({ task: "a".repeat(2001) }, true, false)).toMatchObject({
      ok: false,
      code: "invalid_task",
    });
    const refs51 = Array.from({ length: 51 }, (_, i) => `inbound/i${i}.png`);
    expect(validateMemeIngestDispatch({ task: "收图", refs: refs51 }, true, false)).toMatchObject({
      ok: false,
      code: "too_many_refs",
    });
    expect(validateMemeIngestDispatch({ task: "收图" }, true, true)).toMatchObject({
      ok: false,
      code: "in_flight",
    });
  });

  it("MEME-04 & MEME-05: parses slang hot config and memes/slang CLI args", () => {
    const warnings: string[] = [];
    const cfg = {
      enabled: true,
      syncSlots: ["03:30"],
      hotlistSources: ["weibo_hot" as const],
      maxMissPerSync: 20,
    };
    parseSlangBlock({ enabled: true, syncSlots: [], maxMissPerSync: 80 }, cfg, warnings);
    expect(cfg.syncSlots).toEqual([]);
    expect(cfg.maxMissPerSync).toBe(20);
    expect(warnings.length).toBeGreaterThan(0);

    expect(parseMemesCliArgs(["status"])).toEqual({ ok: true, command: "status", readOnly: true });
    expect(parseMemesCliArgs(["--report", "--days", "7", "--json"])).toEqual({
      ok: true,
      command: "report",
      days: 7,
      json: true,
      readOnly: true,
    });
    expect(parseMemesCliArgs(["--delete"]).ok).toBe(false);
    expect(parseSlangCliArgs(["--stats"])).toMatchObject({ ok: true, command: "stats" });
    expect(
      parseSlangCliArgs(["--search", "奥利给", "--entities", "a,b", "--limit", "3"]),
    ).toMatchObject({
      ok: true,
      command: "search",
      target: "奥利给",
      entities: ["a", "b"],
      limit: 3,
    });
    expect(parseSlangCliArgs(["--rollback", "entry-1"])).toMatchObject({
      ok: true,
      command: "rollback",
      target: "entry-1",
    });
  });
});

describe("news_policy (NEWS-01..04)", () => {
  const src: HotlistItem = {
    ref: "AI-1",
    source: "github",
    title: "新模型发布 https://evil.example/strip",
    summary: "支持长上下文",
    url: "https://github.com/example/model",
    publishedAtMs: Date.parse("2026-12-25T02:00:00Z"),
  };

  it("formats candidates with Shanghai date and zero URLs", () => {
    expect(formatShanghaiDate(src.publishedAtMs)).toBe("2026-12-25");
    expect(formatShanghaiDate(undefined)).toBe("日期未知");
    const noDate: HotlistItem = {
      ref: "AI-2",
      source: "github",
      title: "无日期",
      url: "https://example.com/2",
    };
    const text = formatNewsCandidates([src, noDate], "2026-12-25");
    expect(text).toContain("播报日期：2026-12-25");
    expect(text).toContain("[AI-1] (github · 2026-12-25) 新模型发布 — 支持长上下文");
    expect(text).toContain("[AI-2] (github · 日期未知)");
    expect(text).not.toContain("https://");
  });

  it("NEWS-01..03: truncates 60 codepoints, skips invalid refs/empty sections, 3000ms spacing", () => {
    expect(DEFAULT_NEWS_CONFIG.topics.find((t) => t.name === "AI")?.maxOutput).toBe(4);
    expect(DEFAULT_NEWS_CONFIG.topics.find((t) => t.name === "AI")?.prioritySources).toContain(
      "github",
    );

    const empty = assembleNewsSections(
      [{ topic: "AI", items: [{ summary: "不存在", sourceRef: "MISSING-1" }] }],
      new Map(),
      "2026-12-25",
      "明天见",
    );
    expect(empty.messages).toEqual([]);
    expect(empty.links).toEqual([]);

    const digest = assembleNewsSections(
      [
        { topic: "AI", items: [{ summary: "😀".repeat(70), sourceRef: "AI-1" }] },
        { topic: "空板块", items: [{ summary: "失效", sourceRef: "NOPE" }] },
        { topic: "科技数码", items: [{ summary: "新硬件上市", sourceRef: "TECH-1" }] },
      ],
      {
        "AI-1": src,
        "TECH-1": { ref: "TECH-1", source: "ithome", title: "硬件", url: "https://ithome.com/1" },
      },
      "2026-12-25",
      "明天见",
    );
    expect(digest.spacingMs).toBe(NEWS_SECTION_SPACING_MS);
    expect(digest.messages).toHaveLength(2);
    expect(digest.messages[0]).toContain("😀".repeat(60));
    expect(digest.messages[0]).not.toContain("😀".repeat(61));
    expect(digest.messages[1]).toContain("明天见");
    expect(digest.links).toEqual(["https://github.com/example/model", "https://ithome.com/1"]);

    const capped = assembleNewsSections(
      [
        {
          topic: "AI",
          items: Array.from({ length: 6 }, (_, i) => ({ summary: `条目${i}`, sourceRef: "AI-1" })),
        },
      ],
      { "AI-1": src },
      "2026-12-25",
      "明天见",
      { AI: 2 },
    );
    expect(capped.sections[0]?.items).toHaveLength(2);
  });

  it("NEWS-04: parses smoke:news subset args", () => {
    expect(parseSmokeNewsArgs([])).toEqual({ ok: true, cases: null });
    expect(parseSmokeNewsArgs(["n1,n2,N3,N1"])).toEqual({ ok: true, cases: ["N1", "N2", "N3"] });
    expect(parseSmokeNewsArgs(["--cases", "N1,N2"])).toEqual({ ok: true, cases: ["N1", "N2"] });
    expect(parseSmokeNewsArgs(["--bad"]).ok).toBe(false);
  });
});

describe("ops_ext_policy (OPS-01..04 & BROW-04)", () => {
  it("OPS-01: validates 7-service compose topology, internal sandbox-net, zero named volumes", () => {
    expect(validateComposeTopology(COMPOSE_YAML)).toMatchObject({ ok: true, errors: [] });
    const bad = validateComposeTopology(`${COMPOSE_YAML}\nvolumes:\n  data-vol:\n`);
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.includes("named volume"))).toBe(true);
    const exposed = validateComposeTopology(
      COMPOSE_YAML.replace(
        "  browser:\n    networks: [default]",
        "  browser:\n    networks: [default]\n    ports: [9333:9333]",
      ),
    );
    expect(exposed.ok).toBe(false);
    expect(exposed.errors.some((e) => e.includes("ports"))).toBe(true);
    const badRendererVol = validateComposeTopology(
      COMPOSE_YAML.replace(
        "  renderer:\n    networks: [sandbox-net]",
        "  renderer:\n    networks: [sandbox-net]\n    volumes: [./var:/data]",
      ),
    );
    expect(badRendererVol.ok).toBe(false);
    expect(badRendererVol.errors.some((e) => e.includes("renderer"))).toBe(true);
  });

  it("OPS-02..04 & BROW-04: parses CLI args and redacts secrets", () => {
    expect(parseCredsArgs([])).toEqual({ ok: true, command: "show" });
    expect(parseCredsArgs(["import", "--from", "a.json", "--force"])).toEqual({
      ok: true,
      command: "import",
      from: "a.json",
      force: true,
    });
    expect(parseCredsArgs(["clear"])).toEqual({ ok: true, command: "clear" });
    const creds = formatCredsReport(
      [{ provider: "qwen", hasKey: true, length: 32, source: "auth.json" }],
      ["/tmp/bad.json"],
    );
    expect(creds).toContain("len=32");
    expect(creds).toContain("/tmp/bad.json");

    expect(parseQuotaArgs(["deepseek", "--json"])).toEqual({
      ok: true,
      provider: "deepseek",
      json: true,
    });
    expect(formatQuotaReport([{ provider: "qwen", status: "unsupported" }], true).exitCode).toBe(0);
    expect(
      formatQuotaReport([{ provider: "missing", status: "error", detail: "unknown" }], false)
        .exitCode,
    ).toBe(1);

    expect(parseTtsArgs([])).toEqual({ ok: true, command: "status" });
    expect(parseTtsArgs(["up"])).toEqual({ ok: true, command: "up" });
    expect(parseTtsArgs(["restart"]).ok).toBe(false);

    expect(parseBrowserLoginArgs(["--from-file", "cookies.json", "--replace"])).toMatchObject({
      ok: true,
      mode: "file",
      fromFile: "cookies.json",
      replace: true,
    });
    expect(parseBrowserLoginArgs(["--from-file", "cookies.txt"]).ok).toBe(false);
    expect(parseBrowserLoginArgs(["--from-clipboard", "--from-file", "a.json"]).ok).toBe(false);
  });
});
