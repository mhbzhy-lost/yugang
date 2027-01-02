import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LIMITS,
  FREE_SPEAK_MAX_CHARS,
  FREE_SPEAK_MAX_SEGMENTS,
  REJECTION_CODES,
  countFreeSpeakChars,
  countSpeakSegments,
  findFreeSpeakTooLongBubbles,
  findProvenanceLeak,
  longestCommonSubstring,
  splitSpeakSegments,
  validateFile,
  validateMedia,
  validateOutbound,
  validateVoice,
  type EgressContext,
} from "../src/egress/policy.ts";
import {
  clearAllSeenLinks,
  clearSeenLinks,
  recordSeenLinks,
  seenLinksOf,
} from "../src/egress/seen-links.ts";
import { absorbSecrets, recordTurnSecret } from "../src/egress/absorb.ts";
import { clearSecrets, ledgerOf } from "../src/egress/ledger.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function ctx(over: Partial<EgressContext> = {}): EgressContext {
  return {
    limits: { ...DEFAULT_LIMITS, mediaRoot: "/tmp/yugang-media" },
    now: 1_000_000,
    recent: [],
    secrets: [],
    ...over,
  };
}

test("正常一句话放行", () => {
  assert.equal(validateOutbound({ messages: ["在的，刚在刷手机"] }, ctx()), null);
});

test("长文与多行均放行", () => {
  assert.equal(validateOutbound({ messages: ["字".repeat(200)] }, ctx()), null); // 字数上限已移除
  assert.equal(validateOutbound({ messages: ["一\n二\n三\n四"] }, ctx()), null); // 换行限制已移除
});

test("markdown 结构被拒（思考 dump 的典型特征）", () => {
  assert.equal(validateOutbound({ messages: ["## 结论\n好的"] }, ctx())?.code, "markdown");
  assert.equal(validateOutbound({ messages: ["- 第一\n- 第二"] }, ctx())?.code, "markdown");
  assert.equal(validateOutbound({ messages: ["```js\n1\n```"] }, ctx())?.code, "markdown");
  assert.equal(validateOutbound({ messages: ["**重点**是这样"] }, ctx())?.code, "markdown");
});

test("绝对路径与密钥被拒", () => {
  assert.equal(validateOutbound({ messages: ["我看了 ~/fish.md"] }, ctx())?.code, "secret");
  assert.equal(validateOutbound({ messages: ["key 是 sk-abcdefgh1234"] }, ctx())?.code, "secret");
});

test("媒体必须在白名单目录内且真是图片", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-"));
  const good = join(root, "a.png");
  writeFileSync(good, PNG);
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };

  assert.equal(validateOutbound({ messages: ["看"], media: good }, ctx({ limits })), null);
  assert.equal(validateOutbound({ messages: ["看"], media: "/etc/passwd" }, ctx({ limits }))?.code, "media_outside");
  assert.equal(validateOutbound({ messages: ["看"], media: join(root, "missing.png") }, ctx({ limits }))?.code, "media_missing");

  const fake = join(root, "b.png");
  writeFileSync(fake, "not an image at all");
  assert.equal(validateOutbound({ messages: ["看"], media: fake }, ctx({ limits }))?.code, "media_magic");
});

test("空消息配图放行与去重", () => {
  // 出口拆成四工具后无字发图是常态：空 messages + media/voice 放行，三皆空才拒 empty
  const root = mkdtempSync(join(tmpdir(), "yg-empty-"));
  const good = join(root, "a.png");
  writeFileSync(good, PNG);
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };
  assert.equal(validateOutbound({ messages: [] }, ctx({ limits }))?.code, "empty");
  assert.equal(validateOutbound({ messages: [], media: good }, ctx({ limits })), null);
  const recent = Array.from({ length: 8 }, () => ({ text: "别的", at: 999_000 }));
  assert.equal(validateOutbound({ messages: ["嗯"] }, ctx({ recent })), null); // 每分钟条数限制已移除，不再拒
  assert.equal(validateOutbound({ messages: ["在的"] }, ctx({ recent: [{ text: "在的。", at: 999_500 }] }))?.code, "duplicate");
});

test("溯源：连续重合超过阈值判为抄袭", () => {
  const secret = "我先看看他刚才说的是什么意思然后决定怎么接这句话比较自然一点";
  assert.ok(longestCommonSubstring(secret.slice(0, 30), secret) >= 24);
  assert.equal(validateOutbound({ messages: [secret.slice(0, 30)] }, ctx({ secrets: [secret] }))?.code, "provenance");
  assert.equal(validateOutbound({ messages: ["你们在聊啥呢"] }, ctx({ secrets: [secret] })), null);
});

