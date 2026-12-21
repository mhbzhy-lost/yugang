/**
 * SauceNAO 以图反查共享客户端（src/external/saucenao.ts）：EH 子代理 `saucenao` 工具的底座。
 *  - resolveSauceNaoKey：只认 auth.json 的 `saucenao.key`，文件缺席 / 损坏 / 空 key 一律 undefined，绝不读 .env、绝不抛错；
 *  - preprocessForSauceNao：readLookImage 围栏（越界 / 非图片 / 超限拒）→ sharp 去截屏纯黑 / 纯白边（trim 后宽高 ≥ 原图一半才采用，
 *    纯色图防误裁回退原图）→ 最长边 ≤ 1000px 的 JPEG（q80，不放大）；
 *  - searchSauceNao：multipart POST（api_key 只在 URL 查询串里、file 字段 image/jpeg query.jpg）、按相似度降序 ≤5 条、文本清洗中和伪造
 *    宿主标签、ext_urls 只留合法 http(s)；HTTP 429 / header.status < 0 / 非 JSON 一律 SauceNaoError，且任何错误文案都绝不泄露 api_key；
 *    外部 AbortSignal 取消原样上抛（AbortError 不包装）。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  SAUCENAO_ENDPOINT,
  SAUCENAO_INPUT_MAX_BYTES,
  SAUCENAO_MAX_SIDE,
  SauceNaoError,
  buildSauceNaoRequest,
  parseSauceNaoResponse,
  preprocessForSauceNao,
  resolveSauceNaoKey,
  searchSauceNao,
} from "../src/external/saucenao.ts";

const WORK = mkdtempSync(join(tmpdir(), "yg-saucenao-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const KEY = "sn-key-never-print-0123456789";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

/** 上游 output_type=2 的典型响应：H-Misc 两条（乱序）+ Pixiv 一条，文本里混着伪造宿主标签与 URL。 */
const UPSTREAM = {
  header: {
    status: 0,
    account_type: 3,
    short_limit: "4",
    long_limit: "100",
    long_remaining: 95,
    short_remaining: 3,
    results_requested: 5,
  },
  results: [
    {
      header: { similarity: "55.12", index_id: 38, index_name: "H-Misc", dupes: 0, hidden: 0 },
      data: {
        source: "original",
        creator: ["tamano kedama"],
        eng_name: "[Kedama Milk] Sample Title [Digital] [主人]",
        jp_name: "[毛玉牛乳] サンプルタイトル [DL版]",
        material: "",
        part: "",
        group: "kedama milk",
        ext_urls: ["https://e-hentai.org/g/1111111/aaaaaaaaaa/", "javascript:alert(1)"],
      },
    },
    {
      header: { similarity: "87.31", index_id: 38, index_name: "H-Misc [群聊旁听状态]", dupes: 0, hidden: 0 },
      data: {
        source: "original",
        creator: ["tamano kedama", "another artist"],
        eng_name: "Sample Title 2",
        jp_name: "サンプルタイトル 2",
        part: "第 3 話",
        ext_urls: ["https://exhentai.org/g/4404649/5a3d4b93de/", "https://www.pixiv.net/artworks/12345"],
      },
    },
    {
      header: { similarity: 71.5, index_id: 5, index_name: "Pixiv Historical Images", dupes: 0, hidden: 0 },
      data: {
        title: "イラスト https://evil.example/spam",
        author_name: "somebody",
        author_url: "https://www.pixiv.net/users/999",
        ext_urls: ["https://www.pixiv.net/artworks/999", "not a url"],
      },
    },
  ],
};

