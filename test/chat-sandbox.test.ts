import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MEDIA_ROOT, SANDBOX_ROOT } from "../src/paths.ts";
import {
  LEGACY_FALLBACK_MEDIA_DIRS,
  SCOPE_DIR_PATTERN,
  chatSandboxDirOf,
  chatSandboxRoot,
  effectiveSandboxRoot,
  ensureSubdirInRootNoFollow,
  resolveChatOrLegacyReadable,
  stageLegacyRefIntoChatRoot,
  systemSandboxDirOf,
  writeFileInRootNoFollow,
} from "../src/channel/chat-sandbox.ts";
import { SCOPE_DIR_PATTERN as POLICY_SCOPE_DIR_PATTERN } from "../src/sandbox/policy.ts";

test("resolveChatOrLegacyReadable 旧全局回退带显式 7 天时间窗：超窗旧文件按 missing 拒绝，窗内正常回退", (t) => {
  const base = mkdtempSync(join(tmpdir(), "yg-chat-sb-window-"));
  const chatRoot = join(base, "sandbox", "qq_group_200");
  const legacyMediaRoot = join(base, "media");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(legacyMediaRoot, "inbound"), { recursive: true });
  mkdirSync(join(legacyMediaRoot, "screenshots"), { recursive: true });
  writeFileSync(join(legacyMediaRoot, "inbound", "fresh.png"), "FRESH");
  writeFileSync(join(legacyMediaRoot, "inbound", "stale.png"), "STALE");
  writeFileSync(join(legacyMediaRoot, "screenshots", "edge.png"), "EDGE");

  const DAY = 24 * 60 * 60 * 1000;
  const nowMs = Date.parse("2026-12-23T00:00:00Z");
  const setMtime = (abs: string, ageMs: number) => {
    const at = new Date(nowMs - ageMs);
    utimesSync(abs, at, at);
  };
  const legacyFile = (rel: string) => join(legacyMediaRoot, ...rel.split("/"));
  setMtime(legacyFile("inbound/fresh.png"), 2 * DAY);
  setMtime(legacyFile("inbound/stale.png"), 7 * DAY + 60_000);
  setMtime(legacyFile("screenshots/edge.png"), 7 * DAY - 60_000);

  const fresh = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/fresh.png", nowMs });
  assert.equal(fresh.ok, true);
  if (fresh.ok) {
    assert.equal(fresh.fromLegacy, true);
    assert.equal(readFileSync(fresh.real, "utf8"), "FRESH");
  }
  assert.equal(resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "screenshots/edge.png", nowMs }).ok, true, "恰好 7 天内仍可回退");
  assert.deepEqual(
    resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/stale.png", nowMs }),
    { ok: false, reason: "missing" },
    "超 7 天旧文件回退被拒",
  );

  // 缺省 nowMs=Date.now()：mtime 设到 8 天前同样被拒；本会话沙盒内命中不受时间窗影响
  const past = new Date(Date.now() - 8 * DAY);
  utimesSync(legacyFile("inbound/fresh.png"), past, past);
  assert.deepEqual(
    resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/fresh.png" }),
    { ok: false, reason: "missing" },
  );
  mkdirSync(join(chatRoot, "inbound"), { recursive: true });
  writeFileSync(join(chatRoot, "inbound", "fresh.png"), "CHAT");
  utimesSync(join(chatRoot, "inbound", "fresh.png"), past, past);
  assert.equal(resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/fresh.png" }).ok, true, "本会话文件无时间窗");
});

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

