import test from "node:test";
import assert from "node:assert/strict";
import { join, relative } from "node:path";
import type { SandboxClient } from "../src/sandbox/client.ts";
import type { SandboxWriteRequest } from "../src/sandbox/types.ts";
import { sandboxSessionIdOf } from "../src/tools/sandbox-shared.ts";
import { resolveInside } from "../src/tools/fs-shared.ts";
import { BROWSER_PROFILES_ROOT, REPO_ROOT } from "../src/paths.ts";
import {
  createBrowserSandboxSink,
  redactAuditUrl,
  sanitizeBrowserCaptureText,
} from "../src/browser/sandbox-sink.ts";

test("sanitizeBrowserCaptureText 保留 250 行换行与缩进，剔除不可见字符并双遍脱敏", () => {
  const lines = Array.from({ length: 250 }, (_, i) =>
    i === 120
      ? `  - button "API \u202Esk-\u200BSECRET123456\u0007" [ref=e${i}]`
      : i === 200
        ? `  - text "custom=MY_\u200BSECRET_VAL"\r`
        : `  - generic [ref=e${i}]: line ${i + 1}\tcol`,
  );
  const input = lines.join("\n");

  const out = sanitizeBrowserCaptureText(input, 50_000, ["MY_SECRET_VAL"]);
  const outLines = out.split("\n");
  assert.equal(outLines.length, 250, "必须完整保留 250 行换行而不折叠");
  assert.match(outLines[120]!, /^  - button "API \*\*\*" \[ref=e120\]$/);
  assert.match(outLines[200]!, /^  - text "custom=\*\*\*"$/);
  assert.equal(outLines[10], "  - generic [ref=e10]: line 11\tcol");
  assert.ok(!out.includes("\u202E") && !out.includes("\u200B") && !out.includes("\u0007"));
  assert.ok(!out.includes("SECRET123456"));
  assert.ok(!out.includes("MY_SECRET_VAL"));

  // 按码点截断不劈开 emoji 代理对
  assert.equal(sanitizeBrowserCaptureText("😀😁😂", 2), "😀😁");
});

test("saveStepCapture 派生匿名 sessionId，保留换行并按 15KB UTF-8 分块写入与生成 index.json", async () => {
  const writes: Array<{ req: SandboxWriteRequest; signal?: AbortSignal }> = [];
  const fakeClient: SandboxClient = {
    async exec() {
      throw new Error("not used");
    },
    async read() {
      throw new Error("not used");
    },
    async write(req, signal) {
      writes.push({ req, signal });
      return { path: req.path, bytes: Buffer.byteLength(req.content, "utf8") };
    },
    async edit() {
      throw new Error("not used");
    },
    async grep() {
      throw new Error("not used");
    },
    async writeBinary() {
      throw new Error("not used");
    },
    async readBinary() {
      throw new Error("not used");
    },
  };

  const convId = "group:123456:persona:fish";
  const expectedSessionId = sandboxSessionIdOf(convId);
  const sink = createBrowserSandboxSink({
    runId: "run-abc12345",
    conversationId: convId,
    sandboxClient: fakeClient,
    extraSecrets: ["TOP_SECRET_COOKIE"],
  });

  // 构造 > 15KB 多行 ARIA + 多字节 UTF-8 innerText
  const snapLines = Array.from({ length: 260 }, (_, i) => `  - link "项目 ${i} 中文条目" [ref=e${i}]`).join("\n");
  const textLines = Array.from({ length: 220 }, (_, i) => `第 ${i} 行正文内容 Bearer raw-token-999 TOP_SECRET_COOKIE`).join("\n");

  const ac = new AbortController();
  const res = await sink.saveStepCapture(
    1,
    {
      action: "navigate",
      requestUrl: "https://example.com/auth?token=abc&page=1",
      finalUrl: "https://example.com/home?code=xyz&tab=feed",
      title: "示例\u202E页面",
      status: 200,
    },
    snapLines,
    textLines,
    ac.signal,
  );

  assert.equal(res.warning, undefined);
  assert.ok(res.files.length >= 2, `>15KB 抓包应切分为多个分片，实际: ${res.files.length}`);
  assert.equal(res.files[0], "browser/run-abc12345/step-01-p1.txt");
  assert.equal(res.files[1], "browser/run-abc12345/step-01-p2.txt");

  for (const w of writes) {
    assert.equal(w.req.sessionId, expectedSessionId);
    assert.equal(w.signal, ac.signal);
    assert.ok(
      Buffer.byteLength(w.req.content, "utf8") <= 15_000,
      `分片 ${w.req.path} 超过 15KB: ${Buffer.byteLength(w.req.content, "utf8")}`,
    );
    assert.ok(!w.req.content.includes("raw-token-999"));
    assert.ok(!w.req.content.includes("TOP_SECRET_COOKIE"));
    assert.ok(!w.req.content.includes("token=abc"));
    assert.ok(!w.req.content.includes("code=xyz"));
  }

  const combined = writes.map((w) => w.req.content).join("\n");
  assert.ok(combined.includes("项目 259 中文条目"));
  assert.ok(combined.includes("第 219 行正文内容"));
  assert.ok(combined.includes("https://example.com/auth?token=***&page=1"));
  assert.ok(combined.includes("https://example.com/home?code=***&tab=feed"));

  const indexRes = await sink.saveIndex(
    {
      runId: "run-abc12345",
      task: "查看示例页",
      persona: "fish",
      steps: [{ step: 1, action: "navigate", finalUrl: "https://example.com/home?code=xyz&tab=feed" }],
      summary: "已完成",
      aborted: false,
    },
    ac.signal,
  );

  assert.equal(indexRes.warning, undefined);
  assert.equal(indexRes.indexFile, "browser/run-abc12345/index.json");
  const indexWrite = writes[writes.length - 1]!;
  assert.equal(indexWrite.req.path, "browser/run-abc12345/index.json");
  assert.equal(indexWrite.req.sessionId, expectedSessionId);
  const parsed = JSON.parse(indexWrite.req.content) as {
    runId: string;
    steps: Array<{ step: number; finalUrl?: string; chunks?: string[] }>;
  };
  assert.equal(parsed.runId, "run-abc12345");
  assert.deepEqual(parsed.steps[0]?.chunks, res.files);
  assert.equal(parsed.steps[0]?.finalUrl, "https://example.com/home?code=***&tab=feed");
});

