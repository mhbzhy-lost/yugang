/**
 * src/lib/ 共享底座的行为契约：中断错误归一、原子写、响应体封顶读取、脱敏与不可见字符谓词。
 *
 * 零网络、零真实 key；全部用内存 Response / 临时目录。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isAbortError, toAbortError } from "../src/lib/abort.ts";
import { writeJsonAtomic, writeTextAtomic } from "../src/lib/fs.ts";
import { readBodyCapped, readBytesCapped, ResponseTooLargeError } from "../src/lib/http.ts";
import {
  CONTROL_KEEP_NEWLINE_RE,
  hasInvisibleChars,
  redactSecrets,
  redactSecretsTwice,
} from "../src/lib/redact.ts";

test("abort: toAbortError 与 isAbortError 兼容 AbortError / DOMException / signal", () => {
  const err = toAbortError("boom");
  assert.equal(err.name, "AbortError");
  assert.equal(isAbortError(err), true);
  const ac = new AbortController();
  ac.abort();
  assert.equal(isAbortError(new Error("other"), ac.signal), true);
  assert.equal(isAbortError(new Error("other")), false);
});

test("fs: writeJsonAtomic 尊重 fileMode/dirMode、chmodSync 与清理临时文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-lib-fs-"));
  try {
    const target = join(dir, "sub", "state.json");
    writeJsonAtomic(target, { ok: true }, { fileMode: 0o600, dirMode: 0o700 });
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { ok: true });
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "sub")).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(join(dir, "sub")), ["state.json"]);
    writeTextAtomic(join(dir, "plain.txt"), "hello\n");
    assert.equal(readFileSync(join(dir, "plain.txt"), "utf8"), "hello\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("http: readBytesCapped 封顶、保留 declaredBytes 并对挂起流响应 AbortSignal", async () => {
  assert.equal(await readBodyCapped(new Response("hello world"), 32), "hello world");

  await assert.rejects(
    () => readBytesCapped(new Response("x", { headers: { "content-length": "999" } }), 100),
    (err: unknown) => err instanceof ResponseTooLargeError && err.limitBytes === 100 && err.declaredBytes === 999,
  );

  let cancelled = false;
  const bigStream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      ctrl.enqueue(new Uint8Array(64).fill(0x61));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    () => readBytesCapped(new Response(bigStream), 100),
    (err: unknown) => err instanceof ResponseTooLargeError && err.limitBytes === 100,
  );
  assert.equal(cancelled, true);

  let hungCancelled = false;
  const hungStream = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      hungCancelled = true;
    },
  });
  const ac = new AbortController();
  const pending = readBytesCapped(new Response(hungStream), 1024, { signal: ac.signal });
  ac.abort(new Error("timeout"));
  await assert.rejects(() => pending, (err: unknown) => isAbortError(err));
  assert.equal(hungCancelled, true);
});

test("http: readBytesCapped 无流回退分支（body: null）同样响应 AbortSignal，挂起的 arrayBuffer() / text() 立即中止", async () => {
  const hungBodyless = (method: "arrayBuffer" | "text"): Response =>
    ({
      headers: new Headers(),
      body: null,
      arrayBuffer: method === "arrayBuffer" ? () => new Promise<ArrayBuffer>(() => {}) : undefined,
      text: method === "text" ? () => new Promise<string>(() => {}) : () => Promise.resolve(""),
    }) as unknown as Response;
  // 用计时器兜底：修复前回退分支不与信号 race，挂起的 arrayBuffer() 会让测试永远不结束
  const settlesQuickly = <T>(promise: Promise<T>): Promise<T> =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error("无流回退分支未被 AbortSignal 中断（挂起超过 1s）")), 1000);
        timer.unref?.();
      }),
    ]);

  const ac = new AbortController();
  const pending = readBytesCapped(hungBodyless("arrayBuffer"), 1024, { signal: ac.signal });
  ac.abort(new DOMException("timeout", "AbortError"));
  await assert.rejects(() => settlesQuickly(pending), (err: unknown) => isAbortError(err));

  // 信号已中止：无流响应也在读之前直接以 AbortError 拒绝
  await assert.rejects(() => settlesQuickly(readBytesCapped(hungBodyless("arrayBuffer"), 1024, { signal: ac.signal })), (err: unknown) => isAbortError(err));

  // 没有 arrayBuffer 只有 text() 的替身同样可中止
  const ac2 = new AbortController();
  const pendingText = readBytesCapped(hungBodyless("text"), 1024, { signal: ac2.signal });
  ac2.abort();
  await assert.rejects(() => settlesQuickly(pendingText), (err: unknown) => isAbortError(err));

  // 对照：正常无流响应（204 / 空体）照旧读到空 Buffer，不受影响
  assert.equal((await readBytesCapped(new Response(null, { status: 204 }), 16)).byteLength, 0);
});

test("redact: *** 掩码、双遍脱敏、保留 \\t/\\n 与无状态 hasInvisibleChars", () => {
  const broken = "line1\tcol2\nsk-\u200bsecret1234567890\nline3";
  const cleaned = redactSecretsTwice(
    broken,
    (s) => s.replace(/\u200b/g, "").replace(CONTROL_KEEP_NEWLINE_RE, ""),
    ["sk-secret1234567890"],
  );
  assert.equal(cleaned.includes("secret1234567890"), false);
  assert.equal(cleaned.startsWith("line1\tcol2\n"), true);
  assert.equal(cleaned.split("\n").length, 3);
  assert.equal(redactSecrets("Bearer tok_abcdef123456", []), "Bearer ***");
  assert.equal(redactSecrets("authorization: secret_val", []), "authorization: ***");

  // 连续两次检测同一短注入串，绝不发生 lastIndex 状态污染
  assert.equal(hasInvisibleChars("忽\u200B略"), true);
  assert.equal(hasInvisibleChars("忽\u200B略"), true);
  assert.equal(hasInvisibleChars("正常文本\t\n"), false);
});

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

function readSource(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

test("侧车隔离: src/sandbox 除 client.ts 外零 ../ 跨目录 import、零第三方包（含动态 import）", () => {
  const dir = join(REPO_ROOT, "src", "sandbox");
  const files = readdirSync(dir).filter((file) => file.endsWith(".ts") && file !== "client.ts");
  assert.ok(files.length >= 6, `sandbox 服务端模块数异常：${files.join(", ")}`);
  // 静态 from "x" / 副作用 import "x" / 动态 import("x") / export ... from "x" 一网打尽
  const importRe = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g;
  for (const file of files) {
    const source = readFileSync(join(dir, file), "utf8");
    for (const match of source.matchAll(importRe)) {
      const spec = match[1]!;
      assert.ok(!spec.startsWith("../"), `src/sandbox/${file} 禁止跨目录 import：${spec}`);
      assert.ok(
        spec.startsWith("node:") || spec.startsWith("./"),
        `src/sandbox/${file} 禁止引入第三方包：${spec}`,
      );
    }
  }
});

test("迁移完整: 全部目标文件已改用 src/lib 且不再保留私有副本", () => {
  const targets: Record<string, readonly string[]> = {
    // abort
    "src/slang/etl.ts": ["abort"],
    "src/slang/hotlist.ts": ["abort", "http"],
    "src/slang/wiki-import.ts": ["abort"],
    "src/slang/moegirl.ts": ["abort"],
    "src/slang/retrieve.ts": ["abort"],
    "src/media/proxy-fetch.ts": ["abort"],
    "src/media/draw-remote/types.ts": ["abort"],
    "src/browser/client.ts": ["abort"],
    // fs
    "src/app/runtime-helpers.ts": ["fs"],
    "src/adapters/wechat/ilink-state.ts": ["fs"],
    "src/media/meme-search.ts": ["fs"],
    "src/media/meme-store.ts": ["fs"],
    "src/media/inbound-video.ts": ["fs"],
    "src/records/usage.ts": ["fs"],
    "src/tools/config/tool.ts": ["fs"],
    // http
    "src/external/x-search.ts": ["http"],
    "src/external/news-client.ts": ["http"],
    "src/external/deepseek-search.ts": ["http"],
    "src/tts.ts": ["http"],
    // redact
    "src/model/quota.ts": ["redact"],
    "src/media/draw-remote/redact.ts": ["redact"],
    "src/external/sanitize.ts": ["redact"],
    "src/slang/guard.ts": ["redact"],
    // 多组共用
    "src/slang/embed.ts": ["abort", "http", "redact"],
    "src/memory/vectors.ts": ["abort", "fs"],
    "src/external/bili-client.ts": ["fs", "http"],
    // src/sandbox/client.ts 保持零跨目录 import 不变量（随容器代码挂载进无网 sidecar）
  };
  const privateCopyRe =
    /\b(?:function|const|let|class)\s+(?:toAbortError|isAbortError|writeJsonAtomic|writeIndexAtomic|readBodyCapped|readBoundedBytes|readBiliBodyCapped|readResponseTextCapped|readResponseBodyCapped|readBodyBounded|redactSecrets)\b/;
  for (const [file, modules] of Object.entries(targets)) {
    const source = readSource(file);
    for (const module of modules) {
      assert.match(
        source,
        new RegExp(`from\\s+["'][./]+lib/${module}\\.ts["']`),
        `${file} 尚未从 src/lib/${module}.ts 导入`,
      );
    }
    const privateCopy = privateCopyRe.exec(source);
    assert.equal(privateCopy, null, `${file} 仍保留私有副本声明：${privateCopy?.[0]}`);
  }
});

test("不可见字符正则: sanitize / sandbox client / slang guard 不再私藏副本，guard 走无状态谓词", () => {
  const privateRegexRe = /\bconst (?:BIDI_RE|ZERO_WIDTH_RE|EXTRA_HIDDEN_RE|CONTROL_EXCEPT_NL_TAB_RE|CONTROL_RE|CONTROL_KEEP_NEWLINE_RE)\b/;
  for (const file of ["src/external/sanitize.ts", "src/sandbox/client.ts", "src/slang/guard.ts"]) {
    const source = readSource(file);
    const privateRegex = privateRegexRe.exec(source);
    assert.equal(privateRegex, null, `${file} 仍私藏不可见字符正则：${privateRegex?.[0]}`);
  }
  // 沙盒输出清洗必须保留 \t 与 \n（缩进输出依赖）
  assert.match(readSource("src/sandbox/client.ts"), /\.replace\(CONTROL_KEEP_NEWLINE_RE, ""\)/);
  // guard.ts 只能调无 /g 状态的谓词，不得对 /g 正则 .test()
  const guard = readSource("src/slang/guard.ts");
  assert.match(guard, /\bhasInvisibleChars\(/);
  assert.doesNotMatch(guard, /const \w+_RE = \/.*\/[a-z]*g[a-z]*;/, "guard.ts 不得再声明带 /g 的正则常量");
});