test("seen-links 统一按 String(round) 存取与清空", () => {
  clearAllSeenLinks();
  recordSeenLinks(42, ["https://a.test"]);
  assert.equal(seenLinksOf("42").has("https://a.test"), true);
  clearSeenLinks("42");
  assert.equal(seenLinksOf(42).size, 0);
  assert.equal(seenLinksOf("42").size, 0);
});

test("absorbSecrets 感知 headId 换页重置游标、截断 thinking 且支持增量 recordTurnSecret", async () => {
  const convId = "conv-absorb-test";
  clearSecrets(convId);
  let headId = 10;
  let entries: unknown[] = [
    { kind: "pi.tool-result", model: { content: "第一页工具输出内容超过二十四个字的秘密片段在这里" } },
    { kind: "pi.tool-result", model: { content: "第一页第二条" } },
  ];
  const fakeConv = {
    id: convId,
    async context() {
      return { head: { id: headId }, entries };
    },
  };
  await absorbSecrets(fakeConv as never);
  assert.ok(ledgerOf(convId).secrets.length >= 2);

  // 模拟换页后 entries.length 变小且 head.id 变化，thinking 超过 4000 字
  clearSecrets(convId);
  headId = 20;
  const longThinking = `秘密前缀超过二十四个字符一定要被截断检查到${"哈".repeat(4500)}`;
  entries = [
    { kind: "pi.assistant", model: [{ content: [{ type: "thinking", thinking: longThinking }] }] },
  ];
  await absorbSecrets(fakeConv as never);
  assert.equal(ledgerOf(convId).secrets.length, 1, "换页后应重置游标重新扫描");
  assert.equal(ledgerOf(convId).secrets[0]?.length, 4000, "thinking 应截断至 4000 字符");

  // 增量 recordTurnSecret 立即可被 findProvenanceLeak 命中
  clearSecrets(convId);
  const turnSecret = "这是同轮刚刚执行完的工具返回内容应该立刻进入溯源防泄漏集合";
  recordTurnSecret(convId, turnSecret);
  assert.ok(findProvenanceLeak(turnSecret, ledgerOf(convId).secrets) !== null);
});

test("longestCommonSubstring 支持早退与超长输入不溢出，validateMedia 只读文件头 16B", () => {
  const big = "x".repeat(70_000);
  assert.equal(longestCommonSubstring(big, big), 70_000);
  assert.equal(longestCommonSubstring(big, big, 24), 24);
  assert.equal(longestCommonSubstring("abc", "abc", 0), 0);
  assert.equal(longestCommonSubstring("abc", "abc", -1), 0);
  assert.equal(longestCommonSubstring("abc", "abc", Number.NaN), 3);
  assert.equal(longestCommonSubstring("前缀" + "a".repeat(200), "后缀" + "a".repeat(200), 24), 24);
  assert.equal(longestCommonSubstring("a".repeat(200), "a".repeat(200), 24), 24);

  const policySrc = readFileSync(new URL("../src/egress/policy.ts", import.meta.url), "utf8");
  const lcsStart = policySrc.indexOf("export function longestCommonSubstring(");
  const lcsBody = policySrc.slice(lcsStart, policySrc.indexOf("\nconst DUPLICATE_CONTAIN_MIN_CHARS", lcsStart));
  assert.match(lcsBody, /new Uint32Array\(/, "longestCommonSubstring 必须使用 Uint32Array 防超长输入溢出");
  assert.doesNotMatch(lcsBody, /Uint16Array/, "longestCommonSubstring 不得退回 Uint16Array");

  const root = mkdtempSync(join(tmpdir(), "yg-head-"));
  const file = join(root, "big.png");
  const bigTail = Buffer.alloc(1024 * 1024, 0x41);
  PNG.copy(bigTail, 0);
  writeFileSync(file, bigTail);
  assert.equal(validateMedia(file, { ...DEFAULT_LIMITS, mediaRoot: root }), null);
});

test("validateVoice：lexical 越界与指向 mediaRoot 之外的符号链接一律 media_outside，且先于后缀判定", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-voice-fence-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-voice-outside-"));
  writeFileSync(join(outside, "a.mp3"), Buffer.from("RIFF\x00\x00\x00\x00WAVE"));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };

  // ../ 逃出 mediaRoot：即使后缀合法也按越界拒
  assert.deepEqual(validateVoice("../a.mp3", limits), { code: "media_outside" });
  // 越界先于后缀：越界 + 非音频后缀仍报 media_outside 而不是 media_type
  assert.deepEqual(validateVoice("../a.png", limits), { code: "media_outside" });
  // 绝对路径落在 mediaRoot 之外同样拒
  assert.deepEqual(validateVoice(join(outside, "a.mp3"), limits), { code: "media_outside" });

  // 最终分量是符号链接（指向 mediaRoot 之外）→ link；中间目录是链接 → realpath outside；两者都归 media_outside
  symlinkSync(join(outside, "a.mp3"), join(root, "link.mp3"));
  assert.deepEqual(validateVoice("link.mp3", limits), { code: "media_outside" });
  symlinkSync(outside, join(root, "dirlink"));
  assert.deepEqual(validateVoice("dirlink/a.mp3", limits), { code: "media_outside" });
});