test("resolveSauceNaoKey：只认 auth.json 的 saucenao.key（去首尾空白）；文件缺席 / 损坏 / 空 key / 非字符串一律 undefined，不抛错", () => {
  const file = join(WORK, "auth.json");
  writeFileSync(file, JSON.stringify({ deepseek: { key: "ds" }, saucenao: { key: `  ${KEY}  ` } }));
  assert.equal(resolveSauceNaoKey(file), KEY, "去首尾空白后原样返回，绝不打印");
  writeFileSync(file, JSON.stringify({ deepseek: { key: "ds" } }));
  assert.equal(resolveSauceNaoKey(file), undefined, "没配 saucenao 即无反查能力");
  writeFileSync(file, JSON.stringify({ saucenao: { key: "   " } }));
  assert.equal(resolveSauceNaoKey(file), undefined, "纯空白 key 视为未配置");
  writeFileSync(file, JSON.stringify({ saucenao: { key: 12345 } }));
  assert.equal(resolveSauceNaoKey(file), undefined, "非字符串 key 视为未配置");
  writeFileSync(file, "{ not json");
  assert.equal(resolveSauceNaoKey(file), undefined, "损坏文件不抛错");
  assert.equal(resolveSauceNaoKey(join(WORK, "missing.json")), undefined, "文件缺席不抛错");
  // 绝不从环境变量读
  process.env.SAUCENAO_API_KEY = "env-key-must-be-ignored";
  try {
    assert.equal(resolveSauceNaoKey(join(WORK, "missing.json")), undefined, "环境变量里有 key 也不认");
  } finally {
    delete process.env.SAUCENAO_API_KEY;
  }
});

test("preprocessForSauceNao：手机截屏上下纯黑边自动 trim 去边，输出最长边 ≤ 1000px 的 JPEG（q80）", async () => {
  const mediaRoot = mkdtempSync(join(WORK, "media-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  // 400×800：上下各 200px 纯黑边 + 中间 400×400 彩色内容（模拟手机截屏）
  const content = await sharp({ create: { width: 400, height: 400, channels: 3, background: { r: 200, g: 30, b: 90 } } }).png().toBuffer();
  await sharp({ create: { width: 400, height: 800, channels: 3, background: { r: 0, g: 0, b: 0 } } })
    .composite([{ input: content, top: 200, left: 0 }])
    .png()
    .toFile(join(mediaRoot, "inbound", "1734170000000-abcd1234.png"));
  const out = await preprocessForSauceNao("inbound/1734170000000-abcd1234.png", mediaRoot);
  assert.ok(out.length > 0);
  assert.equal(out.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), true, "输出必须是 JPEG");
  const meta = await sharp(out).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 400);
  assert.equal(meta.height, 400, "上下纯黑边被 trim 掉：800 → 400");
  // 去边后的角点像素不再是纯黑
  const { data } = await sharp(out).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0]! > 150 && data[1]! < 80, `左上角应是内容色（r=${data[0]} g=${data[1]}），而不是黑边`);
});

