import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { BrowserClient, BrowserEhFetchRequest, BrowserEhFetchResult } from "../src/browser/client.ts";
import { seenLinksOf } from "../src/egress/seen-links.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { tryAcquireBrowserLock } from "../src/tools/browser-shared.ts";
import {
  buildEhSearchUrl,
  detectImageExtFromBytes,
  parseEhGalleryHtml,
  parseEhGalleryUrl,
  parseEhReaderHtml,
  parseEhReaderUrl,
  parseEhSearchHtml,
} from "../src/tools/eh_browse/parser.ts";
import { createEhBrowseTool } from "../src/tools/eh_browse/tool.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";

const ctx = {} as Context;

const SAMPLE_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const SAMPLE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const SAMPLE_WEBP = Buffer.from("52494646240000005745425056503820", "hex");
const SAMPLE_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");

const SEARCH_HTML = `<!doctype html><html><head><title>ExHentai.org</title></head><body>
<div class="searchtext"><p>Found 2,475,519 results.</p></div>
<table class="itg gltc">
  <tr>
    <td class="gl1c glcat"><div class="cn">Doujinshi</div></td>
    <td class="gl2c">
      <div class="glthumb"><img data-src="https://s.ehgt.org/t/11/22/thumb1.jpg" src="https://s.ehgt.org/t/11/22/thumb1.jpg" /></div>
      <div id="posted_4404649">2026-12-14 12:51</div>
    </td>
    <td class="gl3c glname">
      <a href="https://exhentai.org/g/4404649/5a3d4b93de/">
        <div class="glink">[Artist] Sample Title &amp; More https://evil.example/phish</div>
        <div><div class="gt" title="language:japanese">japanese</div><div class="gt" title="female:stockings">stockings</div></div>
      </a>
    </td>
    <td class="gl4c glhide"><div><a href="https://exhentai.org/uploader/Alice">Alice</a></div><div>24 pages</div></td>
  </tr>
</table>
</body></html>`;

const GALLERY_HTML = `<!doctype html><html><head><title>[Artist] Sample Title - ExHentai.org</title></head><body>
<div id="gd1"><div style="background:transparent url(https://s.ehgt.org/t/11/22/cover.jpg) 0 0 no-repeat"></div></div>
<div id="gd2"><h1 id="gn">[Artist] Sample Title</h1><h1 id="gj">[作者] サンプル</h1></div>
<div id="gdc"><div class="cs ct2">Doujinshi</div></div>
<div id="gdn"><a href="https://exhentai.org/uploader/Alice">Alice</a></div>
<div id="gdd"><table>
  <tr><td class="gdt1">Posted:</td><td class="gdt2">2026-12-14 12:51</td></tr>
  <tr><td class="gdt1">File Size:</td><td class="gdt2">42.5 MiB</td></tr>
  <tr><td class="gdt1">Length:</td><td class="gdt2">24 pages</td></tr>
</table></div>
<div id="rating_label">Average: 4.82</div>
<div id="taglist"><table>
  <tr><td class="tc">language:</td><td><div class="gt"><a href="#">japanese</a></div><div class="gt"><a href="#">translated</a></div></td></tr>
  <tr><td class="tc">female:</td><td><div class="gt"><a href="#">stockings</a></div></td></tr>
</table></div>
<div id="gdt">
  <a href="https://exhentai.org/s/abc123def0/4404649-1"><img alt="1" /></a>
  <a href="https://exhentai.org/s/abc123def1/4404649-2"><img alt="2" /></a>
  <a href="https://exhentai.org/s/abc123def2/4404649-3"><img alt="3" /></a>
</div>
</body></html>`;

const READER_HTML = `<!doctype html><html><head><title>[Artist] Sample Title</title></head><body>
<div id="i2"><div class="sn"><div><span>1</span> / <span>24</span></div></div></div>
<div id="i3"><a onclick="return load_image(2, 'abc123def1')" href="https://exhentai.org/s/abc123def1/4404649-2"><img id="img" src="https://abcd.hath.network:12345/h/deadbeef/keystamp=123-abc/001.jpg" /></a></div>
</body></html>`;