test("validateVoice：非音频后缀 media_type 带 vars.ext，后缀白名单先于存在性判定", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-voice-type-"));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };
  writeFileSync(join(root, "a.png"), PNG);
  // 图片后缀对语音不合格：validateMedia 放行的同一文件 validateVoice 必须拒
  assert.equal(validateMedia(join(root, "a.png"), limits), null);
  assert.deepEqual(validateVoice("a.png", limits), { code: "media_type", vars: { ext: ".png" } });
  // 无后缀 → (无)
  writeFileSync(join(root, "noext"), Buffer.from("x"));
  assert.deepEqual(validateVoice("noext", limits), { code: "media_type", vars: { ext: "(无)" } });
  // 后缀先于 stat：不存在的 .txt 报 media_type 而不是 media_missing
  assert.deepEqual(validateVoice("missing.txt", limits), { code: "media_type", vars: { ext: ".txt" } });
  // 后缀比对大小写不敏感，vars.ext 回报小写
  assert.deepEqual(validateVoice("A.PNG", limits), { code: "media_type", vars: { ext: ".png" } });
});

test("validateVoice：不存在或不是普通文件一律 media_missing", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-voice-missing-"));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };
  assert.deepEqual(validateVoice("missing.mp3", limits), { code: "media_missing" });
  // 同名目录：后缀合法、围栏通过，但不是普通文件
  mkdirSync(join(root, "dir.mp3"));
  assert.deepEqual(validateVoice("dir.mp3", limits), { code: "media_missing" });
});

test("validateVoice：超过 maxMediaBytes 报 media_big，vars.size 为 MiB 一位小数；恰好等于上限放行", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-voice-big-"));
  writeFileSync(join(root, "big.mp3"), Buffer.alloc(1_572_864, 0x00)); // 1.5 MiB
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root, maxMediaBytes: 1_048_576 };
  assert.deepEqual(validateVoice("big.mp3", limits), { code: "media_big", vars: { size: "1.5" } });
  assert.equal(validateVoice("big.mp3", { ...limits, maxMediaBytes: 1_572_864 }), null);
});

test("validateVoice：合法音频后缀且未超限放行，不校验图片 magic", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-voice-ok-"));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };
  // 全部白名单后缀 + 大写变体；内容是非图片头（含 RIFF/WAVE），走 validateMedia 会被 media_magic / media_type 拒
  for (const name of ["a.wav", "b.mp3", "c.silk", "d.amr", "E.MP3"]) {
    writeFileSync(join(root, name), Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "));
    assert.equal(validateVoice(name, limits), null, `${name} 应放行`);
  }
  assert.equal(validateMedia(join(root, "a.wav"), limits)?.code, "media_type");
  // say_voice 的真实形态：相对 mediaRoot 的子目录路径
  mkdirSync(join(root, "voice"));
  writeFileSync(join(root, "voice", "3-test.wav"), Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "));
  assert.equal(validateVoice("voice/3-test.wav", limits), null);
  assert.equal(validateVoice(join(root, "voice", "3-test.wav"), limits), null);
});

test("validateOutbound：同时传 media 与 voice 先返回 voice_with_media，不进入任一文件校验", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-voice-both-"));
  const good = join(root, "a.png");
  writeFileSync(good, PNG);
  writeFileSync(join(root, "a.mp3"), Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };
  // 两者各自都合法 → 互斥拒绝
  assert.deepEqual(validateOutbound({ messages: [], media: good, voice: "a.mp3" }, ctx({ limits })), { code: "voice_with_media" });
  // 即便 media 越界、voice 不存在，也先报互斥而不是 media_outside / media_missing
  assert.deepEqual(validateOutbound({ messages: [], media: "/etc/passwd", voice: "missing.mp3" }, ctx({ limits })), { code: "voice_with_media" });
  // 只传 voice 时正常走 validateVoice
  assert.equal(validateOutbound({ messages: [], voice: "a.mp3" }, ctx({ limits })), null);
  assert.deepEqual(validateOutbound({ messages: [], voice: "a.png" }, ctx({ limits })), { code: "media_type", vars: { ext: ".png" } });
  assert.deepEqual(validateOutbound({ messages: [], voice: "missing.mp3" }, ctx({ limits })), { code: "media_missing" });
});

