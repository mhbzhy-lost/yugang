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
