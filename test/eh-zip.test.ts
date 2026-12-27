/**
 * eh_browse `pack` 的零依赖 ZIP 打包器（src/tools/eh_browse/zip.ts）：
 *  - 标准 STORE 模式布局逐字段校验（Local File Header / Central Directory / EOCD 的签名、标志位、方法、CRC-32、大小、偏移）；
 *  - 系统 `unzip -t` 与 `unzip -p` 交叉验证：完整无损、解出的字节与原始数据逐字节一致、文件顺序 = 输入顺序；
 *  - estimateStoreZipSize 与 buildStoreZip 产物的 Buffer.byteLength 精确一致（空列表 = 22 字节 EOCD、单文件、多文件、UTF-8 文件名）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32 } from "node:zlib";
import { buildStoreZip, dosDateTime, estimateStoreZipSize, generateZipPassword, ZIP_ENCRYPTION_HEADER_SIZE } from "../src/tools/eh_browse/zip.ts";

const UNZIP = spawnSync("unzip", ["-v"], { encoding: "utf8" });
const HAS_UNZIP = UNZIP.error === undefined && UNZIP.status === 0;

/** 极简 ZIP 读取器：按 STORE 布局把 Local File Header / Central Directory / EOCD 全部读出来，逐字段断言用。 */
function parseStoreZip(buf: Buffer) {
  const entries: Array<{ name: string; data: Buffer; crc: number; offset: number; flags: number; method: number; versionNeeded: number; time: number; date: number }> = [];
  let offset = 0;
  while (offset + 4 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const versionNeeded = buf.readUInt16LE(offset + 4);
    const flags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    const time = buf.readUInt16LE(offset + 10);
    const date = buf.readUInt16LE(offset + 12);
    const crc = buf.readUInt32LE(offset + 14);
    const compressed = buf.readUInt32LE(offset + 18);
    const uncompressed = buf.readUInt32LE(offset + 22);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    assert.equal(compressed, uncompressed, "STORE：压缩前后大小必须相等");
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    assert.equal(crc, crc32(buf.subarray(offset + 30 + nameLen + extraLen, offset + 30 + nameLen + extraLen + uncompressed)), "Local 头里的 CRC-32 必须等于数据的 CRC-32");
    const dataStart = offset + 30 + nameLen + extraLen;
    entries.push({ name, data: buf.subarray(dataStart, dataStart + uncompressed), crc, offset, flags, method, versionNeeded, time, date });
    offset = dataStart + uncompressed;
  }
  const central: Array<{ name: string; crc: number; offset: number; flags: number; method: number; versionMadeBy: number; externalAttrs: number }> = [];
  const centralStart = offset;
  while (offset + 4 <= buf.length && buf.readUInt32LE(offset) === 0x02014b50) {
    const versionMadeBy = buf.readUInt16LE(offset + 4);
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compressed = buf.readUInt32LE(offset + 20);
    const uncompressed = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const externalAttrs = buf.readUInt32LE(offset + 38);
    const localOffset = buf.readUInt32LE(offset + 42);
    assert.equal(compressed, uncompressed);
    assert.equal(extraLen, 0);
    assert.equal(commentLen, 0);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    central.push({ name, crc, offset: localOffset, flags, method, versionMadeBy, externalAttrs });
    offset += 46 + nameLen;
  }
  const centralSize = offset - centralStart;
  assert.equal(buf.readUInt32LE(offset), 0x06054b50, "EOCD 签名");
  const eocd = {
    disk: buf.readUInt16LE(offset + 4),
    centralDisk: buf.readUInt16LE(offset + 6),
    entriesOnDisk: buf.readUInt16LE(offset + 8),
    entriesTotal: buf.readUInt16LE(offset + 10),
    centralSize: buf.readUInt32LE(offset + 12),
    centralOffset: buf.readUInt32LE(offset + 16),
    commentLen: buf.readUInt16LE(offset + 20),
  };
  assert.equal(offset + 22, buf.length, "EOCD 之后不应有多余字节");
  return { entries, central, eocd, centralSize, centralStart };
}