test("chatSandboxDirOf: QQ 纯数字双射、#persona 剥离、微信大小写防碰撞与非法键 fail-closed", () => {
  // QQ 群聊 / 私聊 / 带人格后缀
  assert.equal(chatSandboxDirOf("qq:group:123456"), "qq_group_123456");
  assert.equal(chatSandboxDirOf("qq:private:10001"), "qq_private_10001");
  assert.equal(chatSandboxDirOf("qq:group:123456#鲸鱼娘"), "qq_group_123456");
  assert.equal(chatSandboxDirOf("qq:private:10001#小鲨鱼"), "qq_private_10001");
  assert.ok(SCOPE_DIR_PATTERN.test(chatSandboxDirOf("qq:group:123456")!));
  assert.ok(SCOPE_DIR_PATTERN.test(chatSandboxDirOf("qq:private:10001")!));

  // 非纯数字 QQ id（含前导 0 / 超长 / 穿越符）不走裸数字分支：走哈希或拒绝
  const leadingZero = chatSandboxDirOf("qq:group:0123");
  assert.ok(leadingZero !== undefined && leadingZero.startsWith("qq_group_h"));
  assert.ok(SCOPE_DIR_PATTERN.test(leadingZero!));

  // 微信大小写不敏感平台（APFS）防碰撞：Wx_A vs wx_a、a_b vs a-b
  const wxUpper = chatSandboxDirOf("wechat:private:Wx_A");
  const wxLower = chatSandboxDirOf("wechat:private:wx_a");
  assert.ok(wxUpper && wxLower);
  assert.notEqual(wxUpper, wxLower, "大小写不同的微信 ID 不得碰撞");
  assert.equal(wxUpper, `wechat_private_h${sha256Hex("Wx_A").slice(0, 32)}`);
  assert.equal(wxLower, `wechat_private_h${sha256Hex("wx_a").slice(0, 32)}`);
  assert.ok(SCOPE_DIR_PATTERN.test(wxUpper));
  assert.ok(SCOPE_DIR_PATTERN.test(wxLower));

  const wxUnder = chatSandboxDirOf("wechat:private:a_b");
  const wxDash = chatSandboxDirOf("wechat:private:a-b");
  assert.notEqual(wxUnder, wxDash, "下划线与连字符 ID 不得碰撞");

  // 微信带 #persona 后缀仍与同会话共享目录
  assert.equal(chatSandboxDirOf("wechat:private:Wx_A#默认"), wxUpper);

  // 非法 / 未知 / 越界 chatKey 全部返回 undefined
  for (const bad of [
    undefined,
    "",
    "   ",
    "worker:ammo:2026-12-22",
    "discord:group:123",
    "qq:channel:123",
    "qq:group:",
    "qq:group:../etc",
    "qq:group:123/456",
    "qq:group:123\\456",
    "qq:group:123\0",
    "wechat:private:..",
    "wechat:private:a/b",
  ]) {
    assert.equal(chatSandboxDirOf(bad), undefined, `非法 chatKey 应返回 undefined: ${String(bad)}`);
  }
});

test("SCOPE_DIR_PATTERN 与 src/sandbox/policy.ts 同源且 systemSandboxDirOf 命中", () => {
  assert.equal(POLICY_SCOPE_DIR_PATTERN.source, SCOPE_DIR_PATTERN.source);

  const newsDir = systemSandboxDirOf("news", "2026-12-22T09:00:00Z");
  assert.equal(newsDir, `_system_news_${sha256Hex("2026-12-22T09:00:00Z").slice(0, 16)}`);
  assert.ok(SCOPE_DIR_PATTERN.test(newsDir));

  const weirdKind = systemSandboxDirOf("Bad Kind!!", "run-1");
  assert.ok(SCOPE_DIR_PATTERN.test(weirdKind));
  assert.ok(weirdKind.startsWith("_system_"));
});

test("effectiveSandboxRoot 与 chatSandboxRoot: 生产与测试临时 mediaRoot 隔离", () => {
  assert.equal(effectiveSandboxRoot(undefined, MEDIA_ROOT), SANDBOX_ROOT);
  assert.equal(effectiveSandboxRoot("/custom/sb", MEDIA_ROOT), resolve("/custom/sb"));
  assert.equal(effectiveSandboxRoot("/custom/sb", "/tmp/test-media"), resolve("/custom/sb"));
  assert.equal(effectiveSandboxRoot(undefined, "/tmp/test-media"), join(resolve("/tmp/test-media"), ".chat-sandbox"));

  assert.equal(chatSandboxRoot("/sb", "qq:group:42#傲娇"), join("/sb", "qq_group_42"));
  assert.equal(chatSandboxRoot("/sb", "invalid:key"), undefined);
  assert.equal(chatSandboxRoot("/sb", undefined), undefined);
});