test("validateFile：lexical 越界、符号链接穿越与指向媒体根外的目录链接一律 media_outside，且先于后缀判定", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-file-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-file-out-"));
  writeFileSync(join(outside, "a.zip"), Buffer.from("PK\x03\x04"));
  symlinkSync(join(outside, "a.zip"), join(root, "link.zip"));
  symlinkSync(outside, join(root, "dirlink"));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };

  assert.deepEqual(validateFile("../a.zip", limits), { code: "media_outside" });
  assert.deepEqual(validateFile(join(outside, "a.zip"), limits), { code: "media_outside" });
  assert.deepEqual(validateFile("/etc/passwd", limits), { code: "media_outside" });
  // 媒体根内的符号链接：最终分量是链接 → link；中间目录链接指向根外 → outside（都归 media_outside）
  assert.deepEqual(validateFile("link.zip", limits), { code: "media_outside" });
  assert.deepEqual(validateFile("dirlink/a.zip", limits), { code: "media_outside" });
  // 越界判定先于后缀：越界的 .exe 也报 media_outside 而不是 media_type
  assert.deepEqual(validateFile("../evil.exe", limits), { code: "media_outside" });
});

test("validateFile：browser/ 与 meme-inbox/ 禁区硬拒（词法 + 指向禁区的符号链接双侧），哪怕后缀合法", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-file-fenced-"));
  mkdirSync(join(root, "browser"));
  mkdirSync(join(root, "meme-inbox"));
  writeFileSync(join(root, "browser", "shot.zip"), Buffer.from("PK\x03\x04"));
  writeFileSync(join(root, "meme-inbox", "pending.zip"), Buffer.from("PK\x03\x04"));
  mkdirSync(join(root, "sandbox"));
  symlinkSync(join(root, "browser", "shot.zip"), join(root, "sandbox", "1734170000000-a1b2c3-shot.zip"));
  symlinkSync(join(root, "browser"), join(root, "dirlink"));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };
  for (const path of ["browser/shot.zip", "meme-inbox/pending.zip", "./browser/shot.zip", "BROWSER/shot.zip"]) {
    assert.deepEqual(validateFile(path, limits), { code: "media_outside" }, `${path} 应被禁区拒`);
  }
  assert.deepEqual(validateFile("sandbox/1734170000000-a1b2c3-shot.zip", limits), { code: "media_outside" }, "媒体根内符号链接指向 browser/ 禁区：realpath 侧再比一次");
  assert.deepEqual(validateFile("dirlink/shot.zip", limits), { code: "media_outside" }, "目录链接指向禁区同样拒");
});

test("validateFile：通用文件围栏——任意后缀（含 .exe/.sh/.py/.mp4/.png/无后缀，大小写不敏感）一律放行，不再有后缀白名单", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-file-ext-"));
  for (const name of ["a.zip", "b.cbz", "c.tar", "d.gz", "e.tgz", "f.txt", "g.md", "h.json", "i.csv", "j.pdf", "K.ZIP", "evil.exe", "run.sh", "img.png", "voice.mp3", "clip.mp4", "script.py", "anim.gif", "README"]) {
    writeFileSync(join(root, name), Buffer.from("x"));
  }
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };
  for (const name of ["a.zip", "b.cbz", "c.tar", "d.gz", "e.tgz", "f.txt", "g.md", "h.json", "i.csv", "j.pdf", "K.ZIP", "evil.exe", "run.sh", "img.png", "voice.mp3", "clip.mp4", "script.py", "anim.gif", "README"]) {
    assert.equal(validateFile(name, limits), null, `${name} 应放行`);
  }
  assert.deepEqual(validateFile("missing.exe", limits), { code: "media_missing" }, "不存在仍按 media_missing");
  assert.deepEqual(validateFile("voice/3-test.wav", limits), { code: "media_missing" }, "不存在仍按 media_missing（不再有后缀白名单）");
});