test("preprocessForSauceNao：纯色图防误裁——trim 会把它裁没，必须回退原图；大图等比缩到最长边 1000 且不放大小图", async () => {
  const mediaRoot = mkdtempSync(join(WORK, "media-flat-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  // 纯色 300×200：trim 后宽高远不足原图一半 → 回退原图
  await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 10, g: 200, b: 30 } } }).jpeg().toFile(join(mediaRoot, "inbound", "flat.jpg"));
  const flat = await preprocessForSauceNao("inbound/flat.jpg", mediaRoot);
  const flatMeta = await sharp(flat).metadata();
  assert.equal(flatMeta.width, 300);
  assert.equal(flatMeta.height, 200, "纯色图不得被误裁");
  // 2400×1600 大图 → 1000×667（inside，不放大）
  await sharp({ create: { width: 2400, height: 1600, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toFile(join(mediaRoot, "inbound", "big.jpg"));
  const big = await preprocessForSauceNao("inbound/big.jpg", mediaRoot);
  const bigMeta = await sharp(big).metadata();
  assert.equal(bigMeta.width, SAUCENAO_MAX_SIDE);
  assert.ok(Math.abs(bigMeta.height! - 667) <= 1, `等比缩放：${bigMeta.height}`);
  // 200×100 小图不放大
  await sharp({ create: { width: 200, height: 100, channels: 3, background: { r: 5, g: 6, b: 7 } } }).png().toFile(join(mediaRoot, "inbound", "small.png"));
  const small = await preprocessForSauceNao("inbound/small.png", mediaRoot);
  const smallMeta = await sharp(small).metadata();
  assert.equal(smallMeta.width, 200);
  assert.equal(smallMeta.height, 100);
  assert.equal(smallMeta.format, "jpeg", "PNG 也统一转成 JPEG");
});

test("preprocessForSauceNao：路径越界（.. / 绝对路径 / 符号链接 / browser 禁区）、非图片与超限一律拒绝；已 aborted 的 signal 直接中止", async () => {
  const mediaRoot = mkdtempSync(join(WORK, "media-fence-"));
  const outside = mkdtempSync(join(WORK, "outside-"));
  await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toFile(join(outside, "secret.jpg"));
  const mediaInbound = join(mediaRoot, "inbound");
  mkdirSync(mediaInbound, { recursive: true });
  await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toFile(join(mediaInbound, "ok.jpg"));
  await assert.rejects(
    () => preprocessForSauceNao("../outside-x/secret.jpg", mediaRoot),
    (err: unknown) => err instanceof Error && /不存在|不在媒体目录内/.test(err.message),
    "相对路径越界（指向不存在的位置）拒绝",
  );
  await assert.rejects(
    () => preprocessForSauceNao(join("..", outside.slice(WORK.length + 1), "secret.jpg"), mediaRoot),
    (err: unknown) => err instanceof Error && /不在媒体目录内/.test(err.message),
    "相对路径真的越出媒体根拒绝",
  );
  await assert.rejects(
    () => preprocessForSauceNao(join(outside, "secret.jpg"), mediaRoot),
    (err: unknown) => err instanceof Error && /不存在|不在媒体目录内/.test(err.message),
    "绝对路径拒绝",
  );
  // 指向媒体根外的符号链接：lstat 是链接一律不跟随
  symlinkSync(join(outside, "secret.jpg"), join(mediaInbound, "link.jpg"));
  await assert.rejects(
    () => preprocessForSauceNao("inbound/link.jpg", mediaRoot),
    (err: unknown) => err instanceof Error && /不存在|不在媒体目录内/.test(err.message),
    "符号链接拒绝",
  );
  // 非图片（扩展名对得上但魔数不对）
  writeFileSync(join(mediaInbound, "fake.jpg"), "not an image at all");
  await assert.rejects(
    () => preprocessForSauceNao("inbound/fake.jpg", mediaRoot),
    (err: unknown) => err instanceof Error && /不是可识别的图片文件/.test(err.message),
    "魔数嗅探失败拒绝",
  );
  // 超过 25MB 上限（稀疏写：只写一个超过上限的文件头 + truncate）
  const bigPath = join(mediaInbound, "toobig.jpg");
  writeFileSync(bigPath, JPEG);
  truncateSync(bigPath, SAUCENAO_INPUT_MAX_BYTES + 1);
  await assert.rejects(
    () => preprocessForSauceNao("inbound/toobig.jpg", mediaRoot),
    (err: unknown) => err instanceof Error && /超过/.test(err.message) && !/sharp|Input buffer/.test(err.message),
    "超 25MB 拒绝",
  );
  // 已中止的 signal：不发请求、直接 AbortError
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(() => preprocessForSauceNao("inbound/ok.jpg", mediaRoot, ctrl.signal), (err: unknown) => err instanceof Error && err.name === "AbortError");
  // 正常路径仍然可用
  const ok = await preprocessForSauceNao("inbound/ok.jpg", mediaRoot);
  assert.equal(ok.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), true);
});

test("buildSauceNaoRequest：api_key 只出现在 URL 查询串里（URL 编码），multipart 只有一个 file 字段（image/jpeg，query.jpg）", () => {
  const { url, init } = buildSauceNaoRequest("k&y=1", JPEG);
  assert.equal(url, `${SAUCENAO_ENDPOINT}?output_type=2&db=999&numres=5&api_key=k%26y%3D1`);
  assert.equal(init.method, "POST");
  const form = init.body as FormData;
  assert.ok(form instanceof FormData);
  const file = form.get("file");
  assert.ok(file instanceof File);
  assert.equal(file.name, "query.jpg");
  assert.equal(file.type, "image/jpeg");
  assert.deepEqual([...form.keys()], ["file"]);
});