test("buildStoreZip：标准 STORE 布局逐字段正确（UTF-8 标志、方法 0、CRC-32、大小 / 偏移、中央目录与 EOCD），文件顺序 = 输入顺序", () => {
  const a = Buffer.from("hello page one", "utf8");
  const b = Buffer.alloc(0);
  const c = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(5000, 0x37)]);
  const fixed = new Date(2026, 11, 21, 13, 24, 45);
  const zip = buildStoreZip([{ name: "0001.jpg", data: a }, { name: "0002.png", data: b }, { name: "页3.webp", data: c }], fixed);
  const parsed = parseStoreZip(zip);

  assert.deepEqual(parsed.entries.map((e) => e.name), ["0001.jpg", "0002.png", "页3.webp"], "顺序保持输入顺序");
  assert.ok(parsed.entries[0]!.data.equals(a), "数据逐字节一致");
  assert.ok(parsed.entries[1]!.data.equals(b), "空文件照常入包");
  assert.ok(parsed.entries[2]!.data.equals(c));
  assert.deepEqual(parsed.entries.map((e) => e.crc), [crc32(a), crc32(b), crc32(c)]);
  for (const entry of parsed.entries) {
    assert.equal(entry.flags, 0x0800, "general purpose bit flag 置 UTF-8 位");
    assert.equal(entry.method, 0, "STORE");
    assert.equal(entry.versionNeeded, 20);
    const { time, date } = dosDateTime(fixed);
    assert.equal(entry.time, time, "DOS 时间");
    assert.equal(entry.date, date, "DOS 日期");
  }
  // 中央目录：每条与本地头一一对应、偏移正确、Unix 0644 普通文件属性
  assert.equal(parsed.central.length, 3);
  parsed.central.forEach((cd, i) => {
    const local = parsed.entries[i]!;
    assert.equal(cd.name, local.name);
    assert.equal(cd.crc, local.crc);
    assert.equal(cd.offset, local.offset, "中央目录里的本地头偏移");
    assert.equal(cd.flags, 0x0800);
    assert.equal(cd.method, 0);
    assert.equal(cd.versionMadeBy, (3 << 8) | 20, "Unix · PKZIP 2.0");
    assert.equal(cd.externalAttrs, (0o100644 << 16) >>> 0, "普通文件 0644");
  });
  // EOCD
  assert.deepEqual(parsed.eocd, { disk: 0, centralDisk: 0, entriesOnDisk: 3, entriesTotal: 3, centralSize: parsed.centralSize, centralOffset: parsed.centralStart, commentLen: 0 });
  assert.equal(parsed.centralStart, parsed.entries[2]!.offset + 30 + Buffer.byteLength("页3.webp") + c.byteLength, "中央目录紧跟最后一个本地文件");
});

test("estimateStoreZipSize：与 buildStoreZip 实际 Buffer.byteLength 精确一致（空列表 22 字节 EOCD / 单文件 / 多文件 / UTF-8 文件名 / 大文件）", () => {
  const cases: Array<Array<{ name: string; data: Buffer }>> = [
    [],
    [{ name: "0001.jpg", data: Buffer.from("x") }],
    [{ name: "0001.jpg", data: Buffer.alloc(2000, 1) }, { name: "0002.png", data: Buffer.alloc(3000, 2) }, { name: "0003.jpg", data: Buffer.alloc(0) }],
    [{ name: "第 1 页（封面）.jpg", data: Buffer.from("utf8 名字也算字节数", "utf8") }, { name: "a".repeat(200), data: Buffer.alloc(12 * 1024 * 1024, 7) }],
    [{ name: "big.jpg", data: Buffer.alloc(30 * 1024 * 1024 - 1024, 9) }],
  ];
  for (const entries of cases) {
    const estimated = estimateStoreZipSize(entries.map((e) => ({ name: e.name, byteLength: e.data.byteLength })));
    const actual = buildStoreZip(entries).byteLength;
    assert.equal(estimated, actual, `entries=${entries.length}`);
  }
  assert.equal(estimateStoreZipSize([]), 22, "空列表只有一个 EOCD");
  assert.equal(buildStoreZip([]).byteLength, 22);
  // 单条精确公式：30（本地头）+ 名字 + 数据 + 46（中央目录头）+ 名字 + 22（EOCD）
  assert.equal(estimateStoreZipSize([{ name: "0001.jpg", byteLength: 100 }]), 30 + 8 + 100 + 46 + 8 + 22);
  // 入包前预判语义：加上第二页后的总量严格大于只装第一页
  const one = estimateStoreZipSize([{ name: "0001.jpg", byteLength: 1000 }]);
  const two = estimateStoreZipSize([{ name: "0001.jpg", byteLength: 1000 }, { name: "0002.jpg", byteLength: 1000 }]);
  assert.ok(two > one && one < two);
});