test("validateFile：不存在或不是普通文件一律 media_missing；超过 maxMediaBytes 报 media_big（MiB 一位小数），恰好等于上限放行；不校验图片 magic", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-file-size-"));
  mkdirSync(join(root, "dir.zip"));
  writeFileSync(join(root, "small.zip"), Buffer.from("not a real zip, no magic check"));
  writeFileSync(join(root, "big.zip"), Buffer.alloc(1_572_865));
  writeFileSync(join(root, "edge.zip"), Buffer.alloc(1_572_864));
  writeFileSync(join(root, "empty.zip"), Buffer.alloc(0));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root, maxMediaBytes: 1_048_576 };
  assert.equal(validateFile("small.zip", limits), null, "不校验 magic");
  assert.deepEqual(validateFile("missing.zip", limits), { code: "media_missing" });
  assert.deepEqual(validateFile("dir.zip", limits), { code: "media_missing" });
  assert.deepEqual(validateFile("empty.zip", limits), { code: "media_missing" }, "0 字节空文件一律拒发");
  assert.deepEqual(validateFile("big.zip", limits), { code: "media_big", vars: { size: "1.5" } });
  assert.equal(validateFile("big.zip", { ...limits, maxMediaBytes: 32 * 1024 * 1024 }), null, "默认上限 32 MiB 下放行");
  assert.equal(validateFile("edge.zip", { ...limits, maxMediaBytes: 1_572_864 }), null, "恰好等于上限放行");
  assert.equal(DEFAULT_LIMITS.maxMediaBytes, 32 * 1024 * 1024, "文件大小上限与媒体一致 = 32 MiB");
  // 只要 Pick<EgressLimits, mediaRoot | maxMediaBytes>（emit 层就这么调）
  assert.equal(validateFile("small.zip", { mediaRoot: root, maxMediaBytes: 1024 }), null);
  assert.deepEqual(validateFile("small.zip", { mediaRoot: root, maxMediaBytes: 10 }), { code: "media_big", vars: { size: "0.0" } });
});

test("validateOutbound：file 与 media / voice 互斥（file_with_media），只传 file 时走 validateFile；无字只传 file 不算空消息", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-file-both-"));
  writeFileSync(join(root, "a.png"), PNG);
  writeFileSync(join(root, "a.mp3"), Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "));
  writeFileSync(join(root, "a.zip"), Buffer.from("PK\x03\x04"));
  writeFileSync(join(root, "a.exe"), Buffer.from("MZ"));
  writeFileSync(join(root, "empty.zip"), Buffer.alloc(0));
  const limits = { ...DEFAULT_LIMITS, mediaRoot: root };
  assert.ok(REJECTION_CODES.includes("file_with_media"), "file_with_media 必须是注册过的出口错误码");
  // 三者都合法 → 互斥拒绝；media + voice 仍是既有的 voice_with_media
  assert.deepEqual(validateOutbound({ messages: [], media: "a.png", voice: "a.mp3", file: "a.zip" }, ctx({ limits })), { code: "voice_with_media" });
  assert.deepEqual(validateOutbound({ messages: [], media: "a.png", file: "a.zip" }, ctx({ limits })), { code: "file_with_media" });
  assert.deepEqual(validateOutbound({ messages: [], voice: "a.mp3", file: "a.zip" }, ctx({ limits })), { code: "file_with_media" });
  // 互斥先于各自文件校验：越界 / 非法类型也先报互斥
  assert.deepEqual(validateOutbound({ messages: [], media: "/etc/passwd", file: "evil.exe" }, ctx({ limits })), { code: "file_with_media" });
  // 只传 file：合法放行、非法按 validateFile 的码回
  assert.equal(validateOutbound({ messages: [], file: "a.zip" }, ctx({ limits })), null);
  assert.equal(validateOutbound({ messages: ["看"], file: "a.zip" }, ctx({ limits })), null);
  assert.equal(validateOutbound({ messages: [], file: "a.exe" }, ctx({ limits })), null, "通用文件围栏不再按后缀拒");
  assert.deepEqual(validateOutbound({ messages: [], file: "empty.zip" }, ctx({ limits })), { code: "media_missing" }, "0 字节空文件拒发");
  assert.deepEqual(validateOutbound({ messages: [], file: "../a.zip" }, ctx({ limits })), { code: "media_outside" });
  assert.deepEqual(validateOutbound({ messages: [], file: "missing.zip" }, ctx({ limits })), { code: "media_missing" });
  // 无字只传 file 不算空消息；但 file 为空串 / undefined 时照旧 empty
  assert.notEqual(validateOutbound({ messages: [], file: "a.zip" }, ctx({ limits }))?.code, "empty");
  assert.deepEqual(validateOutbound({ messages: [], file: undefined }, ctx({ limits })), { code: "empty" });
});