test("resolveChatOrLegacyReadable: 优先本会话、7 天非禁区回退、硬拒 browser/meme-inbox/memes/personas 与符号链接", (t) => {
  const base = mkdtempSync(join(tmpdir(), "yg-chat-sb-"));
  const chatRoot = join(base, "sandbox", "qq_group_100");
  const legacyMediaRoot = join(base, "media");
  const outside = join(base, "outside");
  t.after(() => rmSync(base, { recursive: true, force: true }));

  mkdirSync(join(chatRoot, "inbound"), { recursive: true });
  mkdirSync(join(chatRoot, "browser", "r1"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  for (const dir of [...LEGACY_FALLBACK_MEDIA_DIRS, "browser", "meme-inbox", "memes", "personas"]) {
    mkdirSync(join(legacyMediaRoot, dir), { recursive: true });
  }

  writeFileSync(join(chatRoot, "inbound", "same.png"), "NEW");
  writeFileSync(join(legacyMediaRoot, "inbound", "same.png"), "OLD");
  writeFileSync(join(legacyMediaRoot, "inbound", "old-only.png"), "LEGACY_INBOUND");
  writeFileSync(join(legacyMediaRoot, "gen", "old-gen.png"), "LEGACY_GEN");
  writeFileSync(join(legacyMediaRoot, "voice", "old.wav"), "LEGACY_VOICE");
  writeFileSync(join(legacyMediaRoot, "screenshots", "old.png"), "LEGACY_SHOT");
  writeFileSync(join(legacyMediaRoot, "eh", "old.jpg"), "LEGACY_EH");
  writeFileSync(join(legacyMediaRoot, "browser", "secret.png"), "OLD_BROWSER");
  writeFileSync(join(legacyMediaRoot, "meme-inbox", "pending.png"), "INBOX");
  writeFileSync(join(legacyMediaRoot, "memes", "m.png"), "MEME");
  writeFileSync(join(legacyMediaRoot, "personas", "p.png"), "PERSONA");
  writeFileSync(join(chatRoot, "browser", "r1", "step-01.png"), "CHAT_BROWSER");
  writeFileSync(join(outside, "ext.png"), "EXT");
  symlinkSync(join(outside, "ext.png"), join(chatRoot, "inbound", "sym.png"));
  symlinkSync(join(outside, "ext.png"), join(legacyMediaRoot, "inbound", "old-sym.png"));

  // 1. 优先命中本会话沙盒
  const same = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/same.png" });
  assert.equal(same.ok, true);
  if (same.ok) {
    assert.equal(same.fromLegacy, false);
    assert.equal(same.root, chatRoot);
  }

  // 2. 本会话 browser/<runId>/step-01.png 放行
  const chatBrowser = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "browser/r1/step-01.png" });
  assert.equal(chatBrowser.ok, true);
  if (chatBrowser.ok) assert.equal(chatBrowser.fromLegacy, false);

  // 3. 本会话未命中时，仅允许回退 LEGACY_FALLBACK_MEDIA_DIRS
  for (const rel of [
    "inbound/old-only.png",
    "gen/old-gen.png",
    "voice/old.wav",
    "screenshots/old.png",
    "eh/old.jpg",
  ]) {
    const res = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: rel });
    assert.equal(res.ok, true, `应允许只读回退 ${rel}`);
    if (res.ok) {
      assert.equal(res.fromLegacy, true);
      assert.equal(res.root, legacyMediaRoot);
    }
  }

  // 4. 绝不回退 browser / meme-inbox / memes / personas（大小写折叠）
  for (const forbidden of [
    "browser/secret.png",
    "BROWSER/secret.png",
    "meme-inbox/pending.png",
    "MEME-INBOX/pending.png",
    "memes/m.png",
    "personas/p.png",
  ]) {
    const res = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: forbidden });
    assert.equal(res.ok, false, `绝不得回退旧全局 ${forbidden}`);
    if (!res.ok) assert.equal(res.reason, "missing");
  }

  // 5. 符号链接一律拒绝（含本会话与旧全局回退）
  const symChat = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/sym.png" });
  assert.deepEqual(symChat, { ok: false, reason: "link" });
  const symLegacy = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/old-sym.png" });
  assert.deepEqual(symLegacy, { ok: false, reason: "link" });

  // 6. 路径越界拒绝
  const esc = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "../other/secret.png" });
  assert.deepEqual(esc, { ok: false, reason: "outside" });

  // 7. 非普通文件（目录）拒绝，返回 outside
  mkdirSync(join(chatRoot, "inbound", "subdir"), { recursive: true });
  const dirRes = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/subdir" });
  assert.deepEqual(dirRes, { ok: false, reason: "outside" });
});

