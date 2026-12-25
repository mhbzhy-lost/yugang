import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { AGENTS_ROOT, PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import {
  RATING_TOKEN_RE,
  applyExperimentalGraphTransforms,
  buildGraphWithProfile,
  buildReplayMap,
  buildVlmHeaders,
  callVlmStructuredJson,
  computeLintReport,
  createMetricsFetch,
  encodeImageForVlm,
  extractHeadExprFromPrompt,
  filterRoleInjectForHeadOnly,
  insertRoleAfterSubjectPrefix,
  parseJsonFromLlmText,
  parseSubcommandArgs,
  postPatchSeeds,
  readCompiledPrompts,
  stripPngTextChunks,
  unsupportedCaseReason,
  validateRequiredVlmSchema,
  writeBlindPng,
} from "../scripts/experiments/anima38b-eval.ts";
import { DRAW_BACKENDS } from "../src/tools/draw/backends/registry.ts";
import type { Graph } from "../src/tools/draw/engine.ts";
import { buildDrawGraph, resolveDrawRequest, type ResolvedDrawRequest } from "../src/tools/draw/prepare.ts";

const EVAL_SCRIPT = join(REPO_ROOT, "scripts", "experiments", "anima38b-eval.ts");

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeTinyPngWithTextChunks(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = deflateSync(Buffer.from([0, 255, 0, 0]));
  const text = Buffer.from("prompt\0secret_arm_leak", "latin1");
  const itxt = Buffer.from("workflow\0\0\0\0\0{\"arm\":\"leak\"}", "utf8");
  const ztxt = Buffer.concat([Buffer.from("parameters\0\0", "latin1"), deflateSync(Buffer.from("cfg:4.5"))]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("tEXt", text),
    pngChunk("iTXt", itxt),
    pngChunk("zTXt", ztxt),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function listPngChunkTypes(buf: Buffer): string[] {
  const types: string[] = [];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    types.push(type);
    offset += 12 + len;
    if (type === "IEND") break;
  }
  return types;
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// 1. F-1bb62cdf7b4c: replay-prompts-from skips errored & empty-prompt records
// ---------------------------------------------------------------------------
test("buildReplayMap skips errored and empty/whitespace prompt records", () => {
  const map = buildReplayMap([
    { caseId: "C01", seed: 1, args: { prompt: "" }, error: undefined } as never,
    { caseId: "C02", seed: 2, args: { prompt: "   \n  " } } as never,
    { caseId: "C03", seed: 3, args: { prompt: "1girl, solo, smile" }, error: "HTTP 500" } as never,
    { caseId: "C04", seed: 4, args: { prompt: "1girl, solo, blue sky" } } as never,
    { caseId: "C01", seed: 5, args: { prompt: "1girl, solo, valid fallback" } } as never,
  ]);
  assert.equal(map.has("C01#1"), false);
  assert.equal(map.has("C02#2"), false);
  assert.equal(map.has("C02"), false);
  assert.equal(map.has("C03#3"), false);
  assert.equal(map.has("C03"), false);
  assert.equal(map.get("C04#4")?.args.prompt, "1girl, solo, blue sky");
  assert.equal(map.get("C01")?.args.prompt, "1girl, solo, valid fallback");
});

test("cmdRun with --replay-prompts-from records clean failure instead of passing empty prompt", () => {
  const dir = makeTempDir("anima-eval-replay-");
  const replayDir = join(dir, "src");
  const outDir = join(dir, "out");
  try {
    mkdirSync(replayDir, { recursive: true });
    writeFileSync(
      join(replayDir, "results.json"),
      JSON.stringify({
        arm: "src",
        suite: "heldout",
        timestamp: new Date().toISOString(),
        config: {},
        aggregate: {},
        records: [
          { caseId: "H01", seed: 3001, args: { prompt: "" }, error: "timeout" },
        ],
      }),
    );
    const proc = spawnSync(
      process.execPath,
      [EVAL_SCRIPT, "run", "--arm", "replayed", "--suite", "heldout", "--cases", "H01", "--seeds", "1", "--replay-prompts-from", replayDir, "--out", outDir, "--llm-only"],
      { encoding: "utf8" },
    );
    assert.equal(proc.status, 0, proc.stderr);
    const results = JSON.parse(readFileSync(join(outDir, "results.json"), "utf8"));
    assert.equal(results.records.length, 1);
    assert.equal(results.records[0].llmSkipped, true);
    assert.match(results.records[0].error, /no valid non-error replay record/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. F-5253f43e35bf: VLM auth header, 3-step fallback, truncation & schema validation
// ---------------------------------------------------------------------------
test("buildVlmHeaders attaches Bearer token when LOCAL_DRAW_LLM_API_KEY is set", () => {
  const prev = process.env.LOCAL_DRAW_LLM_API_KEY;
  try {
    delete process.env.LOCAL_DRAW_LLM_API_KEY;
    assert.deepEqual(buildVlmHeaders(), { "Content-Type": "application/json" });
    process.env.LOCAL_DRAW_LLM_API_KEY = "  secret-key-123  ";
    assert.deepEqual(buildVlmHeaders(), {
      "Content-Type": "application/json",
      Authorization: "Bearer secret-key-123",
    });
  } finally {
    if (prev === undefined) delete process.env.LOCAL_DRAW_LLM_API_KEY;
    else process.env.LOCAL_DRAW_LLM_API_KEY = prev;
  }
});

test("validateRequiredVlmSchema checks required keys, integer D1..D5, and winner enum", () => {
  const scoreSchema = { type: "object", required: ["D1", "D2", "notes"] };
  assert.doesNotThrow(() => validateRequiredVlmSchema({ D1: 4, D2: 3, notes: "ok" }, scoreSchema));
  assert.throws(() => validateRequiredVlmSchema({ D1: 4, notes: "ok" }, scoreSchema), /missing required key "D2"/);
  assert.throws(() => validateRequiredVlmSchema({ D1: 4, D2: null, notes: "ok" }, scoreSchema), /missing required key "D2"/);
  assert.throws(() => validateRequiredVlmSchema({ D1: 3.5, D2: 3, notes: "ok" }, scoreSchema), /integer 1\.\.5/);
  assert.throws(() => validateRequiredVlmSchema({ D1: 6, D2: 3, notes: "ok" }, scoreSchema), /integer 1\.\.5/);

  const cmpSchema = { type: "object", required: ["winner"] };
  assert.doesNotThrow(() => validateRequiredVlmSchema({ winner: "LEFT" }, cmpSchema));
  assert.throws(() => validateRequiredVlmSchema({ winner: "MAYBE" }, cmpSchema), /"LEFT"\|"RIGHT"\|"TIE"/);
});

test("callVlmStructuredJson falls back json_schema -> json_object -> plain text and retries on truncation/invalid schema", async () => {
  const prevKey = process.env.LOCAL_DRAW_LLM_API_KEY;
  process.env.LOCAL_DRAW_LLM_API_KEY = "tok-xyz";
  const seenFormats: unknown[] = [];
  const seenAuth: Array<string | null> = [];
  let seq = 0;

  const mockFetch: typeof fetch = async (_url, init) => {
    seq++;
    const headers = new Headers(init?.headers);
    seenAuth.push(headers.get("Authorization"));
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    seenFormats.push(body.response_format ?? "NONE");

    if (seq === 1) return new Response("bad schema", { status: 400 }); // json_schema rejected
    if (seq === 2) return new Response("bad json_object", { status: 422 }); // json_object rejected
    if (seq === 3) {
      // plain text request, truncated
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "{\"D1\":4}" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    // attempt 2 reuses formatMode="none" and returns valid JSON
    return new Response(
      JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "{\"D1\":4,\"winner\":\"RIGHT\"}" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    const res = await callVlmStructuredJson({
      llmOrigin: "http://127.0.0.1:8895",
      messages: [{ role: "user", content: "judge" }],
      schemaName: "test_schema",
      schema: { type: "object", required: ["D1", "winner"] },
      fetchImpl: mockFetch,
    });
    assert.equal(res.attempts, 2);
    assert.equal(res.usedFallbackFormat, true);
    assert.equal(res.parsed.D1, 4);
    assert.equal(res.parsed.winner, "RIGHT");
    assert.equal(seenFormats.length, 4);
    assert.equal((seenFormats[0] as { type: string }).type, "json_schema");
    assert.equal((seenFormats[1] as { type: string }).type, "json_object");
    assert.equal(seenFormats[2], "NONE");
    assert.equal(seenFormats[3], "NONE");
    assert.deepEqual(seenAuth, ["Bearer tok-xyz", "Bearer tok-xyz", "Bearer tok-xyz", "Bearer tok-xyz"]);
  } finally {
    if (prevKey === undefined) delete process.env.LOCAL_DRAW_LLM_API_KEY;
    else process.env.LOCAL_DRAW_LLM_API_KEY = prevKey;
  }
});

// ---------------------------------------------------------------------------
// 3. F-5710ee031ba0: PNG metadata stripping & --blind-map-out
// ---------------------------------------------------------------------------
test("stripPngTextChunks and writeBlindPng strip tEXt/iTXt/zTXt metadata chunks", async () => {
  const dir = makeTempDir("anima-eval-png-");
  try {
    const src = join(dir, "with-meta.png");
    const dest = join(dir, "blind.png");
    const polluted = makeTinyPngWithTextChunks();
    assert.deepEqual(listPngChunkTypes(polluted), ["IHDR", "tEXt", "iTXt", "zTXt", "IDAT", "IEND"]);

    const strippedBuf = stripPngTextChunks(polluted);
    assert.deepEqual(listPngChunkTypes(strippedBuf), ["IHDR", "IDAT", "IEND"]);

    writeFileSync(src, polluted);
    await writeBlindPng(src, dest);
    const outTypes = listPngChunkTypes(readFileSync(dest));
    assert.equal(outTypes.includes("tEXt"), false);
    assert.equal(outTypes.includes("iTXt"), false);
    assert.equal(outTypes.includes("zTXt"), false);
    assert.equal(readFileSync(dest).includes("secret_arm_leak"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blind-single and compare honor --blind-map-out and strip PNG text chunks", async () => {
  const dir = makeTempDir("anima-eval-blind-");
  const armA = join(dir, "armA");
  const armB = join(dir, "armB");
  const singleOut = join(dir, "single-out");
  const singleMap = join(dir, "sealed", "single-map.json");
  const cmpOut = join(dir, "cmp-out");
  const cmpMap = join(dir, "sealed", "cmp-map.json");
  try {
    mkdirSync(join(armA, "images"), { recursive: true });
    mkdirSync(join(armB, "images"), { recursive: true });
    writeFileSync(join(armA, "images", "C01_s1.png"), makeTinyPngWithTextChunks());
    writeFileSync(join(armB, "images", "C01_s1.png"), makeTinyPngWithTextChunks());
    const mkResults = (arm: string) =>
      JSON.stringify({
        arm,
        suite: "dev",
        timestamp: new Date().toISOString(),
        config: {},
        aggregate: {},
        records: [
          {
            caseId: "C01",
            seed: 1,
            userText: "test",
            expectedRatio: "3:4",
            expectedPeople: "single",
            imageFile: "images/C01_s1.png",
          },
        ],
      });
    writeFileSync(join(armA, "results.json"), mkResults("armA"));
    writeFileSync(join(armB, "results.json"), mkResults("armB"));

    const sProc = spawnSync(process.execPath, [EVAL_SCRIPT, "blind-single", "--dir", armA, "--out", singleOut, "--blind-map-out", singleMap], { encoding: "utf8" });
    assert.equal(sProc.status, 0, sProc.stderr);
    assert.equal(existsSync(singleMap), true);
    assert.equal(existsSync(join(singleOut, "blind-map.json")), false);
    assert.equal(readFileSync(join(singleOut, "BLIND_01.png")).includes("secret_arm_leak"), false);

    const cProc = spawnSync(process.execPath, [EVAL_SCRIPT, "compare", "--a", armA, "--b", armB, "--out", cmpOut, "--blind-only", "--blind-map-out", cmpMap], { encoding: "utf8" });
    assert.equal(cProc.status, 0, cProc.stderr);
    assert.equal(existsSync(cmpMap), true);
    assert.equal(existsSync(join(cmpOut, "blind-map.json")), false);
    assert.equal(readFileSync(join(cmpOut, "blind-ab", "PAIR_01_L.png")).includes("secret_arm_leak"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. F-2244eff6ed82: createMetricsFetch parses message.content JSON & resets stale lastArgs
// ---------------------------------------------------------------------------
test("createMetricsFetch captures fenced/raw message.content JSON and clears stale args on failed responses", async () => {
  let step = 0;
  const mockBase: typeof fetch = async () => {
    step++;
    if (step === 1) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "```json\n{\"prompt\":\"1girl, solo, smile\",\"ratio\":\"3:4\"}\n```" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (step === 2) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "{\"prompt\":\"1girl, raw\"}" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("server error", { status: 500 });
  };

  const tracker = createMetricsFetch({ reasoningEffort: "default", baseFetch: mockBase });
  await tracker.fetchImpl("http://127.0.0.1:8895/v1/chat/completions", { method: "POST", body: "{}" });
  assert.deepEqual(tracker.lastDrawArgs(), { prompt: "1girl, solo, smile", ratio: "3:4" });

  await tracker.fetchImpl("http://127.0.0.1:8895/v1/chat/completions", { method: "POST", body: "{}" });
  assert.deepEqual(tracker.lastDrawArgs(), { prompt: "1girl, raw" });

  await tracker.fetchImpl("http://127.0.0.1:8895/v1/chat/completions", { method: "POST", body: "{}" });
  assert.equal(tracker.lastDrawArgs(), undefined);
});

// ---------------------------------------------------------------------------
// 5. F-68d2a71b7b04: RATING_TOKEN_RE & --cfg on RSMultiCharacterSampler
// ---------------------------------------------------------------------------
test("RATING_TOKEN_RE matches all 6 rating tags and insertRoleAfterSubjectPrefix respects safe/nsfw", () => {
  for (const tag of ["safe", "sensitive", "nsfw", "explicit", "general", "questionable"]) {
    assert.equal(RATING_TOKEN_RE.test(tag), true, `should match ${tag}`);
  }
  assert.equal(RATING_TOKEN_RE.test("smile"), false);
  const out = insertRoleAfterSubjectPrefix("safe, 1girl, solo, beach, sunset", "hasumi (blue archive)");
  assert.equal(out, "safe, 1girl, solo, hasumi (blue archive), beach, sunset");
});

test("applyExperimentalGraphTransforms applies --cfg to both KSampler and RSMultiCharacterSampler", () => {
  const multiGraph: Graph = {
    "11": { class_type: "RSMultiCharacterSampler", inputs: { cfg: 4.5 } },
    "27": { class_type: "KSampler", inputs: { cfg: 4.2 } },
  };
  const singleGraph: Graph = {
    "7": { class_type: "KSampler", inputs: { cfg: 4.5 } },
  };
  const dummyResolved = { mode: "multi", positive: "2girls" } as ResolvedDrawRequest;
  applyExperimentalGraphTransforms(multiGraph, dummyResolved, {
    roleFront: false,
    facePromptMode: "default",
    hadesPreset: "default",
    cfg: 5.5,
  });
  assert.equal(multiGraph["11"]!.inputs.cfg, 5.5);
  assert.equal(multiGraph["27"]!.inputs.cfg, 4.2);

  applyExperimentalGraphTransforms(singleGraph, dummyResolved, {
    roleFront: false,
    facePromptMode: "default",
    hadesPreset: "default",
    cfg: 6.0,
  });
  assert.equal(singleGraph["7"]!.inputs.cfg, 6.0);
});

// ---------------------------------------------------------------------------
// 6. F-d1c415d9e4f5: cmdCompare per-pair error handling
// ---------------------------------------------------------------------------
test("cmdCompare survives a single pair failure and excludes ERROR pairs from win-rate denominator", async () => {
  const dir = makeTempDir("anima-eval-cmp-err-");
  const armA = join(dir, "armA");
  const armB = join(dir, "armB");
  const outDir = join(dir, "cmp");
  let judgeCall = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (bodyStr.includes("Reply OK.")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "OK" } }] }));
        return;
      }
      judgeCall++;
      if (judgeCall === 1) {
        // Pair 1 AB fails with HTTP 500; Pair 1 is caught and recorded as ERROR
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("boom");
        return;
      }
      // Pair 2: AB says RIGHT (B), BA says LEFT (B) -> consensus B
      const winner = judgeCall === 2 ? "RIGHT" : "LEFT";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  left_defects: [],
                  right_defects: [],
                  adherence_better: winner,
                  anatomy_better: winner,
                  hygiene_better: winner,
                  reason: "clearer",
                  winner,
                }),
              },
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    mkdirSync(join(armA, "images"), { recursive: true });
    mkdirSync(join(armB, "images"), { recursive: true });
    for (const id of ["C01", "C02"]) {
      writeFileSync(join(armA, "images", `${id}_s1.png`), makeTinyPngWithTextChunks());
      writeFileSync(join(armB, "images", `${id}_s1.png`), makeTinyPngWithTextChunks());
    }
    const mkRes = (arm: string) =>
      JSON.stringify({
        arm,
        suite: "dev",
        timestamp: new Date().toISOString(),
        config: {},
        aggregate: {},
        records: ["C01", "C02"].map((id) => ({
          caseId: id,
          seed: 1,
          userText: `req ${id}`,
          expectedRatio: "3:4",
          expectedPeople: "single",
          imageFile: `images/${id}_s1.png`,
        })),
      });
    writeFileSync(join(armA, "results.json"), mkRes("armA"));
    writeFileSync(join(armB, "results.json"), mkRes("armB"));

    const proc = await new Promise<{ status: number | null; stderr: string }>((resolveProc) => {
      const child = spawn(
        process.execPath,
        [EVAL_SCRIPT, "compare", "--a", armA, "--b", armB, "--out", outDir, "--llm-url", `http://127.0.0.1:${port}`],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => resolveProc({ status: code, stderr }));
    });
    assert.equal(proc.status, 0, proc.stderr);
    const report = JSON.parse(readFileSync(join(outDir, "compare-report.json"), "utf8"));
    assert.equal(report.summary.totalPairs, 2);
    assert.equal(report.summary.errorPairs, 1);
    assert.equal(report.summary.validPairs, 1);
    assert.equal(report.summary.winsB, 1);
    assert.equal(report.summary.netWinRateBMinusA, 1);
    assert.equal(existsSync(join(outDir, "compare-report.md")), true);
    const md = readFileSync(join(outDir, "compare-report.md"), "utf8");
    assert.match(md, /ERROR/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. F-84aca1b90bed: strict CLI flag validation
// ---------------------------------------------------------------------------
test("parseSubcommandArgs validates unknown flags, --key=val, missing values, and required --arm", () => {
  assert.throws(() => parseSubcommandArgs("run", ["--suite", "dev"]), /--arm is required/);
  assert.throws(() => parseSubcommandArgs("run", ["--arm", "x", "--typo"]), /unknown flag/);
  assert.throws(() => parseSubcommandArgs("run", ["--arm", "--suite", "dev"]), /flag --arm requires a value/);
  assert.throws(() => parseSubcommandArgs("run", ["--arm", "x", "--dry-run=true"]), /does not accept a value/);
  assert.throws(() => parseSubcommandArgs("run", ["--arm", "x", "dangling"]), /unexpected positional argument/);

  const parsed = parseSubcommandArgs("run", ["--arm=exp1", "--suite=heldout", "--dry-run"]);
  assert.equal(parsed.values.get("--arm"), "exp1");
  assert.equal(parsed.values.get("--suite"), "heldout");
  assert.equal(parsed.bools.has("--dry-run"), true);

  const cmp = parseSubcommandArgs("compare", ["--a=dirA", "--b=dirB", "--out=outDir", "--blind-map-out=sealed/map.json"]);
  assert.equal(cmp.values.get("--blind-map-out"), "sealed/map.json");
});

// ---------------------------------------------------------------------------
// 8. F-ba38c21ee371: head-only filter order & anchored prompt head expression regex
// ---------------------------------------------------------------------------
test("filterRoleInjectForHeadOnly preserves character parens and hair tie/sunglasses before BODY_DROP_RE", () => {
  const res = filterRoleInjectForHeadOnly(
    "1girl, eden (dress) (honkai impact), red hair, hair tie, sunglasses, white dress, huge breasts, hairband, hairpin, eyewear",
  );
  assert.match(res, /eden \\\(dress\\\) \\\(honkai impact\\\)/i);
  assert.match(res, /hair tie/i);
  assert.match(res, /sunglasses/i);
  assert.match(res, /hairband/i);
  assert.match(res, /hairpin/i);
  assert.match(res, /eyewear/i);
  assert.doesNotMatch(res, /white dress/i);
  assert.doesNotMatch(res, /huge breasts/i);
});

test("extractHeadExprFromPrompt anchors to whole tokens and excludes gentle sunlight / calm sea / wine glasses", () => {
  const res = extractHeadExprFromPrompt(
    "1girl, solo, gentle sunlight, calm sea, wine glasses, gentle smile, glasses, blue eyes, hair tie, red dress",
    "",
  );
  assert.doesNotMatch(res, /sunlight/i);
  assert.doesNotMatch(res, /calm sea/i);
  assert.doesNotMatch(res, /wine glasses/i);
  assert.doesNotMatch(res, /red dress/i);
  assert.match(res, /gentle smile/i);
  assert.match(res, /\bglasses\b/i);
  assert.match(res, /blue eyes/i);
  assert.match(res, /hair tie/i);
});

// ---------------------------------------------------------------------------
// 9. F-6c6a1d06bb4a: prompt_word_budget on RS multi counts combined words
// ---------------------------------------------------------------------------
test("computeLintReport counts combined prompt + characters[].description words for RS multi", () => {
  const report = computeLintReport({
    benchCase: {
      id: "H02",
      mode: "single",
      expectedGraphMode: "multi",
      userText: "dual",
      expectedRatio: "16:9",
      expectedPeople: "multi",
      expectedSubjectTags: ["2girls"],
      seeds: [3002],
    },
    args: {
      prompt: "2girls, rooftop, sunset, wide shot", // only 5 top-level words
      characters: [
        { description: "1girl, short silver hair, smiling, drinking soda" },
        { description: "1girl, long black hair, glasses, calm expression" },
      ],
      ratio: "16:9",
    },
    actualRatio: "16:9",
    actualGraphMode: "multi",
    roleInject: "",
    compiledPositive: "2girls, rooftop, sunset, wide shot, short silver hair, long black hair",
    retries: 0,
  });
  const budgetItem = report.items.find((i) => i.name === "prompt_word_budget");
  assert.ok(budgetItem);
  assert.equal(budgetItem.pass, true, budgetItem.detail);
  assert.match(budgetItem.detail, /combinedPromptWords=19/);
});

// ---------------------------------------------------------------------------
// 10. F-eeeb289dcbf3: H01 heldout turn 0 specifies 竖图，
// ---------------------------------------------------------------------------
test("anima38b-heldout.json H01 turn 0 explicitly requests 竖图，", () => {
  const suite = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "experiments", "anima38b-heldout.json"), "utf8")) as Array<{
    id: string;
    expectedRatio: string;
    turns?: string[];
  }>;
  const h01 = suite.find((c) => c.id === "H01");
  assert.ok(h01?.turns?.[0]);
  assert.equal(h01.expectedRatio, "3:4");
  assert.equal(h01.turns[0].startsWith("竖图，"), true);
});

// ---------------------------------------------------------------------------
// 11. F-066719f964a0: encodeImageForVlm sharp-first returns valid JPEG base64
// ---------------------------------------------------------------------------
test("encodeImageForVlm uses sharp to encode PNG into JPEG base64", async () => {
  const dir = makeTempDir("anima-eval-enc-");
  try {
    const pngPath = join(dir, "tiny.png");
    writeFileSync(pngPath, makeTinyPngWithTextChunks());
    const encoded = await encodeImageForVlm(pngPath, 1280, 90);
    assert.equal(encoded.mime, "image/jpeg");
    const raw = Buffer.from(encoded.base64, "base64");
    assert.equal(raw[0], 0xff);
    assert.equal(raw[1], 0xd8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12. F-1577d233ea9c: parseJsonFromLlmText orphan </think> & inner triple backticks
// ---------------------------------------------------------------------------
test("parseJsonFromLlmText handles orphan </think> prefix and fenced JSON with inner backticks", () => {
  assert.deepEqual(parseJsonFromLlmText("dangling reasoning</think>\n{\"a\":1}"), { a: 1 });
  assert.deepEqual(
    parseJsonFromLlmText("<think>first</think>more leftover</think>{\"b\":2}"),
    { b: 2 },
  );
  assert.deepEqual(
    parseJsonFromLlmText("```json\n{\"notes\":\"saw ```code``` in sign\",\"winner\":\"TIE\"}\n```"),
    { notes: "saw ```code``` in sign", winner: "TIE" },
  );
});

// ---------------------------------------------------------------------------
// 13. --backend anima3.8b-q35 + --sampler / --scheduler / --neg-override / --suffix-override
// ---------------------------------------------------------------------------
test("parseSubcommandArgs accepts --backend, --sampler, and --scheduler on run", () => {
  const parsed = parseSubcommandArgs("run", [
    "--arm",
    "q35-exp",
    "--backend",
    "anima3.8b-q35",
    "--sampler",
    "dpmpp_2m",
    "--scheduler",
    "karras",
    "--dry-run",
  ]);
  assert.equal(parsed.values.get("--backend"), "anima3.8b-q35");
  assert.equal(parsed.values.get("--sampler"), "dpmpp_2m");
  assert.equal(parsed.values.get("--scheduler"), "karras");
});

test("anima3.8b-q35 builds valid graph, patches seeds 11/27/213, reads inputs.prompt, and applies overrides", () => {
  const prompts = loadPrompts(PROMPT_ROOT, AGENTS_ROOT);
  const resolved = resolveDrawRequest(
    {
      prompt: "1girl, solo, standing, smile, blue sky, white shirt, looking at viewer, soft sunlight, clouds, breeze, clean lines",
      description: "A cheerful anime girl standing outdoors under a bright blue sky with soft clouds.",
      ratio: "3:4",
      character: "elysia",
      clothes: false,
      shoes: false,
    },
    {
      messages: prompts.messages,
      drawBackend: () => "anima3.8b-q35",
      drawBackends: DRAW_BACKENDS,
      animaOnly: true,
      allowRef: false,
    },
  );
  assert.equal(resolved.backend.id, "anima3.8b-q35");

  const built = buildGraphWithProfile(resolved, {
    qualityPrefix: "eval_custom_prefix",
    negativeBaseline: "eval_custom_neg",
  });
  applyExperimentalGraphTransforms(built.graph, resolved, {
    roleFront: false,
    facePromptMode: "default",
    hadesPreset: "default",
    sampler: "euler_ancestral",
    scheduler: "normal",
    prefixOverride: "eval_custom_prefix",
  });
  const patched = postPatchSeeds(built.graph, 1006, resolved.mode);
  assert.deepEqual(patched.patches, { "11": 1006, "27": 101006, "213": 201006 });
  assert.equal(built.graph["11"]?.inputs.seed, 1006);
  assert.equal(built.graph["27"]?.inputs.seed, 101006);
  assert.equal(built.graph["213"]?.inputs.seed, 201006);
  assert.equal(built.graph["11"]?.inputs.sampler_name, "euler_ancestral");
  assert.equal(built.graph["27"]?.inputs.sampler_name, "euler_ancestral");
  assert.equal(built.graph["11"]?.inputs.scheduler, "normal");
  assert.equal(built.graph["27"]?.inputs.scheduler, "normal");

  const compiled = readCompiledPrompts(built.graph);
  assert.equal(built.graph["7"]?.class_type, "AnimaQ35V3Prompt");
  assert.equal(compiled.positive, built.graph["7"]?.inputs.prompt);
  assert.equal(compiled.negative, "eval_custom_neg");
  assert.match(compiled.positive, /^eval_custom_prefix,/);
  assert.match(compiled.positive, /Description: A cheerful anime girl/);
  // role.inject must stay before ", Description: "
  const rolePos = compiled.positive.toLowerCase().indexOf("elysia");
  const descPos = compiled.positive.indexOf("Description:");
  assert.ok(rolePos >= 0 && descPos > rolePos, `expected role before Description in: ${compiled.positive}`);

  // F-8214fb8bab53: styleSuffix / --suffix-override must be rejected on Q35 (leaks past Description:)
  assert.throws(
    () => buildGraphWithProfile(resolved, { styleSuffix: "eval_custom_suffix" }),
    /styleSuffix is not supported on anima3\.8b-q35/,
  );
});

test("computeLintReport applies anima3.8b-q35 prose budgets and enforces no_quality_spam", () => {
  const longDesc = Array.from({ length: 180 }, (_, i) => `word${i}`).join(" ");
  const longCompiled = Array.from({ length: 300 }, (_, i) => `tok${i}`).join(" ");
  const reportQ35 = computeLintReport({
    benchCase: {
      id: "C01",
      mode: "single",
      userText: "test",
      expectedRatio: "3:4",
      expectedPeople: "single",
      seeds: [1001],
    },
    args: {
      prompt: "anime, masterpiece, best quality, absurdres, score_7, 1girl, solo, smile, sky, sunlight, wind, clean lines",
      description: longDesc,
      ratio: "3:4",
    },
    actualRatio: "3:4",
    actualGraphMode: "single",
    roleInject: "",
    compiledPositive: `1girl, solo, ${longCompiled}`,
    retries: 0,
    backendId: "anima3.8b-q35",
  });
  assert.equal(reportQ35.items.find((i) => i.name === "no_quality_spam")?.pass, false);
  assert.equal(reportQ35.items.find((i) => i.name === "description_word_budget")?.pass, true);
  assert.equal(reportQ35.items.find((i) => i.name === "total_word_budget")?.pass, true);

  const reportV8 = computeLintReport({
    benchCase: {
      id: "C01",
      mode: "single",
      userText: "test",
      expectedRatio: "3:4",
      expectedPeople: "single",
      seeds: [1001],
    },
    args: {
      prompt: "anime, masterpiece, best quality, absurdres, score_7, 1girl, solo, smile, sky, sunlight, wind, clean lines",
      description: longDesc,
      ratio: "3:4",
    },
    actualRatio: "3:4",
    actualGraphMode: "single",
    roleInject: "",
    compiledPositive: `1girl, solo, ${longCompiled}`,
    retries: 0,
    backendId: "anima3.8b",
  });
  assert.equal(reportV8.items.find((i) => i.name === "no_quality_spam")?.pass, false);
  assert.equal(reportV8.items.find((i) => i.name === "description_word_budget")?.pass, false);
  assert.equal(reportV8.items.find((i) => i.name === "total_word_budget")?.pass, false);
});

test("cmdRun rejects unknown --backend and supports --backend anima3.8b-q35 --dry-run", () => {
  const badProc = spawnSync(
    process.execPath,
    [EVAL_SCRIPT, "run", "--arm", "bad", "--backend", "no-such-backend", "--dry-run"],
    { encoding: "utf8" },
  );
  assert.notEqual(badProc.status, 0);
  assert.match(badProc.stderr, /unknown --backend/);

  const okProc = spawnSync(
    process.execPath,
    [EVAL_SCRIPT, "run", "--arm", "q35-dry", "--backend", "anima3.8b-q35", "--suite", "dev", "--cases", "C01,C04,C06,C07", "--dry-run"],
    { encoding: "utf8" },
  );
  assert.equal(okProc.status, 0, okProc.stderr);
  assert.match(okProc.stdout, /backend=anima3\.8b-q35/);
  assert.match(okProc.stdout, /"11":1001,"27":101001,"213":201001/);
  assert.match(okProc.stdout, /completed 4 cases/);
});

test("applyExperimentalGraphTransforms handles FaceDetailer node 212 consistently across Q35 and V8", () => {
  const prompts = loadPrompts(PROMPT_ROOT, AGENTS_ROOT);
  const resolvedQ35 = resolveDrawRequest(
    {
      prompt: "1girl, solo, smile, cafe",
      description: "A girl smiles in a cafe.",
      ratio: "3:4",
    },
    {
      messages: prompts.messages,
      drawBackend: () => "anima3.8b-q35",
      drawBackends: DRAW_BACKENDS,
      animaOnly: true,
      allowRef: false,
    },
  );
  assert.equal(resolvedQ35.backend.id, "anima3.8b-q35");
  const gFull = buildDrawGraph(resolvedQ35).graph;
  applyExperimentalGraphTransforms(gFull, resolvedQ35, { roleFront: false, facePromptMode: "detailed-full", hadesPreset: "default" });
  assert.equal(gFull["212"]?.class_type, "AnimaQ35V3Prompt");
  assert.deepEqual(gFull["213"]?.inputs.positive, ["212", 0]);
  assert.equal(gFull["212"]?.inputs.prompt, `detailed eyes, detailed face, ${String(gFull["7"]?.inputs.prompt)}`);

  const gHead = buildDrawGraph(resolvedQ35).graph;
  applyExperimentalGraphTransforms(gHead, resolvedQ35, { roleFront: false, facePromptMode: "head-only", hadesPreset: "default" });
  assert.equal(gHead["212"]?.class_type, "AnimaQ35V3Prompt");
  assert.deepEqual(gHead["213"]?.inputs.positive, ["212", 0]);
  assert.equal(gHead["212"]?.inputs.prompt, "detailed eyes, detailed face, smile");

  const resolvedV8 = resolveDrawRequest(
    {
      prompt: "1girl, solo, smile, cafe",
      description: "A girl smiles in a cafe.",
      ratio: "3:4",
    },
    {
      messages: prompts.messages,
      drawBackend: () => "anima3.8b",
      drawBackends: DRAW_BACKENDS,
      animaOnly: true,
      allowRef: false,
    },
  );
  assert.equal(resolvedV8.backend.id, "anima3.8b");
  const v8Full = buildDrawGraph(resolvedV8).graph;
  applyExperimentalGraphTransforms(v8Full, resolvedV8, { roleFront: false, facePromptMode: "detailed-full", hadesPreset: "default" });
  assert.equal(v8Full["212"]?.class_type, "CLIPTextEncode");
  assert.equal(v8Full["212"]?.inputs.text, `detailed eyes, detailed face, ${String(v8Full["7"]?.inputs.text)}`);

  const v8Head = buildDrawGraph(resolvedV8).graph;
  applyExperimentalGraphTransforms(v8Head, resolvedV8, { roleFront: false, facePromptMode: "head-only", hadesPreset: "default" });
  assert.equal(v8Head["212"]?.class_type, "CLIPTextEncode");
  assert.equal(v8Head["212"]?.inputs.text, "detailed eyes, detailed face, smile");
});

// ---------------------------------------------------------------------------
// 14. Stage 3 review regressions (F-2b3f01d75fc7, F-2111b58de7e5, F-5c85a2113ecd,
//     F-4583ec1bf147, F-8214fb8bab53, F-5d41d59a3021, F-da7ba806f401)
// ---------------------------------------------------------------------------
test("unsupportedCaseReason and cmdRun skip chat/multi/style cases on anima3.8b-q35 without falling back to V8", () => {
  const q35 = DRAW_BACKENDS.get("anima3.8b-q35")!;
  const v8 = DRAW_BACKENDS.get("anima3.8b")!;
  const chatCase = { id: "C12", mode: "chat" as const, userText: "x", expectedRatio: "3:4" as const, expectedPeople: "single" as const, seeds: [1] };
  const multiCase = { id: "H02", mode: "single" as const, expectedGraphMode: "multi" as const, userText: "x", expectedRatio: "16:9" as const, expectedPeople: "multi" as const, seeds: [2] };
  const styleCase = { id: "H04", mode: "single" as const, expectedStyle: "hsr", userText: "x", expectedRatio: "3:4" as const, expectedPeople: "single" as const, seeds: [3] };

  assert.match(unsupportedCaseReason(chatCase, q35) ?? "", /chat/);
  assert.match(unsupportedCaseReason(multiCase, q35) ?? "", /multi/);
  assert.match(unsupportedCaseReason(styleCase, q35) ?? "", /hsr/);
  assert.equal(unsupportedCaseReason(chatCase, v8), undefined);
  assert.equal(unsupportedCaseReason(multiCase, v8), undefined);
  assert.equal(unsupportedCaseReason(styleCase, v8), undefined);

  const devDry = spawnSync(
    process.execPath,
    [EVAL_SCRIPT, "run", "--arm", "q35-dev-dry", "--backend", "anima3.8b-q35", "--suite", "dev", "--dry-run"],
    { encoding: "utf8" },
  );
  assert.equal(devDry.status, 0, devDry.stderr);
  assert.match(devDry.stdout, /\[dry-run:skip\] C12 unsupported on backend=anima3\.8b-q35/);
  assert.doesNotMatch(devDry.stdout, /\[dry-run\] C12 .*backend=anima3\.8b\b(?!-q35)/);
  assert.match(devDry.stdout, /completed 11 cases × 1 seed\(s\) \(1 skipped\)/);

  const heldoutDry = spawnSync(
    process.execPath,
    [EVAL_SCRIPT, "run", "--arm", "q35-ho-dry", "--backend", "anima3.8b-q35", "--suite", "heldout", "--dry-run"],
    { encoding: "utf8" },
  );
  assert.equal(heldoutDry.status, 0, heldoutDry.stderr);
  assert.match(heldoutDry.stdout, /\[dry-run:skip\] H02 unsupported on backend=anima3\.8b-q35/);
  assert.match(heldoutDry.stdout, /\[dry-run:skip\] H04 unsupported on backend=anima3\.8b-q35/);
  assert.match(heldoutDry.stdout, /\[dry-run:skip\] H06 unsupported on backend=anima3\.8b-q35/);
  assert.match(heldoutDry.stdout, /completed 3 cases × 1 seed\(s\) \(3 skipped\)/);

  const dir = makeTempDir("anima-eval-skip-chat-");
  try {
    const outDir = join(dir, "out");
    const realSkip = spawnSync(
      process.execPath,
      [EVAL_SCRIPT, "run", "--arm", "q35-c12", "--backend", "anima3.8b-q35", "--suite", "dev", "--cases", "C12", "--llm-only", "--out", outDir],
      { encoding: "utf8" },
    );
    assert.equal(realSkip.status, 0, realSkip.stderr);
    assert.match(realSkip.stdout, /\[skip:q35-c12\] C12 unsupported on backend=anima3\.8b-q35/);
    const results = JSON.parse(readFileSync(join(outDir, "results.json"), "utf8"));
    assert.equal(results.records.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmdRun rejects --role-front and --suffix-override on anima3.8b-q35, and applyExperimentalGraphTransforms guards roleFront on non-V8", () => {
  const roleProc = spawnSync(
    process.execPath,
    [EVAL_SCRIPT, "run", "--arm", "rf", "--backend", "anima3.8b-q35", "--role-front", "--dry-run"],
    { encoding: "utf8" },
  );
  assert.notEqual(roleProc.status, 0);
  assert.match(roleProc.stderr, /--role-front is only supported on --backend anima3\.8b/);

  const sufProc = spawnSync(
    process.execPath,
    [EVAL_SCRIPT, "run", "--arm", "sf", "--backend", "anima3.8b-q35", "--suffix-override", "anime style", "--dry-run"],
    { encoding: "utf8" },
  );
  assert.notEqual(sufProc.status, 0);
  assert.match(sufProc.stderr, /--suffix-override is not supported on --backend anima3\.8b-q35/);

  const prompts = loadPrompts(PROMPT_ROOT, AGENTS_ROOT);
  const resolvedQ35 = resolveDrawRequest(
    {
      prompt: "1girl, solo, smile",
      description: "A smiling girl.",
      character: "elysia",
      ratio: "3:4",
    },
    {
      messages: prompts.messages,
      drawBackend: () => "anima3.8b-q35",
      drawBackends: DRAW_BACKENDS,
      animaOnly: true,
      allowRef: false,
    },
  );
  const g = buildDrawGraph(resolvedQ35).graph;
  const before7 = g["7"]!.inputs.prompt;
  g["25"] = { class_type: "AnimaQ35V3Prompt", inputs: { prompt: "fake-25" } };
  applyExperimentalGraphTransforms(g, resolvedQ35, {
    roleFront: true,
    facePromptMode: "default",
    hadesPreset: "default",
  });
  assert.equal(g["7"]!.inputs.prompt, before7);
  assert.equal(g["25"]!.inputs.prompt, "fake-25");
});

test("applyExperimentalGraphTransforms patches --sampler and --scheduler on RSMultiCharacterSampler node 11", () => {
  const multiGraph: Graph = {
    "11": { class_type: "RSMultiCharacterSampler", inputs: { cfg: 4.5, sampler_name: "euler", scheduler: "simple" } },
    "27": { class_type: "KSampler", inputs: { cfg: 4.2, sampler_name: "euler", scheduler: "simple" } },
  };
  const dummyResolved = { mode: "multi", positive: "2girls" } as ResolvedDrawRequest;
  applyExperimentalGraphTransforms(multiGraph, dummyResolved, {
    roleFront: false,
    facePromptMode: "default",
    hadesPreset: "default",
    sampler: "dpmpp_2m",
    scheduler: "karras",
  });
  assert.equal(multiGraph["11"]!.inputs.sampler_name, "dpmpp_2m");
  assert.equal(multiGraph["11"]!.inputs.scheduler, "karras");
  assert.equal(multiGraph["27"]!.inputs.sampler_name, "dpmpp_2m");
  assert.equal(multiGraph["27"]!.inputs.scheduler, "karras");
});

test("cmdRun rejects non-anima loraFamily backends and strips replayed args.model so --backend is locked", () => {
  for (const bad of ["krea2", "anima3.8b-wan"]) {
    const proc = spawnSync(
      process.execPath,
      [EVAL_SCRIPT, "run", "--arm", "bad-fam", "--backend", bad, "--dry-run"],
      { encoding: "utf8" },
    );
    assert.notEqual(proc.status, 0, bad);
    assert.match(proc.stderr, /loraFamily=/);
  }

  const dir = makeTempDir("anima-eval-lock-backend-");
  try {
    const replayDir = join(dir, "src");
    const outDir = join(dir, "out");
    mkdirSync(replayDir, { recursive: true });
    writeFileSync(
      join(replayDir, "results.json"),
      JSON.stringify({
        arm: "src",
        suite: "dev",
        timestamp: new Date().toISOString(),
        config: {},
        aggregate: {},
        records: [
          {
            caseId: "C01",
            seed: 1001,
            args: {
              prompt: "1girl, solo, smile, desk, sunset, window, warm light, classroom, uniform, gentle breeze",
              description: "A girl sits by the sunset classroom window smiling warmly.",
              ratio: "3:4",
              model: "DeltaMix 3.8B V8",
            },
            argsJson: "{}",
          },
        ],
      }),
    );
    const proc = spawnSync(
      process.execPath,
      [EVAL_SCRIPT, "run", "--arm", "locked-q35", "--backend", "anima3.8b-q35", "--suite", "dev", "--cases", "C01", "--replay-prompts-from", replayDir, "--llm-only", "--out", outDir],
      { encoding: "utf8" },
    );
    assert.equal(proc.status, 0, proc.stderr);
    const results = JSON.parse(readFileSync(join(outDir, "results.json"), "utf8"));
    assert.equal(results.records.length, 1);
    assert.equal(results.records[0].error, undefined);
    assert.equal(results.records[0].resolvedSummary.backendId, "anima3.8b-q35");
    assert.equal(results.records[0].args.model, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usage help lists all three --face-prompt-mode options", () => {
  const proc = spawnSync(process.execPath, [EVAL_SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(proc.status, 0, proc.stderr);
  assert.match(proc.stdout, /--face-prompt-mode default\|head-only\|detailed-full/);
});