test("splitSpeakSegments：按标点 / 换行 / 空格 / ~ ～ 切段，首尾与连续分隔符不产生空段", () => {
  assert.deepEqual(splitSpeakSegments("今天天气不错。去打球吧，顺便吃饭"), ["今天天气不错", "去打球吧", "顺便吃饭"]);
  assert.deepEqual(splitSpeakSegments("一\n二\n三\n四"), ["一", "二", "三", "四"]);
  assert.deepEqual(splitSpeakSegments("一 二  三\t四"), ["一", "二", "三", "四"]);
  assert.deepEqual(splitSpeakSegments("好呀~哈哈～嘻嘻"), ["好呀", "哈哈", "嘻嘻"], "~ 与 ～ 是 Sm 符号不在 \\p{P} 里，必须显式列为分隔符");
  assert.deepEqual(splitSpeakSegments("。。。今天。。。不错。。。"), ["今天", "不错"], "连续与首尾分隔符不产生空段");
  assert.deepEqual(splitSpeakSegments(""), []);
  // 纯标点 / 纯表情：标点全是分隔符 → 0 段；emoji 是 So 符号不算分隔符 → 1 段
  assert.equal(countSpeakSegments("？？？"), 0);
  assert.equal(countSpeakSegments("！！！。。。"), 0);
  assert.equal(countSpeakSegments("🤣🤣"), 1);
  assert.equal(countSpeakSegments("[捂脸][大笑]"), 1, "QQ 表情码是成对括号，剥除开闭符号后是 1 段");
  assert.equal(countSpeakSegments("今天天气不错。去打球吧，顺便吃饭"), 3, "countSpeakSegments 与 splitSpeakSegments 同口径");
});

test("splitSpeakSegments：URL 整体是原子 token，尾部句末标点留在链接外参与分隔", () => {
  const bili = "https://www.bilibili.com/video/BV1xx411c7mD";
  assert.deepEqual(splitSpeakSegments(`这视频绝了 ${bili} 快去看`), ["这视频绝了", bili, "快去看"], "链接内部的 : / . / ? / = 不能切段");
  assert.deepEqual(splitSpeakSegments("看这个 https://a.com/x?y=1&z=2 还有"), ["看这个", "https://a.com/x?y=1&z=2", "还有"]);
  assert.deepEqual(splitSpeakSegments("推荐 https://a.com. 很好"), ["推荐", "https://a.com", "很好"], "链接末尾紧跟的英文句号留在链接外");
  assert.deepEqual(splitSpeakSegments("https://a.com, b, c"), ["https://a.com", "b", "c"], "链接后紧跟的逗号不能被吞进链接");
  assert.deepEqual(splitSpeakSegments("看（https://a.com）哈哈"), ["看https://a.com哈哈"], "外层括注成对剥除后链接仍是 1 个原子 token");
  assert.equal(countSpeakSegments("HTTPS://A.IO/X?Q=1."), 1, "大小写不敏感，尾部标点留在链接外");
  assert.equal(countSpeakSegments("https://a.com/x,1,000"), 1, "链接体内的千分位逗号属于 URL");
});

test("splitSpeakSegments：数字内标点、千分位、百分号、词内连字符与撇号不切段", () => {
  for (const one of ["12:30", "3.5", "2026-12-15", "3/4", "3~5", "1～2", "1,000", "1,234,567", "80%的把握", "80％的把握", "GPT-5", "so-vits-svc", "don't",
    "V4.1 Flash", "GPT 5", "5 小时额度", "开源 V4.1 Flash", "2026 年"]) {
    assert.deepEqual(splitSpeakSegments(one), [one], `${one} 应是 1 段`);
  }
  assert.deepEqual(splitSpeakSegments("1,2,3"), ["1", "2", "3"], "枚举逗号不是千分位，照常切");
  assert.deepEqual(splitSpeakSegments("1,0000"), ["1", "0000"], "千分位只认恰好三位");
  assert.deepEqual(splitSpeakSegments("1.一 2.二"), ["1", "一", "2", "二"], "数字后跟中文的「1.」是枚举序号，照常切");
  assert.deepEqual(splitSpeakSegments("12:30 见，GPT-5 别迟到"), ["12:30", "见", "GPT-5", "别迟到"]);
  assert.deepEqual(splitSpeakSegments("V4.1 Flash 5 小时额度够用，AI Pro 稳"), ["V4.1 Flash 5 小时额度够用", "AI Pro 稳"], "字母↔数字、数字→汉字与英文词间单空格均受保护");
  assert.deepEqual(splitSpeakSegments("用了 3 小时"), ["用了", "3 小时"], "汉字→数字空格不属本规则保护范围，照常切");
});