const READER_509_HTML = `<!doctype html><html><body>
<div id="i3"><img id="img" src="https://exhentai.org/img/509.gif" /></div>
</body></html>`;

test("eh_browse parser: URL 构造/解析、HTML 提取与图片魔数校验", () => {
  assert.equal(buildEhSearchUrl("exhentai", "frieren japanese"), "https://exhentai.org/?f_search=frieren+japanese");
  assert.equal(buildEhSearchUrl("e-hentai", ""), "https://e-hentai.org/");

  const g = parseEhGalleryUrl("https://exhentai.org/g/4404649/5a3d4b93de/?p=1");
  assert.deepEqual(g, {
    site: "exhentai",
    gid: "4404649",
    token: "5a3d4b93de",
    canonicalUrl: "https://exhentai.org/g/4404649/5a3d4b93de/",
  });
  assert.equal(parseEhGalleryUrl("https://example.com/g/4404649/5a3d4b93de/"), null);

  const r = parseEhReaderUrl("https://exhentai.org/s/abc123def2/4404649-3");
  assert.deepEqual(r, {
    site: "exhentai",
    ptoken: "abc123def2",
    gid: "4404649",
    page: 3,
    canonicalUrl: "https://exhentai.org/s/abc123def2/4404649-3",
  });

  const search = parseEhSearchHtml(SEARCH_HTML, 10);
  assert.equal(search.blocked, undefined);
  assert.equal(search.totalResultsText, "Found 2,475,519 results.");
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0]?.gid, "4404649");
  assert.equal(search.items[0]?.token, "5a3d4b93de");
  assert.equal(search.items[0]?.category, "Doujinshi");
  assert.equal(search.items[0]?.pages, 24);
  assert.equal(search.items[0]?.uploader, "Alice");
  assert.ok(search.items[0]?.tags.includes("language:japanese"));

  const ban = parseEhSearchHtml("Your IP address has been temporarily banned", 10);
  assert.ok(ban.blocked);

  const gallery = parseEhGalleryHtml(GALLERY_HTML, "https://exhentai.org/g/4404649/5a3d4b93de/");
  assert.equal(gallery.title, "[Artist] Sample Title");
  assert.equal(gallery.titleJpn, "[作者] サンプル");
  assert.equal(gallery.category, "Doujinshi");
  assert.equal(gallery.pages, 24);
  assert.equal(gallery.rating, "4.82");
  assert.equal(gallery.coverUrl, "https://s.ehgt.org/t/11/22/cover.jpg");
  assert.deepEqual(gallery.tags["language"], ["japanese", "translated"]);
  assert.equal(gallery.pageLinks.length, 3);
  assert.equal(gallery.pageLinks[2]?.page, 3);

  const reader = parseEhReaderHtml(READER_HTML);
  assert.equal(reader.imageUrl, "https://abcd.hath.network:12345/h/deadbeef/keystamp=123-abc/001.jpg");
  assert.equal(reader.page, 1);
  assert.equal(reader.totalPages, 24);
  assert.equal(reader.is509, false);

  const reader509 = parseEhReaderHtml(READER_509_HTML);
  assert.equal(reader509.is509, true);

  assert.equal(detectImageExtFromBytes(SAMPLE_JPG), "jpg");
  assert.equal(detectImageExtFromBytes(SAMPLE_PNG), "png");
  assert.equal(detectImageExtFromBytes(SAMPLE_WEBP), "webp");
  assert.equal(detectImageExtFromBytes(SAMPLE_GIF), "gif");
  assert.equal(detectImageExtFromBytes(Buffer.from("<html>no</html>")), null);
  assert.equal(detectImageExtFromBytes(Buffer.alloc(0)), null);
});