test("writeFileInRootNoFollow 与 stageLegacyRefIntoChatRoot: 原子写入、拒绝软链目录/目标与越界、旧图安全桥接", (t) => {
  const base = mkdtempSync(join(tmpdir(), "yg-chat-sb-write-"));
  const chatRoot = join(base, "sandbox", "qq_group_200");
  const legacyMediaRoot = join(base, "media");
  const outside = join(base, "outside");
  t.after(() => rmSync(base, { recursive: true, force: true }));

  mkdirSync(chatRoot, { recursive: true });
  mkdirSync(outside, { recursive: true });

  // 正常写入与 skipIfExists
  const written = writeFileInRootNoFollow(chatRoot, "gen/a.png", Buffer.from("FIRST"));
  assert.equal(written, join(chatRoot, "gen", "a.png"));
  assert.equal(readFileSync(written, "utf8"), "FIRST");
  writeFileInRootNoFollow(chatRoot, "gen/a.png", Buffer.from("SECOND"), { skipIfExists: true });
  assert.equal(readFileSync(written, "utf8"), "FIRST", "skipIfExists 不得覆盖已存在普通文件");
  writeFileInRootNoFollow(chatRoot, "gen/a.png", Buffer.from("OVERWRITE"));
  assert.equal(readFileSync(written, "utf8"), "OVERWRITE");

  // 拒绝软链父目录与软链目标
  symlinkSync(outside, join(chatRoot, "symdir"));
  assert.throws(() => writeFileInRootNoFollow(chatRoot, "symdir/evil.png", Buffer.from("X")));
  assert.equal(existsSync(join(outside, "evil.png")), false);

  writeFileSync(join(outside, "target.png"), "ORIG");
  symlinkSync(join(outside, "target.png"), join(chatRoot, "gen", "symfile.png"));
  assert.throws(() => writeFileInRootNoFollow(chatRoot, "gen/symfile.png", Buffer.from("HACK")));
  assert.equal(readFileSync(join(outside, "target.png"), "utf8"), "ORIG");

  // 拒绝越界与绝对路径
  assert.throws(() => writeFileInRootNoFollow(chatRoot, "../escape.png", Buffer.from("X")));
  assert.throws(() => writeFileInRootNoFollow(chatRoot, "/etc/passwd", Buffer.from("X")));

  // stageLegacyRefIntoChatRoot：白名单旧图拷入一次，禁区不拷
  mkdirSync(join(legacyMediaRoot, "inbound"), { recursive: true });
  mkdirSync(join(legacyMediaRoot, "browser"), { recursive: true });
  writeFileSync(join(legacyMediaRoot, "inbound", "legacy.png"), "LEGACY_DATA");
  writeFileSync(join(legacyMediaRoot, "browser", "nope.png"), "BROWSER_DATA");
  stageLegacyRefIntoChatRoot(chatRoot, legacyMediaRoot, "inbound/legacy.png");
  stageLegacyRefIntoChatRoot(chatRoot, legacyMediaRoot, "browser/nope.png");
  assert.equal(readFileSync(join(chatRoot, "inbound", "legacy.png"), "utf8"), "LEGACY_DATA");
  assert.equal(existsSync(join(chatRoot, "browser", "nope.png")), false);
  // 已有文件不被旧图覆盖
  writeFileSync(join(chatRoot, "inbound", "legacy.png"), "CHAT_NEWER");
  stageLegacyRefIntoChatRoot(chatRoot, legacyMediaRoot, "inbound/legacy.png");
  assert.equal(readFileSync(join(chatRoot, "inbound", "legacy.png"), "utf8"), "CHAT_NEWER");
});