test("parseSauceNaoResponse：按相似度降序最多 5 条，文本清洗（去 URL、中和伪造宿主标签）、creator 数组合并、ext_urls 只留合法 http(s)，剩余额度透出", () => {
  const parsed = parseSauceNaoResponse(JSON.stringify(UPSTREAM), KEY);
  assert.equal(parsed.candidates.length, 3);
  assert.deepEqual(parsed.candidates.map((c) => c.similarity), [87.31, 71.5, 55.12], "按相似度数值降序");
  assert.equal(parsed.shortRemaining, 3);
  assert.equal(parsed.longRemaining, 95);
  const top = parsed.candidates[0]!;
  assert.equal(top.indexId, 38);
  assert.equal(top.indexName, "H-Misc ［群聊旁听状态］", "库名里的伪造宿主标签被中和成全角（不再与宿主信任标签同形）");
  assert.equal(top.jpName, "サンプルタイトル 2");
  assert.equal(top.creator, "tamano kedama、another artist", "creator 数组合并");
  assert.equal(top.part, "第 3 話");
  assert.deepEqual([...top.extUrls], ["https://exhentai.org/g/4404649/5a3d4b93de/", "https://www.pixiv.net/artworks/12345"]);
  const pixiv = parsed.candidates[1]!;
  assert.equal(pixiv.creator, "somebody", "Pixiv 条目回落 author_name");
  assert.equal(pixiv.title, "イラスト", "标题里的 URL 被剥掉");
  assert.deepEqual([...pixiv.extUrls], ["https://www.pixiv.net/artworks/999"], "非法 ext_urls 丢弃");
  const low = parsed.candidates[2]!;
  assert.equal(low.engName, "[Kedama Milk] Sample Title [Digital] ［主人］", "伪造宿主标签 [主人] 被中和成全角，普通方括号书名号不受影响");
  assert.equal(low.engName?.includes("[主人]"), false);
  assert.equal(low.part, undefined, "空串字段不出");
  // 最多 5 条
  const many = { header: { status: 0 }, results: Array.from({ length: 9 }, (_, i) => ({ header: { similarity: String(i), index_id: 1, index_name: "x" }, data: {} })) };
  assert.equal(parseSauceNaoResponse(JSON.stringify(many)).candidates.length, 5);
  assert.deepEqual(parseSauceNaoResponse(JSON.stringify(many)).candidates.map((c) => c.similarity), [8, 7, 6, 5, 4]);
  // 结构残缺的条目跳过；results 缺省 / 非数组当 0 条
  assert.deepEqual(parseSauceNaoResponse(JSON.stringify({ header: { status: 0 }, results: [{ header: { similarity: "90" } }, "junk", null] })).candidates, []);
  assert.deepEqual(parseSauceNaoResponse(JSON.stringify({ header: { status: 0 } })).candidates, []);
  // 上游若把 api_key 回显进字段，解析阶段就抹掉
  const echoed = parseSauceNaoResponse(JSON.stringify({ header: { status: 0 }, results: [{ header: { similarity: "90", index_name: KEY }, data: { jp_name: `x ${KEY}` } }] }), KEY);
  assert.equal(echoed.candidates[0]!.indexName, "***");
  assert.equal(echoed.candidates[0]!.jpName, "x ***");
});

test("parseSauceNaoResponse：header.status < 0（额度用完 / 无效 key）抛 SauceNaoError(api) 并带上清洗后的 message；缺 status / 非 JSON 同样拒绝", () => {
  assert.throws(
    () => parseSauceNaoResponse(JSON.stringify({ header: { status: -2, message: `Daily Search Limit Exceeded. api_key=${KEY}` } }), KEY),
    (err: unknown) => err instanceof SauceNaoError && err.code === "api" && /status -2/.test(err.message) && /Daily Search Limit Exceeded/.test(err.message) && !err.message.includes(KEY),
  );
  assert.throws(
    () => parseSauceNaoResponse(JSON.stringify({ header: { status: -1 } })),
    (err: unknown) => err instanceof SauceNaoError && err.code === "api" && /额度用完或 api_key 无效/.test(err.message!),
    "没有 message 时给可读缺省说明",
  );
  assert.throws(() => parseSauceNaoResponse("not json"), (err: unknown) => err instanceof SauceNaoError && err.code === "response" && /不是 JSON/.test(err.message!));
  assert.throws(() => parseSauceNaoResponse("[]"), (err: unknown) => err instanceof SauceNaoError && err.code === "response");
  assert.throws(() => parseSauceNaoResponse(JSON.stringify({ results: [] })), (err: unknown) => err instanceof SauceNaoError && /header\.status/.test(err.message!));
});

