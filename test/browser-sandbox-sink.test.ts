/**
 * `src/browser/sandbox-sink.ts` 单轨抓包落沙盒契约（计划 B Task 3）：
 *  - 默认整份写单文件 `browser/<runId>/step-NN.md`（markdown）/ `step-NN.txt`（snapshot），无 `-p1` 后缀，不受 15KB 分片限制；
 *  - 仅显式传入 `maxChunkBytes` 时按需切分 `step-NN-p1.<ext>`、`p2.<ext>`…，每片不超限且不劈开多字节中文，拼接后与清洗全文一致；
 *  - 双遍脱敏捕获零宽打断密钥；URL 敏感参数脱敏；`index.json` 的 `chunks` 记录每步实际文件；
 *  - 缺 sandboxClient 时优雅降级返回 `warning`，不抛错。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { SandboxClient } from "../src/sandbox/client.ts";
import type { SandboxWriteRequest } from "../src/sandbox/types.ts";
import { chatSandboxDirOf } from "../src/channel/chat-sandbox.ts";
import { isBlockedRepoPath } from "../src/tools/fs-shared.ts";
import { BROWSER_PROFILES_ROOT, REPO_ROOT } from "../src/paths.ts";
import {
  createBrowserSandboxSink,
  redactAuditUrl,
  sanitizeBrowserCaptureText,
  type BrowserStepCaptureMeta,
} from "../src/browser/sandbox-sink.ts";

function makeMemorySandboxClient(): { client: SandboxClient; files: Map<string, string> } {
  const files = new Map<string, string>();
  const client: SandboxClient = {
    async exec() {
      throw new Error("not used");
    },
    async read() {
      throw new Error("not used");
    },
    async write(req) {
      files.set(req.path, req.content);
      return { path: req.path, bytes: Buffer.byteLength(req.content, "utf8") };
    },
    async edit() {
      throw new Error("not used");
    },
    async grep() {
      throw new Error("not used");
    },
  };
  return { client, files };
}

const META: BrowserStepCaptureMeta = {
  action: "navigate",
  requestUrl: "https://example.com/search?token=secret-t1&q=test",
  finalUrl: "https://example.com/results?code=secret-c1&q=test",
  title: "搜索结果\u202E",
  status: 200,
};

test("≤15KB 单文件：markdown 落 step-NN.md、snapshot 落 step-NN.txt，无 -p1 后缀，头部 URL 已脱敏", async () => {
  const { client, files } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({
    runId: "run-sink-small",
    conversationId: "qq:group:2001",
    sandboxClient: client,
  });

  const md = await sink.saveStepCapture(
    1,
    { ...META, action: "read" },
    "# 标题\n\n第一段正文 COOKIE_SECRET_999 结束。",
    "markdown",
  );
  assert.deepEqual(md.files, ["browser/run-sink-small/step-01.md"]);
  assert.equal(md.warning, undefined);
  const mdText = files.get("browser/run-sink-small/step-01.md")!;
  assert.match(mdText, /^# Step 01 \(read\)/);
  assert.match(mdText, /requestUrl: https:\/\/example\.com\/search\?token=\*\*\*&q=test/);
  assert.match(mdText, /finalUrl: https:\/\/example\.com\/results\?code=\*\*\*&q=test/);
  assert.match(mdText, /\[Page Markdown\]/);
  assert.ok(mdText.includes("第一段正文"));
  assert.ok(!mdText.includes("\u202E"));

  const snap = await sink.saveStepCapture(
    2,
    { ...META, action: "snapshot" },
    '- heading "Example" [ref=e1]\n- link "详情" [ref=e5]',
    "snapshot",
  );
  assert.deepEqual(snap.files, ["browser/run-sink-small/step-02.txt"]);
  const snapText = files.get("browser/run-sink-small/step-02.txt")!;
  assert.match(snapText, /^# Step 02 \(snapshot\)/);
  assert.match(snapText, /\[ARIA Snapshot\]/);
  assert.ok(snapText.includes('[ref=e5]'));

  // 缺省 contentKind 视为 snapshot
  const dflt = await sink.saveStepCapture(3, { action: "click" }, "- button \"更多\" [ref=e12]");
  assert.deepEqual(dflt.files, ["browser/run-sink-small/step-03.txt"]);

  // 无内容也写头部（保留动作与 URL 审计）
  const empty = await sink.saveStepCapture(4, { action: "tabs", finalUrl: "https://example.com/tabs" }, undefined, "snapshot");
  assert.deepEqual(empty.files, ["browser/run-sink-small/step-04.txt"]);
  assert.match(files.get("browser/run-sink-small/step-04.txt")!, /^# Step 04 \(tabs\)\nfinalUrl: https:\/\/example\.com\/tabs$/);

  const index = await sink.saveIndex({
    runId: "run-sink-small",
    task: "任务",
    persona: "fish",
    steps: [{ step: 1, action: "read" }, { step: 2, action: "snapshot" }, { step: 4, action: "tabs" }],
    summary: "完成",
    aborted: false,
  });
  assert.equal(index.indexFile, "browser/run-sink-small/index.json");
  const indexObj = JSON.parse(files.get("browser/run-sink-small/index.json")!) as {
    steps: Array<{ step: number; chunks: string[] }>;
  };
  assert.deepEqual(indexObj.steps.map((s) => s.chunks), [
    ["browser/run-sink-small/step-01.md"],
    ["browser/run-sink-small/step-02.txt"],
    ["browser/run-sink-small/step-04.txt"],
  ]);
});

test("显式 maxChunkBytes=15000 时按需分片：-p1/-p2… 每片 ≤15KB 且不劈开多字节中文，拼接后与清洗全文一致", async () => {
  const { client, files } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({
    runId: "run-sink-big",
    conversationId: "qq:group:2002",
    sandboxClient: client,
    maxChunkBytes: 15_000,
  });

  // 每行 120 个中文字符（360 字节），共 150 行 ≈ 54KB → 至少 4 片
  const lines = Array.from({ length: 150 }, (_, i) => `第 ${i} 行：${"中文长文本说明内容用来测试分片边界不劈开多字节".repeat(4)}`);
  const res = await sink.saveStepCapture(7, { action: "read" }, lines.join("\n"), "markdown");
  assert.equal(res.warning, undefined);
  assert.ok(res.files.length >= 3, `应分多片，实际 ${res.files.length}`);
  assert.equal(res.files[0], "browser/run-sink-big/step-07-p1.md");
  assert.equal(res.files[1], "browser/run-sink-big/step-07-p2.md");
  assert.equal(res.files[res.files.length - 1], `browser/run-sink-big/step-07-p${res.files.length}.md`);

  for (const path of res.files) {
    const content = files.get(path)!;
    assert.ok(Buffer.byteLength(content, "utf8") <= 15_000, `${path} 超过 15KB`);
    // 不劈开多字节：按码点遍历无 U+FFFD，且 round-trip 一致
    assert.equal(content.includes("\uFFFD"), false, `${path} 含替换字符`);
    assert.equal(Buffer.from(content, "utf8").toString("utf8"), content);
  }

  // 首片含头部，正文按行拼接后完整无丢失
  const first = files.get(res.files[0]!)!;
  assert.match(first, /^# Step 07 \(read\)/);
  const joined = res.files.map((p) => files.get(p)!).join("\n");
  assert.ok(joined.includes(lines[0]!));
  assert.ok(joined.includes(lines[149]!));
  for (const line of lines) {
    assert.ok(joined.includes(line), "分片不得丢失任何一行");
  }

  // 单行超过 15KB：按码点切分且不劈开多字节
  const hugeLine = "汉".repeat(20_000);
  const single = await sink.saveStepCapture(8, { action: "read" }, hugeLine, "markdown");
  assert.ok(single.files.length >= 2);
  for (const path of single.files) {
    const content = files.get(path)!;
    assert.ok(Buffer.byteLength(content, "utf8") <= 15_000);
    assert.equal(content.includes("\uFFFD"), false);
  }
  assert.equal(single.files.map((p) => files.get(p)!).join("").includes("汉".repeat(100)), true);
});

test("默认不分片：>15KB 抓包整份落单文件 step-NN.md，非法 maxChunkBytes 视为未传", async () => {
  const { client, files } = makeMemorySandboxClient();
  const lines = Array.from({ length: 150 }, (_, i) => `第 ${i} 行：${"中文长文本说明内容用来测试分片边界不劈开多字节".repeat(4)}`);
  for (const [runId, maxChunkBytes] of [["run-sink-whole", undefined], ["run-sink-zero", 0], ["run-sink-neg", -1]] as const) {
    const sink = createBrowserSandboxSink({
      runId,
      conversationId: "qq:group:2002",
      sandboxClient: client,
      ...(maxChunkBytes !== undefined ? { maxChunkBytes } : {}),
    });
    const res = await sink.saveStepCapture(7, { action: "read" }, lines.join("\n"), "markdown");
    assert.equal(res.warning, undefined);
    assert.deepEqual(res.files, [`browser/${runId}/step-07.md`], "整份落单文件，无 -p1 后缀");
    assert.ok(Buffer.byteLength(files.get(res.files[0]!)!, "utf8") > 15_000, "用例本身应超过 15KB");
    for (const line of lines) {
      assert.ok(files.get(res.files[0]!)!.includes(line), "整份写入不得丢失任何一行");
    }
  }
});

test("双遍脱敏：零宽打断的密钥在第二遍被抹掉，URL 敏感参数脱敏，index.json chunks 记录分片", async () => {
  const { client, files } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({
    runId: "run-sink-redact",
    conversationId: "qq:group:2003",
    sandboxClient: client,
    extraSecrets: ["COOKIE_SECRET_999"],
  });

  const snapshot = Array.from({ length: 180 }, (_, i) =>
    i === 10
      ? `  - button "提交 sk-\u200BSECRET888888" [ref=e12]`
      : i === 11
        ? `  - link "登录态 COOKIE_SECRET_999" [ref=e${i + 20}]`
        : `  - link "条目 ${i} 中文长文本说明内容用来测试截断边界" [ref=e${i + 20}]`,
  ).join("\n");

  const res = await sink.saveStepCapture(
    1,
    { ...META, requestUrl: "https://user:pw@example.com/search?token=secret-t1&q=test" },
    snapshot,
    "snapshot",
  );
  assert.deepEqual(res.files, ["browser/run-sink-redact/step-01.txt"], "默认整份落单文件");
  const all = res.files.map((p) => files.get(p)!).join("\n");
  assert.ok(!all.includes("SECRET888888"), "零宽打断的 sk- 密钥必须被第二遍脱敏");
  assert.ok(!all.includes("COOKIE_SECRET_999"));
  assert.ok(!all.includes("\u200B"));
  assert.ok(!all.includes("pw@example.com"), "userinfo 密码必须脱敏");
  assert.ok(all.includes("条目 179 中文长文本说明内容用来测试截断边界"));

  const index = await sink.saveIndex({
    runId: "run-sink-redact",
    task: "任务 COOKIE_SECRET_999",
    persona: "fish",
    steps: [
      {
        step: 1,
        action: "navigate",
        params: { url: "https://example.com/search?token=secret-t1&q=test" },
        finalUrl: "https://example.com/results?code=secret-c1",
      },
    ],
    summary: "完成",
    aborted: false,
  });
  assert.equal(index.indexFile, "browser/run-sink-redact/index.json");
  const indexObj = JSON.parse(files.get("browser/run-sink-redact/index.json")!) as {
    task: string;
    steps: Array<{ params?: { url?: string }; finalUrl?: string; chunks: string[] }>;
  };
  assert.ok(!indexObj.task.includes("COOKIE_SECRET_999"));
  assert.equal(indexObj.steps[0]!.params?.url, "https://example.com/search?token=***&q=test");
  assert.equal(indexObj.steps[0]!.finalUrl, "https://example.com/results?code=***");
  assert.deepEqual(indexObj.steps[0]!.chunks, res.files);
});

test("缺 sandboxClient：saveStepCapture / saveIndex 返回 warning 且不抛错", async () => {
  const sink = createBrowserSandboxSink({ runId: "run-sink-none", conversationId: "qq:group:2004" });
  const step = await sink.saveStepCapture(1, { action: "navigate" }, "- text \"x\"", "snapshot");
  assert.deepEqual(step.files, []);
  assert.match(step.warning ?? "", /sandbox_unavailable/);

  const index = await sink.saveIndex({
    runId: "run-sink-none",
    task: "t",
    persona: "fish",
    steps: [],
    summary: "",
    aborted: true,
  });
  assert.equal(index.indexFile, undefined);
  assert.match(index.warning ?? "", /sandbox_unavailable/);

  // 写入失败：返回 warning，已写文件照常返回，不抛错
  const failing: SandboxClient = {
    ...makeMemorySandboxClient().client,
    async write() {
      throw new Error("disk full COOKIE_SECRET_999");
    },
  };
  const sink2 = createBrowserSandboxSink({
    runId: "run-sink-fail",
    conversationId: "qq:group:2005",
    sandboxClient: failing,
    extraSecrets: ["COOKIE_SECRET_999"],
  });
  const failed = await sink2.saveStepCapture(1, { action: "navigate" }, "- text \"x\"", "snapshot");
  assert.deepEqual(failed.files, []);
  assert.match(failed.warning ?? "", /sandbox_write_failed/);
  assert.ok(!failed.warning!.includes("COOKIE_SECRET_999"), "warning 文案必须脱敏");
});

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

test("saveStepCapture 经 HTTP 兜底写 scopeDir，保留换行整份单文件写入与生成 index.json", async () => {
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
  };

  const convId = "qq:group:123456";
  const expectedScopeDir = chatSandboxDirOf(convId);
  const sink = createBrowserSandboxSink({
    runId: "run-abc12345",
    conversationId: convId,
    sandboxClient: fakeClient,
    extraSecrets: ["TOP_SECRET_COOKIE"],
  });

  // 构造 > 15KB 多行 ARIA + 多字节 UTF-8 innerText（默认不再分片）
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
    `${snapLines}\n${textLines}`,
    "snapshot",
    ac.signal,
  );

  assert.equal(res.warning, undefined);
  assert.deepEqual(res.files, ["browser/run-abc12345/step-01.txt"], ">15KB 抓包默认整份落单文件");

  for (const w of writes) {
    assert.equal(w.req.scopeDir, expectedScopeDir);
    assert.equal(w.signal, ac.signal);
    assert.ok(w.req.path !== "browser/run-abc12345/step-01.txt" || w.req.content.includes("\n"), "保留换行");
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
  assert.equal(indexWrite.req.scopeDir, expectedScopeDir);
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
  };

  const sink = createBrowserSandboxSink({
    runId: "run-utf8-1",
    conversationId: "qq:group:2006",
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

test("isBlockedRepoPath 封禁 var/cliproxyapi 与 BROWSER_PROFILES_ROOT（旧宿主 fs 工具已退役，封禁基线不变）", () => {
  assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, "var/cliproxyapi")), true);
  assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, "var/cliproxyapi/config.yaml")), true);
  assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, "var/browser-profiles")), true);
  assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, "var/browser-profiles/fish/Cookies")), true);

  const relProfiles = relative(REPO_ROOT, BROWSER_PROFILES_ROOT);
  if (relProfiles && !relProfiles.startsWith("..")) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, relProfiles, "fish", "Default")), true);
  }

  // 非敏感路径与相似前缀不误杀
  assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, "src/tools/fs-shared.ts")), false);
  assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, "var/chatlog/2026-12-08.jsonl")), false);
  assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, "var/cliproxyapi-backup/notes.txt")), false);
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("sandboxDir 本地直写：step-NN.{txt,md,png} 与 index.json，拒软链与假 PNG", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "yg-bsink-disk-"));
  const sandboxDir = join(base, "qq_group_42");
  const outside = join(base, "outside");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(sandboxDir, { recursive: true });
  mkdirSync(outside, { recursive: true });

  const sink = createBrowserSandboxSink({
    runId: "run-disk-01",
    conversationId: "conv-42",
    sandboxDir,
  });

  const md = await sink.saveStepCapture(1, { action: "read", finalUrl: "https://example.com/" }, "# Title", "markdown");
  assert.deepEqual(md.files, ["browser/run-disk-01/step-01.md"]);
  assert.equal(md.warning, undefined);
  assert.ok(existsSync(join(sandboxDir, "browser/run-disk-01/step-01.md")));

  const txt = await sink.saveStepCapture(2, { action: "snapshot" }, "- text \"hi\"", "snapshot");
  assert.deepEqual(txt.files, ["browser/run-disk-01/step-02.txt"]);

  const shot = await sink.saveScreenshot(3, { action: "screenshot", finalUrl: "https://example.com/" }, TINY_PNG);
  assert.equal(shot.warning, undefined);
  assert.deepEqual(shot.files, ["browser/run-disk-01/step-03.png"]);
  assert.ok(readFileSync(join(sandboxDir, "browser/run-disk-01/step-03.png")).equals(TINY_PNG));

  // 假 PNG 被拒不落盘
  const badShot = await sink.saveScreenshot(4, { action: "screenshot" }, Buffer.from("not-a-png"));
  assert.deepEqual(badShot.files, []);
  assert.match(badShot.warning ?? "", /PNG|magic|魔数|invalid/i);
  assert.equal(existsSync(join(sandboxDir, "browser/run-disk-01/step-04.png")), false);

  const idx = await sink.saveIndex({
    runId: "run-disk-01",
    task: "截图测试",
    persona: "默认",
    steps: [
      { step: 1, action: "read" },
      { step: 2, action: "snapshot" },
      { step: 3, action: "screenshot" },
    ],
    summary: "done",
    aborted: false,
  });
  assert.equal(idx.indexFile, "browser/run-disk-01/index.json");
  const idxJson = JSON.parse(readFileSync(join(sandboxDir, "browser/run-disk-01/index.json"), "utf8")) as {
    steps: Array<{ step: number; chunks: string[] }>;
  };
  assert.deepEqual(idxJson.steps[2]?.chunks, ["browser/run-disk-01/step-03.png"]);

  // 软链目录被拒
  const symRoot = join(base, "qq_group_sym");
  mkdirSync(join(symRoot, "browser"), { recursive: true });
  symlinkSync(outside, join(symRoot, "browser", "run-sym"));
  const symSink = createBrowserSandboxSink({
    runId: "run-sym",
    conversationId: "conv-sym",
    sandboxDir: symRoot,
  });
  const symRes = await symSink.saveScreenshot(1, { action: "screenshot" }, TINY_PNG);
  assert.deepEqual(symRes.files, []);
  assert.match(symRes.warning ?? "", /symlink|软链|link|outside/i);
});