test("ensureSubdirInRootNoFollow: 逐级校验并建真实目录，拒软链、非目录与越界", (t) => {
  const base = mkdtempSync(join(tmpdir(), "yg-chat-sb-mkdir-"));
  const chatRoot = join(base, "sandbox", "qq_group_300");
  const outside = join(base, "outside");
  t.after(() => rmSync(base, { recursive: true, force: true }));

  mkdirSync(outside, { recursive: true });
  const created = ensureSubdirInRootNoFollow(chatRoot, "gen/sub");
  assert.equal(created, join(chatRoot, "gen", "sub"));
  assert.equal(existsSync(created), true);
  // 幂等
  assert.equal(ensureSubdirInRootNoFollow(chatRoot, "gen/sub"), created);

  // 软链目录被拒
  symlinkSync(outside, join(chatRoot, "symgen"));
  assert.throws(() => ensureSubdirInRootNoFollow(chatRoot, "symgen"));
  assert.throws(() => ensureSubdirInRootNoFollow(chatRoot, "symgen/nested"));

  // 普通文件占路径被拒
  writeFileSync(join(chatRoot, "regular-file"), "x");
  assert.throws(() => ensureSubdirInRootNoFollow(chatRoot, "regular-file"));
  assert.throws(() => ensureSubdirInRootNoFollow(chatRoot, "regular-file/nested"));

  // 越界与绝对路径被拒
  assert.throws(() => ensureSubdirInRootNoFollow(chatRoot, "../escape"));
  assert.throws(() => ensureSubdirInRootNoFollow(chatRoot, "/etc"));
  assert.throws(() => ensureSubdirInRootNoFollow(chatRoot, ""));
});

test("resolveChatOrLegacyReadable 与 stageLegacyRefIntoChatRoot: ENOTDIR 归 outside 不回退旧根；桥接写失败容错不抛错", (t) => {
  const base = mkdtempSync(join(tmpdir(), "yg-chat-sb-enotdir-"));
  const chatRoot = join(base, "sandbox", "qq_group_301");
  const legacyMediaRoot = join(base, "media");
  const outside = join(base, "outside");
  t.after(() => rmSync(base, { recursive: true, force: true }));

  mkdirSync(chatRoot, { recursive: true });
  mkdirSync(join(legacyMediaRoot, "inbound"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(legacyMediaRoot, "inbound", "legacy.png"), "LEGACY");
  // chatRoot/inbound 是普通文件：lstatSync(chatRoot/inbound/legacy.png) 将触发 ENOTDIR
  writeFileSync(join(chatRoot, "inbound"), "NOT_A_DIR");

  const enotdirRes = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath: "inbound/legacy.png" });
  assert.deepEqual(enotdirRes, { ok: false, reason: "outside" }, "ENOTDIR 必须归 outside，绝不误判为 missing 触发旧根回退");

  // stageLegacyRefIntoChatRoot 遇软链目录或拷贝异常时容错不阻断调用方
  const chatRoot2 = join(base, "sandbox", "qq_group_302");
  mkdirSync(chatRoot2, { recursive: true });
  symlinkSync(outside, join(chatRoot2, "inbound"));
  assert.doesNotThrow(() => stageLegacyRefIntoChatRoot(chatRoot2, legacyMediaRoot, "inbound/legacy.png"));
  assert.equal(existsSync(join(outside, "legacy.png")), false);
  // 哪怕 chatRoot2/gen 是软链也不应阻断；若旧图本身可回退但写目标被软链拦住
  mkdirSync(join(legacyMediaRoot, "gen"), { recursive: true });
  writeFileSync(join(legacyMediaRoot, "gen", "g.png"), "GEN");
  writeFileSync(join(chatRoot2, "gen"), "FILE_NOT_DIR");
  assert.doesNotThrow(() => stageLegacyRefIntoChatRoot(chatRoot2, legacyMediaRoot, "gen/g.png"));
});