test("dosDateTime：标准 DOS 日期时间（本地时区、2 秒精度、年份夹紧到 1980–2107）", () => {
  const d = dosDateTime(new Date(2026, 11, 21, 13, 24, 45));
  assert.equal(d.time, (13 << 11) | (24 << 5) | 22, "秒 / 2 向下取整");
  assert.equal(d.date, ((2026 - 1980) << 9) | (12 << 5) | 21);
  const low = dosDateTime(new Date(1900, 0, 1, 0, 0, 0));
  assert.equal(low.date, (0 << 9) | (1 << 5) | 1, "1980 以前夹到 1980");
  const high = dosDateTime(new Date(2200, 11, 31, 23, 59, 59));
  assert.equal(high.date, ((2107 - 1980) << 9) | (12 << 5) | 31, "2107 以后夹到 2107");
  assert.equal(high.time, (23 << 11) | (59 << 5) | 29);
  for (let i = 0; i < 50; i += 1) {
    const rand = new Date(1980 + Math.floor(Math.random() * 128), Math.floor(Math.random() * 12), 1 + Math.floor(Math.random() * 28), Math.floor(Math.random() * 24), Math.floor(Math.random() * 60), Math.floor(Math.random() * 60));
    const { time, date } = dosDateTime(rand);
    assert.ok(time >= 0 && time <= 0xffff && date >= 0 && date <= 0xffff, "两个字段都落在 uint16 内");
  }
});

test("buildStoreZip：超限输入直接抛错，绝不产出截断 / 损坏的 ZIP", () => {
  assert.throws(() => buildStoreZip([{ name: "x", data: { byteLength: 0x1_0000_0000 } as Buffer }]), /over 4 GiB/);
  assert.throws(() => buildStoreZip([{ name: "a".repeat(70_000), data: Buffer.alloc(1) }]), /name over 65535/);
});

test("buildStoreZip：系统 unzip -t 完整无损、unzip -p 解出的字节与原始数据一致（跨实现交叉验证）", (t) => {
  if (!HAS_UNZIP) {
    t.skip("系统没有 unzip，跳过交叉验证（上面的结构校验已覆盖）");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "yg-eh-zip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pages = Array.from({ length: 12 }, (_, i) => ({
    name: `${String(i + 1).padStart(4, "0")}.${i % 3 === 0 ? "png" : "jpg"}`,
    data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1024 * (i + 1) + i, i + 1)]),
  }));
  const file = join(dir, "eh-4404649-p1-12.zip");
  writeFileSync(file, buildStoreZip(pages));

  const integrity = spawnSync("unzip", ["-t", file], { encoding: "utf8" });
  assert.equal(integrity.status, 0, `unzip -t 应通过：${integrity.stderr ?? ""}${integrity.stdout ?? ""}`);
  assert.match(`${integrity.stdout}${integrity.stderr}`, /No errors detected/);
  for (const page of pages) assert.match(integrity.stdout, new RegExp(`testing:?\\s+${page.name.replace(/[.]/g, "\\.")}\\s+OK`, "i"));

  const list = spawnSync("unzip", ["-Z1", file], { encoding: "utf8" });
  assert.equal(list.status, 0);
  assert.deepEqual(list.stdout.split("\n").filter(Boolean), pages.map((p) => p.name), "unzip 列出的文件顺序 = 输入顺序");

  for (const page of pages) {
    const extracted = spawnSync("unzip", ["-p", file, page.name]);
    assert.equal(extracted.status, 0);
    assert.ok(extracted.stdout.equals(page.data), `${page.name} 解出的字节应与原始数据一致`);
  }

  // 空列表：只有一个 EOCD（合法的空归档）。Info-ZIP unzip 对空 zip 习惯性回 exit 1 + "zipfile is empty" 告警，条目列表应为空
  const empty = join(dir, "empty.zip");
  writeFileSync(empty, buildStoreZip([]));
  const emptyList = spawnSync("unzip", ["-Z1", empty], { encoding: "utf8" });
  const emptyOut = `${emptyList.stdout}${emptyList.stderr}`.trim();
  assert.ok(emptyOut === "" || /empty/i.test(emptyOut), `unzip 应识别为空归档：status=${emptyList.status} ${emptyOut}`);
  assert.doesNotMatch(emptyOut, /\.(?:jpg|png|cbz)/i, "空 zip 没有条目");

  // .cbz 只是改了后缀的 zip：同样的字节换个名字，解压器照样认
  const cbz = join(dir, "eh-4404649-p1-12.cbz");
  writeFileSync(cbz, buildStoreZip(pages));
  const cbzTest = spawnSync("unzip", ["-t", cbz], { encoding: "utf8" });
  assert.equal(cbzTest.status, 0);
  assert.match(cbzTest.stdout, /No errors detected/);
});

