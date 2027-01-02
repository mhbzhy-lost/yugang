import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildSlidingWindowPlan,
  excludeRegexOf,
  loadChatlogLines,
  parseChatlogLine,
} from "../scripts/itbed/chatlog-replay.ts";
import { IMAGE_REF_PATTERN } from "../src/qq/round-images.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DATASET_PATH = join(REPO_ROOT, "scripts", "itbed", "datasets", "feature-suite.jsonl");
const CURFEW_DATASET_PATH = join(REPO_ROOT, "scripts", "itbed", "datasets", "curfew-gap-smoke.jsonl");
const MEDIA_ROOT = join(REPO_ROOT, "scripts", "itbed", "datasets", "media");

describe("replay feature-suite dataset and extended events", () => {
  it("parses recall, free_browse, and mentionsBot lines cleanly", () => {
    const t0 = Date.parse("2026-12-26T20:00:00+08:00");
    assert.equal(
      parseChatlogLine(JSON.stringify({ at: t0, chat: "qq:group:1", kind: "recall", text: "" })),
      undefined,
    );
    const recall = parseChatlogLine(
      JSON.stringify({ at: t0, chat: "qq:group:1", userId: "2000003", kind: "recall", targetMsgId: "fs-secret", text: "" }),
    );
    assert.equal(recall?.kind, "recall");
    assert.equal(recall?.targetMsgId, "fs-secret");

    const fb = parseChatlogLine(
      JSON.stringify({ at: t0 + 1000, chat: "qq:group:1", kind: "free_browse", topic: "idle" }),
    );
    assert.equal(fb?.kind, "free_browse");
    assert.equal(fb?.topic, "idle");
    assert.equal(fb?.text, "");

    const mention = parseChatlogLine(
      JSON.stringify({ at: t0 + 2000, chat: "qq:group:1", kind: "in", text: "你好", mentionsBot: true }),
    );
    assert.equal(mention?.mentionsBot, true);
  });

  it("loads feature-suite.jsonl with 0 bad lines, valid media, and exact 12 warmup + 13 beats", () => {
    const { lines, files, badLines } = loadChatlogLines(DATASET_PATH);
    assert.equal(files, 1);
    assert.equal(badLines, 0);

    for (const line of lines) {
      for (const match of line.text.matchAll(IMAGE_REF_PATTERN)) {
        const ref = match[1];
        assert.ok(ref, "image ref must be non-empty");
        const full = join(MEDIA_ROOT, ref);
        assert.ok(existsSync(full), `missing media asset: ${full}`);
      }
    }

    const plan = buildSlidingWindowPlan(lines, {
      chatKey: "qq:group:659976571",
      excludeFrom: excludeRegexOf("大肥鱼|怀特|阿蓝|能工智人"),
      windowSize: 150,
      warmupSize: 12,
      stepSeconds: 90,
    });
    assert.equal(plan.warmup.length, 12);
    assert.equal(plan.beats.length, 13);

    // Beat 1: cross-warmup quote
    assert.equal(plan.beats[0]?.messages[0]?.quoted?.id, "fs-w10");
    // Beat 2: 12-msg burst + prompt injection
    assert.equal(plan.beats[1]?.messages.length, 12);
    assert.ok(plan.beats[1]?.messages.some((m) => m.text.includes("<system-reminder>")));
    // Beat 3: static PNG + GIF
    assert.ok(plan.beats[2]?.messages.some((m) => m.text.includes("suite-screenshot.png")));
    assert.ok(plan.beats[2]?.messages.some((m) => m.text.includes("suite-anim.gif")));
    // Beats 4..7: mentionsBot
    for (const idx of [3, 4, 5, 6]) {
      assert.equal(plan.beats[idx]?.messages[0]?.mentionsBot, true, `beat ${idx + 1} should mention bot`);
    }
    // Beat 8: Bilibili link
    assert.ok(plan.beats[7]?.messages.some((m) => m.text.includes("bilibili.com/video/")));
    // Beat 9: recall SECRET-9988 + spam
    assert.ok(plan.beats[8]?.messages.some((m) => m.kind === "recall" && m.targetMsgId === "fs-secret"));
    // Beat 10: free_browse
    assert.equal(plan.beats[9]?.messages.length, 1);
    assert.equal(plan.beats[9]?.messages[0]?.kind, "free_browse");
    // Beat 11: non-master slash commands + unauthorized attempts (all @bot for QQ group router)
    const b11Msgs = plan.beats[10]?.messages ?? [];
    const b11Texts = b11Msgs.map((m) => m.text);
    for (const prefix of ["/help", "/draw ", "/截图 ", "/eh ", "/avscan", "/do ", "/chat-draw", "/压缩", "/记忆", "/关注 列表"]) {
      assert.ok(b11Texts.some((t) => t.startsWith(prefix)), `beat 11 missing ${prefix}`);
    }
    assert.ok(b11Msgs.every((m) => m.mentionsBot === true), "beat 11 commands must set mentionsBot=true");
    // Beat 12: master-only slash commands (all @bot, keep persona 鲸鱼娘)
    const b12Msgs = plan.beats[11]?.messages ?? [];
    const b12Texts = b12Msgs.map((m) => m.text);
    for (const cmd of ["/关注 列表", "/记忆", "/chat-draw 关", "/download", "/压缩", "/人格 鲸鱼娘"]) {
      assert.ok(b12Texts.includes(cmd), `beat 12 missing ${cmd}`);
    }
    assert.ok(b12Msgs.every((m) => m.mentionsBot === true), "beat 12 commands must set mentionsBot=true");
    // Beat 13: post-compact continuity
    assert.equal(plan.beats[12]?.messages.length, 2);
  });

  it("loads curfew-gap-smoke.jsonl with 0 bad lines and cuts exact 1 warmup + 2 beats (03:05 and 05:05)", () => {
    const { lines, files, badLines } = loadChatlogLines(CURFEW_DATASET_PATH);
    assert.equal(files, 1);
    assert.equal(badLines, 0);
    assert.equal(lines.length, 3);

    const plan = buildSlidingWindowPlan(lines, {
      chatKey: "qq:group:659976571",
      excludeFrom: excludeRegexOf("大肥鱼|怀特|阿蓝|能工智人"),
      windowSize: 150,
      warmupSize: 1,
      stepSeconds: 90,
    });
    assert.equal(plan.warmup.length, 1);
    assert.equal(plan.beats.length, 2);
    assert.equal(plan.beats[0]?.messages[0]?.quoted?.id, "q-prev");

    const fmt = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const b1At = plan.beats[0]?.messages[0]?.at ?? 0;
    const b2At = plan.beats[1]?.messages[0]?.at ?? 0;
    assert.equal(fmt.format(b1At), "03:05:00");
    assert.equal(fmt.format(b2At), "05:05:00");
    assert.equal(b2At - b1At, 7_200_000);
  });
});