test("splitSpeakSegments：成对引号 / 书名号 / 括号剥除开闭符号但不吞内部正文，内部逗号仍切段", () => {
  assert.deepEqual(splitSpeakSegments("我看过《三体》，挺好看的"), ["我看过三体", "挺好看的"]);
  assert.deepEqual(splitSpeakSegments("他说的「没问题」我不太信"), ["他说的没问题我不太信"]);
  assert.deepEqual(splitSpeakSegments("「真的吗？」"), ["真的吗"], "「？」不会留下孤立的 」变成 2 段");
  assert.deepEqual(splitSpeakSegments("「真的吗？」，确实"), ["真的吗", "确实"]);
  assert.deepEqual(splitSpeakSegments("这个（好像）挺好的，买吧"), ["这个好像挺好的", "买吧"]);
  assert.deepEqual(splitSpeakSegments("「他说“不行”」"), ["他说不行"], "嵌套配对靠多轮收敛");
  assert.deepEqual(
    splitSpeakSegments("他跟我说「今天加班，明天也加班，后天还要开会」"),
    ["他跟我说今天加班", "明天也加班", "后天还要开会"],
    "引号内部的逗号仍照常切段，防在引号内偷渡多句",
  );
  for (const wrapped of ["〈书名〉", "『日式』", "‘单引号’", "【提示】", "（括号）", "(paren)", "\"quoted\"", "'quoted'"]) {
    assert.equal(countSpeakSegments(wrapped), 1, `${wrapped} 应是 1 段`);
  }
});

test("splitSpeakSegments：未配对的括号 / 引号仍按标点切段，字母间撇号不算配对引号", () => {
  assert.deepEqual(splitSpeakSegments("他说的「没问题我不太信"), ["他说的", "没问题我不太信"]);
  assert.deepEqual(splitSpeakSegments("这个（好像挺好的"), ["这个", "好像挺好的"]);
  assert.deepEqual(splitSpeakSegments("it's 'fine'"), ["it's fine"], "英文词间单空格不切段");
  assert.deepEqual(splitSpeakSegments("don't say 'ok'"), ["don't say ok"], "英文词间单空格不切段（引号剥除后仍是一段）");
  assert.deepEqual(splitSpeakSegments("这个)挺好的"), ["这个", "挺好的"]);
});

test("validateOutbound：maxSegments 钉段数上限（缺省不限），too_many_segments 带 count / limit", () => {
  assert.equal(FREE_SPEAK_MAX_SEGMENTS, 6);
  assert.ok(REJECTION_CODES.includes("too_many_segments"), "too_many_segments 必须是注册过的出口错误码");
  const four = "一。二。三。四";
  const six = "一。二。三。四。五。六";
  const seven = "一。二。三。四。五。六。七";
  // 缺省：不限段数（被 @ / 私聊 / 无 trigger 的轮就是这条路径）
  assert.equal(validateOutbound({ messages: [seven] }, ctx()), null);
  assert.equal(validateOutbound({ messages: ["一。二。三。四。五。六。七。八"] }, ctx()), null);
  assert.equal(validateOutbound({ messages: [seven] }, ctx({ maxSegments: undefined })), null, "显式 undefined 等同不限");
  // 上限 6：≤6 段放行，7 段拒且带 count / limit；英文词组（Jump Festa / API Key）不额外切段
  assert.equal(FREE_SPEAK_MAX_SEGMENTS, 6, "自由拍上限放宽到 6");
  assert.deepEqual(splitSpeakSegments("Jump Festa 的 API Key 泄了"), ["Jump Festa 的 API Key 泄了"], "英文词组单空格不切段");
  assert.equal(validateOutbound({ messages: [four] }, ctx({ maxSegments: 6 })), null);
  assert.equal(validateOutbound({ messages: [six] }, ctx({ maxSegments: 6 })), null);
  assert.deepEqual(validateOutbound({ messages: [seven] }, ctx({ maxSegments: 6 })), {
    code: "too_many_segments",
    vars: { count: "7", limit: "6" },
    index: 0,
  });
  // 上限按传入值算，不写死
  assert.equal(validateOutbound({ messages: ["一。二"] }, ctx({ maxSegments: 2 })), null);
  assert.equal(validateOutbound({ messages: ["一。二。三"] }, ctx({ maxSegments: 2 }))?.code, "too_many_segments");
  // 非有限值视为不限
  assert.equal(validateOutbound({ messages: [seven] }, ctx({ maxSegments: Number.NaN })), null);
  assert.equal(validateOutbound({ messages: [seven] }, ctx({ maxSegments: Number.POSITIVE_INFINITY })), null);
  // 多条消息：index 定位到出问题的那条
  assert.equal(validateOutbound({ messages: ["好的", seven] }, ctx({ maxSegments: 4 }))?.index, 1);
  // 纯标点 / 纯表情不算多段
  assert.equal(validateOutbound({ messages: ["？？？？"] }, ctx({ maxSegments: 4 })), null);
  // 保护规则在段数判定里同样生效：链接、数字内符号、词内连字符各算 1 段
  assert.equal(
    validateOutbound({ messages: ["这视频绝了 https://www.bilibili.com/video/BV1xx411c7mD，12:30 看"] }, ctx({ maxSegments: 4 })),
    null,
  );
  assert.equal(validateOutbound({ messages: ["我看过《三体》，挺好看的"] }, ctx({ maxSegments: 2 })), null);
  assert.equal(validateOutbound({ messages: ["我看过《三体》，挺好看的，真的"] }, ctx({ maxSegments: 2 }))?.code, "too_many_segments");
  // 段数在 too_long 之后判：字数超限仍先报 too_long
  assert.equal(validateOutbound({ messages: [seven] }, ctx({ limits: { ...DEFAULT_LIMITS, mediaRoot: "/tmp/yugang-media", maxChars: 3 }, maxSegments: 2 }))?.code, "too_long");
});