test("eh_browse 工具：search（seen-links 防洗白）、gallery（下封面）、page（画廊/直连阅读页落 eh/）与拒绝分支", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-tool-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));

  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  const manifest = manifests.get("eh_browse");
  assert.ok(manifest, "eh_browse manifest 必须存在");
  Object.assign(prompts.messages, manifest.messages);

  const fetchedUrls: string[] = [];
  let imageOverride: BrowserEhFetchResult | null = null;
  let readerHtmlOverride: string | null = null;

  const browserClient: BrowserClient = {
    async action() {
      throw new Error("should not call action");
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
    async ehFetch(req: BrowserEhFetchRequest): Promise<BrowserEhFetchResult> {
      fetchedUrls.push(`${req.mode}:${req.url}`);
      if (req.mode === "html") {
        if (req.url.includes("/s/")) {
          return { ok: true, status: 200, finalUrl: req.url, contentType: "text/html", bodyText: readerHtmlOverride ?? READER_HTML };
        }
        if (req.url.includes("/g/")) {
          return { ok: true, status: 200, finalUrl: req.url, contentType: "text/html", bodyText: GALLERY_HTML };
        }
        return { ok: true, status: 200, finalUrl: req.url, contentType: "text/html", bodyText: SEARCH_HTML };
      }
      if (imageOverride) return imageOverride;
      return {
        ok: true,
        status: 200,
        finalUrl: req.url,
        contentType: "image/jpeg",
        bodyBytes: SAMPLE_JPG,
        byteLength: SAMPLE_JPG.byteLength,
      };
    },
  };

  let enabled = true;
  const tool = createEhBrowseTool(manifest, {
    prompts,
    mediaRoot,
    browserEnabled: () => enabled,
    browserClient,
    sessionScopeOf: () => ({ chatKey: "qq:group:659976571", persona: "qwen" }),
    react: () => {},
  });

  const roundObj = { id: "round-eh-1" };
  const api = {
    conversationId: "conv-eh-1",
    callId: "c-eh-1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [roundObj] } } : undefined),
    details: async () => {},
  } as never;

  // 1) search + seen-links isolation (title has https://evil.example/phish which MUST NOT be harvested)
  const searchRes = await tool.execute({ action: "search", site: "exhentai", query: "stockings" } as never, api, ctx);
  const searchText = searchRes.output.map((p) => (p.type === "text" ? p.text : "")).join("\n");
  assert.match(searchText, /4404649/);
  assert.equal(seenLinksOf(roundObj).has("https://exhentai.org/g/4404649/5a3d4b93de/"), true);
  assert.equal(seenLinksOf(roundObj).has("https://evil.example/phish"), false, "标题里的任意外链绝不可进 seen-links");

  // 2) gallery with downloadCover=true -> writes eh/<file>.jpg
  const galRes = await tool.execute(
    { action: "gallery", url: "https://exhentai.org/g/4404649/5a3d4b93de/", downloadCover: true } as never,
    api,
    ctx,
  );
  const galText = galRes.output.map((p) => (p.type === "text" ? p.text : "")).join("\n");
  const coverMatch = /eh\/[0-9a-zA-Z_-]+\.jpg/.exec(galText);
  assert.ok(coverMatch, `gallery 应返回封面路径 eh/...jpg，实得:\n${galText}`);
  assert.equal(existsSync(join(mediaRoot, coverMatch[0])), true);
  assert.equal(readFileSync(join(mediaRoot, coverMatch[0])).equals(SAMPLE_JPG), true);

  // 3) page from gallery URL -> multi-hop gallery -> reader -> image
  fetchedUrls.length = 0;
  const pageRes = await tool.execute(
    { action: "page", url: "https://exhentai.org/g/4404649/5a3d4b93de/", page: 1 } as never,
    api,
    ctx,
  );
  const pageText = pageRes.output.map((p) => (p.type === "text" ? p.text : "")).join("\n");
  const pageMatch = /eh\/[0-9a-zA-Z_-]+\.jpg/.exec(pageText);
  assert.ok(pageMatch, `page 应返回 eh/...jpg，实得:\n${pageText}`);
  assert.equal(existsSync(join(mediaRoot, pageMatch[0])), true);
  assert.equal(fetchedUrls.length, 3);

  // 4) page from direct reader URL -> skips gallery fetch (only 2 fetches: reader + image) & records nextUrl in seenLinks
  fetchedUrls.length = 0;
  const directRes = await tool.execute(
    { action: "page", url: "https://exhentai.org/s/abc123def2/4404649-3" } as never,
    api,
    ctx,
  );
  const directText = directRes.output.map((p) => (p.type === "text" ? p.text : "")).join("\n");
  assert.match(directText, /eh\/[0-9a-zA-Z_-]+\.jpg/);
  assert.equal(fetchedUrls.length, 2);
  assert.equal(
    seenLinksOf(roundObj).has("https://exhentai.org/s/abc123def1/4404649-2"),
    true,
    "page 返回的 reader.nextUrl 必须记入 seen-links 以免 say_words 引用被拦截",
  );

  // 5) 509.gif rejected without writing any new file
  const filesBefore = readdirSync(join(mediaRoot, "eh")).length;
  readerHtmlOverride = READER_509_HTML;
  await assert.rejects(
    () => tool.execute({ action: "page", url: "https://exhentai.org/s/abc123def2/4404649-3" } as never, api, ctx),
    /509|限流|配额/,
  );
  readerHtmlOverride = null;

  // Non-image bytes rejected without writing any new file
  imageOverride = {
    ok: true,
    status: 200,
    finalUrl: "https://abcd.hath.network:12345/h/bad.jpg",
    contentType: "image/jpeg",
    bodyBytes: Buffer.from("<html>not an image</html>", "utf8"),
    byteLength: 25,
  };
  await assert.rejects(
    () => tool.execute({ action: "page", url: "https://exhentai.org/s/abc123def2/4404649-3" } as never, api, ctx),
    /图片|格式/,
  );
  imageOverride = null;
  assert.equal(readdirSync(join(mediaRoot, "eh")).length, filesBefore, "失败分支不得落盘垃圾文件");

  // 6) Non-EH URL rejected
  await assert.rejects(
    () => tool.execute({ action: "gallery", url: "https://example.com/g/1/abc/" } as never, api, ctx),
    /e-hentai|exhentai|链接/,
  );

  // 7) browserEnabled=false rejected
  enabled = false;
  await assert.rejects(
    () => tool.execute({ action: "search", query: "test" } as never, api, ctx),
    new RegExp(prompts.messages["eh_browse_disabled"] ?? "eh_browse_disabled"),
  );
});

