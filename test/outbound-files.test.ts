/**
 * 共享 EH 出站文件围栏（src/subagents/eh/outbound-files.ts，/eh 与 dispatch_research(mode="eh") 共用）契约：
 *  - `stripSandboxPrefix` 剥掉 `sandbox/<ms>-<hex>-` / `eh/<ms>-<hex>-` 前缀后只留 basename（绝不保留斜杠）；
 *  - `filterOutboundFiles` 走 `resolveOutboundTarget` 双根解析 + `validateFile` 通用文件围栏：越界 / `meme-inbox/` / `browser/` /
 *    0 字节 / 不存在 / 超限一律剔除（任意后缀放行），去重保序，最多 `DIRECT_FILE_MAX` 个；
 *  - `buildOutboundFilePayloads` 构造 `{ items: [], file, fileName, quote: false, at, key }`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DIRECT_FILE_MAX,
  buildOutboundFilePayloads,
  filterOutboundFiles,
  stripSandboxPrefix,
} from "../src/subagents/eh/outbound-files.ts";

const CHAT = "qq:group:123";

test("stripSandboxPrefix：剥掉 sandbox/<ms>-<hex>- 与 eh/<ms>-<hex>- 前缀并只留 basename", () => {
  assert.equal(stripSandboxPrefix("sandbox/1700000000000-abcdef-pack.zip"), "pack.zip");
  assert.equal(stripSandboxPrefix("eh/1700000000000-deadbeef-eh-4404649-p1-20.zip"), "eh-4404649-p1-20.zip");
  assert.equal(stripSandboxPrefix("sandbox/noprefix.zip"), "noprefix.zip");
  assert.equal(stripSandboxPrefix("eh/1700000000000-deadbeef-sub/evil.zip"), "evil.zip", "含子目录仍只留 basename");
  assert.equal(stripSandboxPrefix("sandbox\\1700000000000-abcdef-win.zip"), "1700000000000-abcdef-win.zip", "反斜杠路径不剥前缀，但也不保留任何分隔符");
});

test("filterOutboundFiles：只留围栏内的普通非空文件（任意后缀），去重保序，封顶 DIRECT_FILE_MAX", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-outbound-files-"));
  try {
    // 成品落在当前会话沙盒目录 <sandboxRoot>/<chatDir>/ 下；`outside/` 留在会话目录之外
    const chatRoot = join(root, "qq_group_123");
    mkdirSync(chatRoot, { recursive: true });
    mkdirSync(join(chatRoot, "sandbox"), { recursive: true });
    mkdirSync(join(chatRoot, "eh"), { recursive: true });
    mkdirSync(join(chatRoot, "browser"), { recursive: true });
    mkdirSync(join(chatRoot, "meme-inbox"), { recursive: true });
    mkdirSync(join(root, "outside"), { recursive: true });
    writeFileSync(join(chatRoot, "sandbox", "1700000000000-abcdef-a.zip"), "zip-a");
    writeFileSync(join(chatRoot, "sandbox", "1700000000000-abcdef-b.cbz"), "cbz-b");
    writeFileSync(join(chatRoot, "sandbox", "1700000000000-abcdef-c.pdf"), "pdf-c");
    writeFileSync(join(chatRoot, "eh", "1700000000000-deadbeef-pack.zip"), "eh-pack");
    writeFileSync(join(chatRoot, "browser", "step-01.zip"), "nope");
    writeFileSync(join(chatRoot, "meme-inbox", "x.zip"), "nope");
    writeFileSync(join(root, "outside", "secret.zip"), "nope");
    writeFileSync(join(chatRoot, "sandbox", "1700000000000-abcdef-tool.exe"), "exe");
    writeFileSync(join(chatRoot, "sandbox", "1700000000000-abcdef-clip.mp4"), "mp4");
    writeFileSync(join(chatRoot, "sandbox", "1700000000000-abcdef-empty.zip"), Buffer.alloc(0));
    writeFileSync(join(chatRoot, "sandbox", "1700000000000-abcdef-big.zip"), Buffer.alloc(8));

    const base = { mediaRoot: root, sandboxRoot: root, chatKey: CHAT } as const;
    assert.equal(DIRECT_FILE_MAX, 2);
    const ok = filterOutboundFiles(
      ["sandbox/1700000000000-abcdef-a.zip", "eh/1700000000000-deadbeef-pack.zip", "sandbox/1700000000000-abcdef-b.cbz"],
      base,
    );
    assert.deepEqual(ok, ["sandbox/1700000000000-abcdef-a.zip", "eh/1700000000000-deadbeef-pack.zip"], "封顶 2 个");

    assert.deepEqual(
      filterOutboundFiles(
        [
          "sandbox/1700000000000-abcdef-a.zip",
          "sandbox/1700000000000-abcdef-a.zip",
          "../outside/secret.zip",
          "sandbox/../../outside/secret.zip",
          "meme-inbox/../outside/secret.zip",
          "meme-inbox/x.zip",
          "browser/step-01.zip",
          "sandbox/1700000000000-abcdef-empty.zip",
          "sandbox/1700000000000-abcdef-missing.zip",
          "/etc/passwd",
          "sandbox/1700000000000-abcdef-a.zip",
        ],
        base,
      ),
      ["sandbox/1700000000000-abcdef-a.zip"],
      "去重；越界 / 禁区 / 0 字节 / 不存在一律剔除",
    );
    assert.deepEqual(
      filterOutboundFiles(
        ["sandbox/1700000000000-abcdef-tool.exe", "sandbox/1700000000000-abcdef-clip.mp4"],
        base,
      ),
      ["sandbox/1700000000000-abcdef-tool.exe", "sandbox/1700000000000-abcdef-clip.mp4"],
      "任意后缀的普通非空文件一律放行",
    );
    assert.deepEqual(
      filterOutboundFiles(["sandbox/1700000000000-abcdef-a.zip", "sandbox/1700000000000-abcdef-b.cbz", "eh/1700000000000-deadbeef-pack.zip"], { ...base, maxFiles: 3 }),
      ["sandbox/1700000000000-abcdef-a.zip", "sandbox/1700000000000-abcdef-b.cbz", "eh/1700000000000-deadbeef-pack.zip"],
      "maxFiles 可显式放宽",
    );
    assert.deepEqual(filterOutboundFiles(["sandbox/1700000000000-abcdef-big.zip"], { mediaRoot: root, sandboxRoot: root, chatKey: CHAT, maxMediaBytes: 4 }), [], "超限文件剔除");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildOutboundFilePayloads：构造空文本的文件出站载荷（展示名剥前缀、不引用、序号幂等键）", () => {
  const payloads = buildOutboundFilePayloads(["sandbox/1700000000000-abcdef-a.zip", "eh/1700000000000-deadbeef-b.zip"], { keyPrefix: "eh-job-file:j1", at: 42 });
  assert.deepEqual(payloads, [
    { items: [], file: "sandbox/1700000000000-abcdef-a.zip", fileName: "a.zip", quote: false, at: 42, key: "eh-job-file:j1:0" },
    { items: [], file: "eh/1700000000000-deadbeef-b.zip", fileName: "b.zip", quote: false, at: 42, key: "eh-job-file:j1:1" },
  ]);
});
