/**
 * Worker `send_file` 工具：沙盒产物直发当前会话（< 6 MiB 合法图片走媒体，其余一律走文件）。
 * 覆盖：Schema 单源、路径围栏、禁区、软链、空文件、超限、非法展示名、分流边界、幂等去重、画图跳过与单轮上限。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentToolSpecs, loadDefaultMessages } from "../src/prompt/index.ts";
import { AGENTS_ROOT } from "../src/paths.ts";
import {
  WORKER_MEDIA_THRESHOLD_BYTES,
  WORKER_SEND_FILE_MAX,
  classifyWorkerFile,
  createWorkerSendFileTool,
  type WorkerArtifactDelivery,
} from "../src/worker/send-file.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const workerSpecs = loadAgentToolSpecs(AGENTS_ROOT, "pi-worker/tools.json");
const messages: Record<string, string> = { ...loadDefaultMessages() };
const ctx = { signal: new AbortController().signal, step: 1 };

function makeSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "yg-send-file-"));
  mkdirSync(join(dir, "gen"), { recursive: true });
  return dir;
}

function pngOfSize(size: number): Buffer {
  const buf = Buffer.alloc(size);
  TINY_PNG.copy(buf, 0, 0, Math.min(TINY_PNG.length, size));
  return buf;
}

function makeTool(
  dir: string,
  overrides: Partial<Parameters<typeof createWorkerSendFileTool>[0]> = {},
): { tool: ReturnType<typeof createWorkerSendFileTool>; deliveries: WorkerArtifactDelivery[]; deliveredMediaPaths: Set<string>; deliveredFilePaths: Set<string> } {
  const deliveries: WorkerArtifactDelivery[] = [];
  const deliveredMediaPaths = new Set<string>();
  const deliveredFilePaths = new Set<string>();
  const tool = createWorkerSendFileTool({
    jobId: "job-1",
    sandboxDir: dir,
    specs: workerSpecs,
    messages,
    deliver: (item) => {
      deliveries.push(item);
    },
    deliveredMediaPaths,
    deliveredFilePaths,
    ...overrides,
  });
  return { tool, deliveries, deliveredMediaPaths, deliveredFilePaths };
}

test("send_file：默认常量与 agents/worker/tools.json Schema 逐字单源", () => {
  assert.equal(WORKER_MEDIA_THRESHOLD_BYTES, 6 * 1024 * 1024);
  assert.equal(WORKER_SEND_FILE_MAX, 20);
  const spec = workerSpecs.find((t) => t.name === "send_file");
  assert.ok(spec, "agents/worker/tools.json 缺 send_file");
  const dir = makeSandbox();
  try {
    const { tool } = makeTool(dir);
    assert.equal(tool.name, "send_file");
    assert.equal(tool.description, spec.description);
    assert.deepEqual(tool.parameters, spec.parameters);
    const props = spec.parameters.properties as Record<string, unknown>;
    assert.deepEqual(Object.keys(props).sort(), ["name", "path"]);
    assert.deepEqual(spec.parameters.required, ["path"]);
    assert.equal(spec.parameters.additionalProperties, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("send_file 文案：全部 key 落在 prompt/messages/subagents.jsonc", () => {
  for (const key of [
    "worker_send_file_sent_media",
    "worker_send_file_sent_file",
    "worker_send_file_dup",
    "worker_send_file_already_drawn",
    "worker_send_file_limit",
    "worker_send_file_err_bad_path",
    "worker_send_file_err_forbidden_dir",
    "worker_send_file_err_outside",
    "worker_send_file_err_missing",
    "worker_send_file_err_empty",
    "worker_send_file_err_too_large",
    "worker_send_file_err_bad_name",
    "worker_send_file_err_send_failed",
  ]) {
    assert.ok(typeof messages[key] === "string" && messages[key].length > 0, `缺文案 ${key}`);
  }
});

test("classifyWorkerFile：< 阈值合法图片走 media，=== 阈值整与伪图降级 file", () => {
  const dir = makeSandbox();
  try {
    writeFileSync(join(dir, "gen", "small.png"), pngOfSize(WORKER_MEDIA_THRESHOLD_BYTES - 1));
    writeFileSync(join(dir, "gen", "exact.png"), pngOfSize(WORKER_MEDIA_THRESHOLD_BYTES));
    writeFileSync(join(dir, "gen", "fake.png"), Buffer.from("not an image at all, plain text"));
    const small = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/small.png" });
    assert.equal(small.ok, true);
    assert.equal(small.ok && small.mode, "media");
    const exact = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/exact.png" });
    assert.equal(exact.ok && exact.mode, "file");
    const fake = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/fake.png" });
    assert.equal(fake.ok && fake.mode, "file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyWorkerFile：视频 / 代码 / 文档 / 压缩包 / 无后缀一律 file 且接受自定义 name 与前导 ./", () => {
  const dir = makeSandbox();
  try {
    writeFileSync(join(dir, "gen", "clip.mp4"), Buffer.from("fake mp4 bytes"));
    writeFileSync(join(dir, "gen", "script.py"), Buffer.from("print(1)\n"));
    writeFileSync(join(dir, "gen", "doc.pdf"), Buffer.from("%PDF-1.7 fake"));
    writeFileSync(join(dir, "gen", "pack.zip"), Buffer.from("PK\u0003\u0004fake"));
    writeFileSync(join(dir, "gen", "noext"), Buffer.from("plain blob"));
    for (const relPath of ["gen/clip.mp4", "gen/script.py", "gen/doc.pdf", "gen/pack.zip", "gen/noext"]) {
      const res = classifyWorkerFile({ sandboxDir: dir, relPath });
      assert.equal(res.ok, true, `${relPath} 应可发送`);
      assert.equal(res.ok && res.mode, "file", `${relPath} 应按文件发`);
    }
    const named = classifyWorkerFile({ sandboxDir: dir, relPath: "./gen/script.py", displayName: "分析脚本.py" });
    assert.equal(named.ok, true);
    assert.equal(named.ok && named.relPath, "gen/script.py");
    assert.equal(named.ok && named.fileName, "分析脚本.py");
    const defaulted = classifyWorkerFile({ sandboxDir: dir, relPath: "./gen/clip.mp4" });
    assert.equal(defaulted.ok && defaulted.fileName, "clip.mp4");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyWorkerFile：禁区 / 越界 / 软链 / 空文件 / 超限 / 非法展示名一律拒绝", () => {
  const dir = makeSandbox();
  const outside = mkdtempSync(join(tmpdir(), "yg-send-file-out-"));
  try {
    for (const seg of ["browser", "meme-inbox", "memes", "personas"]) {
      mkdirSync(join(dir, seg), { recursive: true });
      writeFileSync(join(dir, seg, "x.png"), TINY_PNG);
      const res = classifyWorkerFile({ sandboxDir: dir, relPath: `${seg}/x.png` });
      assert.equal(res.ok, false);
      assert.equal(!res.ok && res.reason, "forbidden_dir", `${seg} 应为禁区`);
    }
    const upper = classifyWorkerFile({ sandboxDir: dir, relPath: "Browser/x.png" });
    assert.equal(!upper.ok && upper.reason, "forbidden_dir");

    writeFileSync(join(outside, "secret.png"), TINY_PNG);
    symlinkSync(join(outside, "secret.png"), join(dir, "gen", "link.png"));
    const linked = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/link.png" });
    assert.equal(!linked.ok && linked.reason, "outside");

    const absolute = classifyWorkerFile({ sandboxDir: dir, relPath: join(outside, "secret.png") });
    assert.equal(!absolute.ok && absolute.reason, "bad_path");
    const traversal = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/../../etc/passwd" });
    assert.equal(!traversal.ok && traversal.reason, "bad_path");

    const missing = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/nope.png" });
    assert.equal(!missing.ok && missing.reason, "missing");

    writeFileSync(join(dir, "gen", "empty.bin"), Buffer.alloc(0));
    const empty = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/empty.bin" });
    assert.equal(!empty.ok && empty.reason, "empty");

    writeFileSync(join(dir, "gen", "big.bin"), Buffer.alloc(4096, 1));
    const tooLarge = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/big.bin", maxFileBytes: 1024 });
    assert.equal(!tooLarge.ok && tooLarge.reason, "too_large");

    for (const badName of ["a/b.png", "..", "..evil", "a\nb.png", "x".repeat(121)]) {
      const res = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/small-missing.png", displayName: badName });
      if (res.ok) assert.fail(`展示名 ${JSON.stringify(badName)} 应被拒`);
    }
    writeFileSync(join(dir, "gen", "ok.png"), TINY_PNG);
    for (const badName of ["a/b.png", "..", "..evil", "a\nb.png", "x".repeat(121)]) {
      const res = classifyWorkerFile({ sandboxDir: dir, relPath: "gen/ok.png", displayName: badName });
      assert.equal(!res.ok && res.reason, "bad_name", `展示名 ${JSON.stringify(badName)} 应被拒`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("send_file 工具：媒体 / 文件分流交付、幂等去重、画图跳过与单轮上限", async () => {
  const dir = makeSandbox();
  try {
    writeFileSync(join(dir, "gen", "a.png"), TINY_PNG);
    writeFileSync(join(dir, "gen", "b.mp4"), Buffer.from("fake mp4"));
    writeFileSync(join(dir, "gen", "drawn.png"), TINY_PNG);
    const { tool, deliveries, deliveredMediaPaths, deliveredFilePaths } = makeTool(dir, {
      drawDeliveredPaths: new Set(["gen/drawn.png"]),
    });

    const media = await tool.execute({ path: "./gen/a.png" }, ctx);
    assert.equal(media.isError, undefined);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0]?.mode, "media");
    assert.equal(deliveries[0]?.relPath, "gen/a.png");
    assert.equal(deliveries[0]?.fileName, "a.png");
    assert.ok(deliveries[0]?.key.includes("job-1"));
    assert.ok(deliveredMediaPaths.has("gen/a.png"));

    const dup = await tool.execute({ path: "gen/a.png" }, ctx);
    assert.equal(dup.isError, undefined);
    assert.equal(deliveries.length, 1, "重复路径不得二次交付");

    const file = await tool.execute({ path: "gen/b.mp4", name: "成片.mp4" }, ctx);
    assert.equal(file.isError, undefined);
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[1]?.mode, "file");
    assert.equal(deliveries[1]?.fileName, "成片.mp4");
    assert.ok(deliveredFilePaths.has("gen/b.mp4"));

    const drawn = await tool.execute({ path: "gen/drawn.png" }, ctx);
    assert.equal(drawn.isError, undefined);
    assert.equal(deliveries.length, 2, "画图已直发的路径不得重复发送");

    for (let i = 0; i < WORKER_SEND_FILE_MAX - 2; i += 1) {
      writeFileSync(join(dir, "gen", `extra-${i}.bin`), Buffer.from(`blob-${i}`));
      const res = await tool.execute({ path: `gen/extra-${i}.bin` }, ctx);
      assert.equal(res.isError, undefined);
    }
    assert.equal(deliveries.length, WORKER_SEND_FILE_MAX);
    writeFileSync(join(dir, "gen", "overflow.bin"), Buffer.from("overflow"));
    const limited = await tool.execute({ path: "gen/overflow.bin" }, ctx);
    assert.equal(limited.isError, true);
    assert.equal(deliveries.length, WORKER_SEND_FILE_MAX, "超过单轮上限的文件必须被拦截");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("send_file 工具：拒绝路径零交付，下游 deliver 抛错回 isError", async () => {
  const dir = makeSandbox();
  try {
    mkdirSync(join(dir, "browser"), { recursive: true });
    writeFileSync(join(dir, "browser", "shot.png"), TINY_PNG);
    writeFileSync(join(dir, "gen", "a.png"), TINY_PNG);
    const { tool, deliveries } = makeTool(dir);

    for (const args of [{}, { path: 42 }, { path: "/etc/passwd" }, { path: "gen/../../etc/passwd" }, { path: "browser/shot.png" }, { path: "gen/nope.png" }, { path: "gen/a.png", name: "a/b.png" }]) {
      const res = await tool.execute(args as Record<string, unknown>, ctx);
      assert.equal(res.isError, true, `${JSON.stringify(args)} 应被拒`);
    }
    assert.equal(deliveries.length, 0);

    const failing = makeTool(dir, {
      deliver: () => {
        throw new Error("outbox down");
      },
    });
    const res = await failing.tool.execute({ path: "gen/a.png" }, ctx);
    assert.equal(res.isError, true);
    assert.ok(res.text && res.text.length > 0);
    assert.equal(failing.deliveries.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