test("saveStepCapture 与 saveIndex 在 sandboxClient 缺失或写入抛错时优雅降级返回 warning", async () => {
  const noClientSink = createBrowserSandboxSink({
    runId: "run-missing-1",
    conversationId: "conv-1",
  });
  const stepNoClient = await noClientSink.saveStepCapture(1, { action: "snapshot" }, "hello");
  assert.deepEqual(stepNoClient.files, []);
  assert.ok(typeof stepNoClient.warning === "string" && stepNoClient.warning.length > 0);

  const indexNoClient = await noClientSink.saveIndex({
    runId: "run-missing-1",
    task: "t",
    persona: "fish",
    steps: [],
    summary: "s",
    aborted: false,
  });
  assert.equal(indexNoClient.indexFile, undefined);
  assert.ok(typeof indexNoClient.warning === "string" && indexNoClient.warning.length > 0);

  const failingClient: SandboxClient = {
    async exec() {
      throw new Error("unused");
    },
    async read() {
      throw new Error("unused");
    },
    async write() {
      throw new Error("write boom secret=LEAK_ME_12345");
    },
    async edit() {
      throw new Error("unused");
    },
    async grep() {
      throw new Error("unused");
    },
    async writeBinary() {
      throw new Error("not used");
    },
    async readBinary() {
      throw new Error("not used");
    },
  };
  const failingSink = createBrowserSandboxSink({
    runId: "run-fail-1",
    conversationId: "conv-1",
    sandboxClient: failingClient,
    extraSecrets: ["LEAK_ME_12345"],
  });

  const stepFail = await failingSink.saveStepCapture(2, { action: "click" }, "body");
  assert.deepEqual(stepFail.files, []);
  assert.ok(typeof stepFail.warning === "string" && stepFail.warning.length > 0);
  assert.ok(!stepFail.warning.includes("LEAK_ME_12345"));

  const indexFail = await failingSink.saveIndex({
    runId: "run-fail-1",
    task: "t",
    persona: "fish",
    steps: [],
    summary: "s",
    aborted: true,
  });
  assert.equal(indexFail.indexFile, undefined);
  assert.ok(typeof indexFail.warning === "string" && indexFail.warning.length > 0);
  assert.ok(!indexFail.warning.includes("LEAK_ME_12345"));
});