test("buildStoreZip（加密 ZipCrypto）：置位加密标志 0x0001、每条目 +12 字节头、python3 zipfile 与 unzip -P 交叉解密逐字节一致、错密码拒绝", (t) => {
  const pwd = generateZipPassword();
  assert.match(pwd, /^[a-z2-9]{8}$/);
  const pages = [
    { name: "0001.jpg", data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4096, 0x5a)]) },
    { name: "0002.png", data: Buffer.from("PNG-sample-payload-for-zipcrypto", "utf8") },
    { name: "0003.bin", data: Buffer.alloc(0) },
  ];
  const zip = buildStoreZip(pages, { password: pwd });
  const expected = estimateStoreZipSize(pages.map((p) => ({ name: p.name, byteLength: p.data.byteLength })), { encrypted: true });
  assert.equal(zip.byteLength, expected, "加密 zip 长度与 estimateStoreZipSize({ encrypted: true }) 精确一致");
  assert.equal(zip.readUInt16LE(6), 0x0801, "Local Header flag 必须置位 UTF-8 | ENCRYPTED (0x0801)");
  assert.equal(zip.readUInt32LE(18), pages[0]!.data.byteLength + ZIP_ENCRYPTION_HEADER_SIZE, "compressedSize = raw + 12B 加密头");
  assert.equal(zip.readUInt32LE(22), pages[0]!.data.byteLength, "uncompressedSize 仍为明文长度");
  // 明文图片魔数与样本串绝不应裸露在密文 zip 中
  assert.equal(zip.includes(Buffer.from("PNG-sample-payload-for-zipcrypto", "utf8")), false, "密文中不得出现明文载荷");

  const dir = mkdtempSync(join(tmpdir(), "yg-eh-zip-enc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "encrypted.zip");
  writeFileSync(file, zip);

  // 用 python3 标准库 zipfile 交叉验证（支持传统 ZipCrypto）
  const py = spawnSync("python3", [
    "-c",
    `
import sys, zipfile, hashlib
path, pwd = sys.argv[1], sys.argv[2].encode("utf-8")
with zipfile.ZipFile(path, "r") as zf:
    assert zf.namelist() == ["0001.jpg", "0002.png", "0003.bin"]
    for name in zf.namelist():
        data = zf.read(name, pwd=pwd)
        print(name, len(data), hashlib.sha256(data).hexdigest())
    try:
        zf.read("0001.jpg", pwd=b"wrongpwd")
        sys.exit(2)
    except RuntimeError:
        print("WRONG_PWD_REJECTED")
`,
    file,
    pwd,
  ], { encoding: "utf8" });
  assert.equal(py.status, 0, `python3 zipfile 校验失败：${py.stderr ?? ""}${py.stdout ?? ""}`);
  assert.match(py.stdout, /WRONG_PWD_REJECTED/);
  assert.match(py.stdout, /0001\.jpg 4100 /);
  assert.match(py.stdout, /0002\.png 32 /);
  assert.match(py.stdout, /0003\.bin 0 /);

  if (HAS_UNZIP) {
    const ok = spawnSync("unzip", ["-P", pwd, "-t", file], { encoding: "utf8" });
    assert.equal(ok.status, 0, `unzip -P 正确密码应通过：${ok.stderr ?? ""}${ok.stdout ?? ""}`);
    const bad = spawnSync("unzip", ["-P", "wrongpwd", "-t", file], { encoding: "utf8" });
    assert.notEqual(bad.status, 0, "unzip -P 错误密码必须失败");
  }
});