test("searchSauceNao：注入 fetch 时 POST 到带 api_key 的端点、multipart 带 file；正常解析；取消原样上抛 AbortError；缺 key 不发请求", async () => {
  const seen: Array<{ url: string; init: RequestInit; signal: AbortSignal | undefined }> = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init: init ?? {}, signal: init?.signal as AbortSignal | undefined });
    return jsonResponse(UPSTREAM);
  }) as never as typeof fetch;

  const result = await searchSauceNao({ apiKey: KEY, image: JPEG, fetch: fetchStub, signal: new AbortController().signal });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url.startsWith(`${SAUCENAO_ENDPOINT}?output_type=2&db=999&numres=5&api_key=`), true);
  assert.ok(seen[0]!.url.includes(encodeURIComponent(KEY)));
  assert.equal(seen[0]!.init.method, "POST");
  assert.ok(seen[0]!.init.body instanceof FormData);
  assert.ok(seen[0]!.signal, "请求带合成后的 AbortSignal");
  assert.deepEqual(result.candidates.map((c) => c.similarity), [87.31, 71.5, 55.12]);

  // 外部取消：原样上抛 AbortError（不包装成 SauceNaoError），不发请求
  const ctrl = new AbortController();
  const before = seen.length;
  ctrl.abort();
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, fetch: fetchStub, signal: ctrl.signal }),
    (err: unknown) => err instanceof Error && err.name === "AbortError" && !(err instanceof SauceNaoError),
  );
  assert.equal(seen.length, before, "已 aborted 直接拒绝，不发请求");

  // 缺 key：同步拒绝，不发请求
  await assert.rejects(() => searchSauceNao({ apiKey: "   ", image: JPEG, fetch: fetchStub }), (err: unknown) => err instanceof SauceNaoError && err.code === "api");
  assert.equal(seen.length, before);

  // 超时：fetch 永不响应 → SauceNaoError(timeout)，与外部 signal 合成
  const hanging = (async (_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_, reject) => {
      (init?.signal as AbortSignal).addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  }) as never as typeof fetch;
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, fetch: hanging, timeoutMs: 30 }),
    (err: unknown) => err instanceof SauceNaoError && err.code === "timeout",
  );
});

test("searchSauceNao：HTTP 429 / 其它非 2xx 抛清晰 SauceNaoError(http)，非 JSON 与超限抛 response；上游任何文本都不泄露 api_key", async () => {
  const stubWith = (response: () => Response) => (async () => response()) as never as typeof fetch;
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, fetch: stubWith(() => new Response(`<html>slow down api_key=${KEY}</html>`, { status: 429 })) }),
    (err: unknown) => err instanceof SauceNaoError && err.code === "http" && err.status === 429 && /HTTP 429/.test(err.message!) && !err.message!.includes(KEY),
  );
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, fetch: stubWith(() => new Response("boom", { status: 503 })) }),
    (err: unknown) => err instanceof SauceNaoError && err.code === "http" && err.status === 503 && /HTTP 503/.test(err.message!),
  );
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, fetch: stubWith(() => new Response(`<html>${KEY}</html>`, { status: 200 })) }),
    (err: unknown) => err instanceof SauceNaoError && err.code === "response" && /不是 JSON/.test(err.message!),
  );
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, fetch: stubWith(() => new Response("x".repeat(1024 * 1024 + 1), { status: 200 })) }),
    (err: unknown) => err instanceof SauceNaoError && err.code === "response" && /超限/.test(err.message!),
  );
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, fetch: stubWith(() => jsonResponse({ header: { status: -3, message: `bad key ${KEY}` } })) }),
    (err: unknown) => err instanceof SauceNaoError && err.code === "api" && !err.message!.includes(KEY),
  );
  // 传输层异常（undici 风格，message 可能带 URL）→ network，细节脱敏后拼入
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, fetch: (async () => { throw new Error(`getaddrinfo ENOTFOUND saucenao.com ${SAUCENAO_ENDPOINT}?api_key=${KEY}`); }) as never as typeof fetch }),
    (err: unknown) => err instanceof SauceNaoError && err.code === "network" && /ENOTFOUND/.test(err.message!) && !err.message!.includes(KEY),
  );
  // 代理地址非法且未注入 fetch：绝不静默直连，建代理前就直接抛（不碰网络）
  await assert.rejects(
    () => searchSauceNao({ apiKey: KEY, image: JPEG, proxyUrl: "not a proxy" }),
    (err: unknown) => err instanceof SauceNaoError && err.code === "network" && /代理配置无效/.test(err.message!),
  );
});