test("splitSpeakSegments：中英字母间单个排版空格不切段，URL 与中文间空格、中文间空格及数字边界照常切", () => {
  assert.deepEqual(
    splitSpeakSegments("那是那是，主人给的 token 管饱，所以我也给你卖力干活呀～"),
    ["那是那是", "主人给的 token 管饱", "所以我也给你卖力干活呀"],
  );
  assert.deepEqual(
    splitSpeakSegments("放心，你是给我喂 token 的，留着你还有用喵"),
    ["放心", "你是给我喂 token 的", "留着你还有用喵"],
  );
  assert.deepEqual(
    splitSpeakSegments("开源自己部署才是它的主场，API 这边就是来陪跑的～"),
    ["开源自己部署才是它的主场", "API 这边就是来陪跑的"],
  );
  assert.deepEqual(splitSpeakSegments("一 二 三 四 五"), ["一", "二", "三", "四", "五"]);
  assert.deepEqual(splitSpeakSegments("12:30 见，GPT-5 别迟到"), ["12:30", "见", "GPT-5", "别迟到"]);
  assert.deepEqual(
    splitSpeakSegments("这视频绝了 https://www.bilibili.com/video/BV1xx411c7mD 快去看"),
    ["这视频绝了", "https://www.bilibili.com/video/BV1xx411c7mD", "快去看"],
  );
});

test("自由拍字数上限：FREE_SPEAK_MAX_CHARS=40、链接豁免、按码点计数、逐条列出全部超限气泡", () => {
  assert.equal(FREE_SPEAK_MAX_CHARS, 40);
  // 链接整体豁免：抹掉 URL 后再 trim
  assert.equal(countFreeSpeakChars("这视频绝了 https://www.bilibili.com/video/BV1xx411c7mD 快去看"), 10);
  assert.equal(countFreeSpeakChars("  字  "), 1, "首尾空白不计入");
  // Unicode 码点计数：代理对的 emoji / 扩展汉字各算 1
  assert.equal(countFreeSpeakChars("😀😀😀"), 3);
  assert.equal(countFreeSpeakChars("𠮷𠮷"), 2);
  assert.equal(countFreeSpeakChars("字".repeat(40)), 40);
  assert.equal(countFreeSpeakChars("字".repeat(41)), 41);

  // 40 字边界放行、41 字超限；单条超限
  assert.deepEqual(findFreeSpeakTooLongBubbles(["字".repeat(40)]), []);
  assert.deepEqual(findFreeSpeakTooLongBubbles(["字".repeat(41)]), [
    { index: 0, preview: `${"字".repeat(10)}…`, length: 41 },
  ]);
  // 多条同时超限：全部收集，index 为 0-based 全局下标
  assert.deepEqual(
    findFreeSpeakTooLongBubbles(["短", "字".repeat(41), "也短", "字".repeat(45)]),
    [
      { index: 1, preview: `${"字".repeat(10)}…`, length: 41 },
      { index: 3, preview: `${"字".repeat(10)}…`, length: 45 },
    ],
  );
  // preview：压平空白后取前 10 码点加省略号；不足 10 码点原样（用 maxChars 覆盖出一个短超限项）
  assert.equal(findFreeSpeakTooLongBubbles(["短\n句 ".repeat(11)])[0]?.preview, "短 句 短 句 短 …");
  assert.equal(findFreeSpeakTooLongBubbles(["一二三四五六七八九十".repeat(5)])[0]?.preview, "一二三四五六七八九十…");
  assert.deepEqual(findFreeSpeakTooLongBubbles(["短句"], 1), [{ index: 0, preview: "短句", length: 2 }]);
  // 上限可覆盖；带长链接但正文不超限放行
  assert.deepEqual(findFreeSpeakTooLongBubbles(["字".repeat(41)], 50), []);
  assert.deepEqual(findFreeSpeakTooLongBubbles(["这视频绝了 https://www.bilibili.com/video/BV1xx411c7mD 快去看"]), []);
});