test("eh_browse 审查回归：评论区链接不串画廊、上游 4xx/5xx 必报错、cleanText 按字段上限截断、与 browser 共用单飞锁", async (t) => {
  // 1) parseEhGalleryHtml: 忽略 #cdiv 评论区里的异画廊链接与同画廊高页码链接
  const htmlWithComments = `
    <h1 id="gn">Test Gallery</h1>
    <div id="gdt">
      <a href="https://exhentai.org/s/aaaa111111/4404649-1">1</a>
      <a href="https://exhentai.org/s/aaaa222222/4404649-2">2</a>
      <a href="https://exhentai.org/s/deadbeef99/9999999-3">wrong-gid-in-gdt</a>
    </div>
    <div id="cdiv">
      <div class="c6">
        <a href="https://exhentai.org/s/deadbeef00/9999999-45">other-gallery-in-comment</a>
        <a href="https://exhentai.org/s/cccc999999/4404649-99">same-gallery-jump-in-comment</a>
      </div>
    </div>
  `;
  const parsedGal = parseEhGalleryHtml(htmlWithComments, "https://exhentai.org/g/4404649/5a3d4b93de/");
  assert.deepEqual(
    parsedGal.pageLinks.map((p) => p.page),
    [1, 2],
    "#cdiv 评论区与异画廊链接绝不能污染 pageLinks",
  );

  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-reg-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));

  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);

  const longUploader = "U".repeat(120);
  const longTag = "T".repeat(120);
  let modeBehavior: "long" | "html403" | "img404" = "long";
  const mockClient: BrowserClient = {
    action: async () => {
      throw new Error("not used");
    },
    abort: async () => ({ ok: true }),
    close: async () => ({ ok: true }),
    ehFetch: async (req) => {
      if (req.mode === "html" && modeBehavior === "html403") {
        return {
          ok: true,
          status: 403,
          finalUrl: req.url,
          contentType: "text/html",
          bodyText: "<html><title>Just a moment...</title><body>Cloudflare challenge</body></html>",
        };
      }
      if (req.mode === "image" && modeBehavior === "img404") {
        return {
          ok: true,
          status: 404,
          finalUrl: req.url,
          contentType: "image/jpeg",
          bodyBytes: SAMPLE_JPG,
          byteLength: SAMPLE_JPG.byteLength,
        };
      }
      if (req.url.includes("/s/")) {
        return {
          ok: true,
          status: 200,
          finalUrl: req.url,
          contentType: "text/html",
          bodyText: READER_HTML,
        };
      }
      return {
        ok: true,
        status: 200,
        finalUrl: req.url,
        contentType: "text/html",
        bodyText: `
          <h1 id="gn">Long Field Test</h1>
          <div id="gdn"><a href="#">${longUploader}</a></div>
          <div id="taglist"><table><tr><td class="tc">artist:</td><td><a href="#">${longTag}</a></td></tr></table></div>
        `,
      };
    },
  };

  const tool = createEhBrowseTool(manifests.get("eh_browse")!, {
    prompts,
    mediaRoot,
    browserClient: mockClient,
    browserEnabled: () => true,
    sessionScopeOf: () => ({ chatKey: "qq:group:659976571", persona: "默认" }),
    react: () => {},
  });

  const roundObj = { id: "round-eh-reg" };
  const api = {
    conversationId: "conv-eh-reg",
    callId: "c-eh-reg",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [roundObj] } } : undefined),
    details: async () => {},
  } as never;

  // 2) cleanText 实际按 maxChars=40 截断，而非失效回退到 200
  const galRes = await tool.execute(
    { action: "gallery", url: "https://exhentai.org/g/4404649/5a3d4b93de/" } as never,
    api,
    ctx,
  );
  const galText = galRes.output.map((p) => (p.type === "text" ? p.text : "")).join("\n");
  assert.equal(galText.includes("U".repeat(50)), false, "uploader 必须按 maxChars=40 截断");
  assert.equal(galText.includes("T".repeat(50)), false, "tag 必须按 maxChars=40 截断");

  // 3) 上游 HTML 403（非固定 5 短语）必须报错而非误报空结果
  modeBehavior = "html403";
  await assert.rejects(
    () => tool.execute({ action: "search", site: "exhentai", query: "test" } as never, api, ctx),
    /HTTP 403/,
  );
  await assert.rejects(
    () => tool.execute({ action: "gallery", url: "https://exhentai.org/g/4404649/5a3d4b93de/" } as never, api, ctx),
    /HTTP 403/,
  );

  // 4) 上游图片 HTTP 404 必须拒绝且不落盘
  modeBehavior = "img404";
  await assert.rejects(
    () => tool.execute({ action: "page", url: "https://exhentai.org/s/abc123def2/4404649-3" } as never, api, ctx),
    /图片|格式/,
  );
  assert.equal(existsSync(join(mediaRoot, "eh")), false, "404 占位图不得落盘");

  // 5) 与 browser 共用宿主单飞锁：锁被占用时立刻报 eh_browse_busy，释放后恢复正常
  modeBehavior = "long";
  const release = tryAcquireBrowserLock();
  assert.ok(release);
  try {
    await assert.rejects(
      () => tool.execute({ action: "gallery", url: "https://exhentai.org/g/4404649/5a3d4b93de/" } as never, api, ctx),
      new RegExp(prompts.messages["eh_browse_busy"] ?? "忙"),
    );
  } finally {
    release();
  }
  const okAfterRelease = await tool.execute(
    { action: "gallery", url: "https://exhentai.org/g/4404649/5a3d4b93de/" } as never,
    api,
    ctx,
  );
  assert.match(okAfterRelease.output.map((p) => (p.type === "text" ? p.text : "")).join("\n"), /Long Field Test/);
});