test("saveStepCapture 超长单行多字节 UTF-8 分块不超字节上限且不拆断代理对；部分分片失败保留已写清单", async () => {
  const written: SandboxWriteRequest[] = [];
  let failOnSecond = false;
  const client: SandboxClient = {
    async exec() {
      throw new Error("unused");
    },
    async read() {
      throw new Error("unused");
    },
    async write(req) {
      if (failOnSecond && written.length >= 1) {
        throw new Error("disk full");
      }
      written.push(req);
      return { path: req.path, bytes: Buffer.byteLength(req.content, "utf8") };
    },
    async edit() {
      throw new Error("unused");
    },
    async grep() {
      throw new Error("unused");
    },
    async writeBinary() {
      throw new Error("not used");
    },
    async readBinary() {
      throw new Error("not used");
    },
  };

  const sink = createBrowserSandboxSink({
    runId: "run-utf8-1",
    conversationId: "conv-utf8",
    sandboxClient: client,
    maxChunkBytes: 80,
  });
  const longEmojiLine = "中😀文".repeat(40);
  const okRes = await sink.saveStepCapture(3, { action: "snapshot" }, longEmojiLine);
  assert.equal(okRes.warning, undefined);
  assert.ok(okRes.files.length >= 3);
  for (const w of written) {
    assert.ok(Buffer.byteLength(w.content, "utf8") <= 80);
    assert.ok(!w.content.includes("\uFFFD"), "不得切碎 UTF-8 多字节字符或代理对");
  }

  written.length = 0;
  failOnSecond = true;
  const partialRes = await sink.saveStepCapture(4, { action: "snapshot" }, longEmojiLine);
  assert.equal(partialRes.files.length, 1);
  assert.equal(partialRes.files[0], "browser/run-utf8-1/step-04-p1.txt");
  assert.match(partialRes.warning ?? "", /sandbox_write_failed/);
});

test("redactAuditUrl 剥离敏感 query/hash 参数并保留正常参数与路径", () => {
  const raw =
    "https://user:pass123@app.example.com:8443/oauth/cb?token=t1&code=c2&access_token=a3&api_key=k4&secret=s5&auth=au6&keyword=playwright&page=2#access_token=frag7&section=top";
  const redacted = redactAuditUrl(raw, ["extra_sec"]);
  assert.ok(redacted.startsWith("https://user:***@app.example.com:8443/oauth/cb?"));
  assert.ok(redacted.includes("token=***"));
  assert.ok(redacted.includes("code=***"));
  assert.ok(redacted.includes("access_token=***"));
  assert.ok(redacted.includes("api_key=***"));
  assert.ok(redacted.includes("secret=***"));
  assert.ok(redacted.includes("auth=***"));
  assert.ok(redacted.includes("keyword=playwright"));
  assert.ok(redacted.includes("page=2"));
  assert.ok(!redacted.includes("pass123"));
  assert.ok(!redacted.includes("t1") && !redacted.includes("c2") && !redacted.includes("a3"));
  assert.ok(!redacted.includes("k4") && !redacted.includes("s5") && !redacted.includes("au6"));
  assert.ok(!redacted.includes("frag7"));

  // HashRouter 形态（#/path?token=...）首参也必须被脱敏
  const hashRouter = "https://app.example.com/#/oauth/callback?token=hash_tok_999&access_token=hash_acc_888&tab=profile";
  const redactedHashRouter = redactAuditUrl(hashRouter);
  assert.equal(redactedHashRouter, "https://app.example.com/#/oauth/callback?token=***&access_token=***&tab=profile");
  assert.equal(redactedHashRouter.includes("hash_tok_999"), false);
  assert.equal(redactedHashRouter.includes("hash_acc_888"), false);

  const hashBang = redactAuditUrl("https://app.example.com/#!/cb?secret=sec_123&page=1");
  assert.equal(hashBang, "https://app.example.com/#!/cb?secret=***&page=1");
});

test("resolveInside 封禁 var/cliproxyapi 与 BROWSER_PROFILES_ROOT", () => {
  assert.equal(resolveInside(REPO_ROOT, "var/cliproxyapi"), null);
  assert.equal(resolveInside(REPO_ROOT, "var/cliproxyapi/config.yaml"), null);
  assert.equal(resolveInside(REPO_ROOT, "var/browser-profiles"), null);
  assert.equal(resolveInside(REPO_ROOT, "var/browser-profiles/fish/Cookies"), null);

  const relProfiles = relative(REPO_ROOT, BROWSER_PROFILES_ROOT);
  if (relProfiles && !relProfiles.startsWith("..")) {
    assert.equal(resolveInside(REPO_ROOT, join(relProfiles, "fish", "Default")), null);
  }

  // 非敏感路径与相似前缀不误杀
  assert.notEqual(resolveInside(REPO_ROOT, "src/tools/fs-shared.ts"), null);
  assert.notEqual(resolveInside(REPO_ROOT, "var/chatlog/2026-12-08.jsonl"), null);
  assert.notEqual(resolveInside(REPO_ROOT, "var/cliproxyapi-backup/notes.txt"), null);
});
