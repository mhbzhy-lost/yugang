import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { seenLinksOf } from "../src/egress/seen-links.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { isBrowserBusy, tryAcquireBrowserLock } from "../src/tools/browser-shared.ts";
import {
  buildEhPopularUrl,
  buildEhSearchUrl,
  buildEhToplistUrl,
  detectImageExtFromBytes,
  parseEhGalleryHtml,
  parseEhGalleryUrl,
  parseEhRatingFromStyle,
  parseEhReaderHtml,
  parseEhReaderUrl,
  parseEhSearchHtml,
} from "../src/tools/eh_browse/parser.ts";
import { createEhBrowseTool, execEhBrowseKernel } from "../src/tools/eh_browse/tool.ts";
import { EhHttpFetchError, type EhHttpFetch, type EhHttpFetchResult } from "../src/tools/eh_browse/eh-http.ts";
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
  let imageOverride: EhHttpFetchResult | null = null;
  let readerHtmlOverride: string | null = null;

  // 计划 B Task 2：eh_browse 改走宿主直连受控 HTTPS 闭环（deps.ehFetch），不再经 browser 侧车 / 单飞锁
  const ehFetch: EhHttpFetch = async (req) => {
    fetchedUrls.push(`${req.mode}:${req.url}`);
    if (req.mode === "html") {
      if (req.url.includes("/s/")) {
        return { finalUrl: req.url, status: 200, contentType: "text/html", html: readerHtmlOverride ?? READER_HTML };
      }
      if (req.url.includes("/g/")) {
        return { finalUrl: req.url, status: 200, contentType: "text/html", html: GALLERY_HTML };
      }
      return { finalUrl: req.url, status: 200, contentType: "text/html", html: SEARCH_HTML };
    }
    if (imageOverride) return imageOverride;
    return { finalUrl: req.url, status: 200, contentType: "image/jpeg", bytes: SAMPLE_JPG };
  };

  let enabled = true;
  const tool = createEhBrowseTool(manifest, {
    prompts,
    mediaRoot,
    browserEnabled: () => enabled,
    ehFetch,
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
    finalUrl: "https://abcd.hath.network:12345/h/bad.jpg",
    status: 200,
    contentType: "image/jpeg",
    bytes: Buffer.from("<html>not an image</html>", "utf8"),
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

test("eh_browse 错误映射：受控抓取的拒绝码映射为模型可读文案，不泄露内部细节", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-map-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));

  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  const manifest = manifests.get("eh_browse");
  assert.ok(manifest);
  Object.assign(prompts.messages, manifest.messages);

  let nextError: EhHttpFetchError | null = null;
  const seenSignals: Array<AbortSignal | undefined> = [];
  const ehFetch: EhHttpFetch = async (req) => {
    seenSignals.push(req.signal);
    throw nextError;
  };
  const tool = createEhBrowseTool(manifest, {
    prompts,
    mediaRoot,
    browserEnabled: () => true,
    ehFetch,
    sessionScopeOf: () => ({ chatKey: "qq:group:659976571", persona: "qwen" }),
    react: () => {},
  });
  const api = {
    conversationId: "conv-eh-map",
    callId: "c-eh-map",
    snapshot: async () => undefined,
    details: async () => {},
  } as never;

  const expectMessage = async (key: string, action: "search" | "gallery" | "page"): Promise<void> => {
    const args =
      action === "search"
        ? { action, query: "test" }
        : action === "gallery"
          ? { action, url: "https://exhentai.org/g/4404649/5a3d4b93de/" }
          : { action, url: "https://exhentai.org/s/abc123def2/4404649-3" };
    await assert.rejects(
      () => tool.execute(args as never, api, ctx),
      (err: unknown) => {
        assert.ok(err instanceof Error, `应为 Error，实得 ${String(err)}`);
        assert.equal(err.message, prompts.messages[key], `应映射为 ${key}`);
        return true;
      },
    );
  };

  // 守卫类拒绝（URL / DNS / 跳转）→ eh_browse_blocked
  for (const code of ["host_not_allowed", "dns_blocked", "blocked_scheme", "redirect_blocked", "too_many_redirects", "blocked_host"] as const) {
    nextError = new EhHttpFetchError(code, "内部细节 198.18.0.1 不应见模型");
    await expectMessage("eh_browse_blocked", "search");
  }
  // 传输类失败 → eh_browse_network
  for (const code of ["timeout", "network", "dns_lookup_failed"] as const) {
    nextError = new EhHttpFetchError(code, "connect ECONNREFUSED 127.0.0.1:7897");
    await expectMessage("eh_browse_network", "gallery");
  }
  // 超限 → eh_browse_too_large
  nextError = new EhHttpFetchError("response_too_large", "eh_browse 上游响应超过 2097152 字节上限");
  await expectMessage("eh_browse_too_large", "search");
  // 图片类失败 → eh_browse_image_bad（不落盘）
  for (const code of ["upstream_http_error", "non_image_response", "empty_image_response"] as const) {
    nextError = new EhHttpFetchError(code, "上游图片 HTTP 404", { status: 404 });
    await expectMessage("eh_browse_image_bad", "page");
  }
  assert.equal(existsSync(join(mediaRoot, "eh")), false, "失败分支不得建 eh/ 目录");

  // 宿主取消：原样以 AbortError 上抛（运行时据此识别工具被取消），不包装成文案
  const controller = new AbortController();
  controller.abort();
  nextError = new EhHttpFetchError("aborted", "访问上游已被取消");
  const abortCtx = { abortSignal: controller.signal } as never;
  await assert.rejects(
    () => tool.execute({ action: "search", query: "test" } as never, api, abortCtx),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
  // 宿主的取消信号必须原样透传给抓取实现
  assert.equal(seenSignals.at(-1), controller.signal);
});

test("eh_browse 审查回归：评论区链接不串画廊、上游 4xx/5xx 必报错、cleanText 按字段上限截断、与 browser 单飞锁互不干扰", async (t) => {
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
  const ehFetch: EhHttpFetch = async (req) => {
    if (req.mode === "html" && modeBehavior === "html403") {
      return {
        finalUrl: req.url,
        status: 403,
        contentType: "text/html",
        html: "<html><title>Just a moment...</title><body>Cloudflare challenge</body></html>",
      };
    }
    if (req.mode === "image" && modeBehavior === "img404") {
      throw new EhHttpFetchError("upstream_http_error", "上游图片 HTTP 404", { status: 404 });
    }
    if (req.url.includes("/s/")) {
      return { finalUrl: req.url, status: 200, contentType: "text/html", html: READER_HTML };
    }
    return {
      finalUrl: req.url,
      status: 200,
      contentType: "text/html",
      html: `
        <h1 id="gn">Long Field Test</h1>
        <div id="gdn"><a href="#">${longUploader}</a></div>
        <div id="taglist"><table><tr><td class="tc">artist:</td><td><a href="#">${longTag}</a></td></tr></table></div>
      `,
    };
  };

  const tool = createEhBrowseTool(manifests.get("eh_browse")!, {
    prompts,
    mediaRoot,
    ehFetch,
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

  // 5) 与 browser 的宿主单飞锁互不干扰：锁被 browser 占用时 eh_browse 照常工作，且全程不碰锁
  modeBehavior = "long";
  assert.equal(isBrowserBusy(), false, "前置：eh_browse 不得残留锁占用");
  const release = tryAcquireBrowserLock();
  assert.ok(release);
  try {
    const duringLock = await tool.execute(
      { action: "gallery", url: "https://exhentai.org/g/4404649/5a3d4b93de/" } as never,
      api,
      ctx,
    );
    assert.match(duringLock.output.map((p) => (p.type === "text" ? p.text : "")).join("\n"), /Long Field Test/);
    assert.equal(isBrowserBusy(), true, "eh_browse 不得释放或占用 browser 的锁");
  } finally {
    release();
  }
  assert.equal(isBrowserBusy(), false, "eh_browse 执行完后不得占用锁");
});

test("eh_browse 升级：封禁页变体、星级评分、popular/toplist 专用 fixture、过滤参数与 next 游标", async (t) => {
  // 1) 封禁页与异常页识别
  const tempBan = parseEhSearchHtml(
    "This IP address has been temporarily banned due to an excessive request rate. The ban expires in 19 minutes and 34 seconds.",
    10,
  );
  assert.ok(tempBan.blocked);
  assert.match(tempBan.blocked, /封禁/);
  assert.match(tempBan.blocked, /19 minutes and 34 seconds/);

  const yourBan = parseEhSearchHtml("Your IP address has been temporarily banned", 10);
  assert.ok(yourBan.blocked);
  const tooFast = parseEhSearchHtml("You are opening pages too fast. Please slow down.", 10);
  assert.ok(tooFast.blocked);
  assert.match(tooFast.blocked, /频繁|限速/);
  const badToplist = parseEhSearchHtml("Non-existing toplist", 10);
  assert.ok(badToplist.blocked);
  assert.match(badToplist.blocked, /榜单/);

  // 2) 星级评分解析
  assert.equal(parseEhRatingFromStyle("background-position:0px -1px;opacity:1"), 5);
  assert.equal(parseEhRatingFromStyle("background-position: 0px -21px; opacity: 1"), 4.5);
  assert.equal(parseEhRatingFromStyle("background-position:-16px -1px"), 4);
  assert.equal(parseEhRatingFromStyle("background-position:-32px -21px"), 2.5);
  assert.equal(parseEhRatingFromStyle("background-position:-80px -1px"), 0);
  assert.equal(parseEhRatingFromStyle("opacity:1"), undefined);

  // 3) URL 构造
  const filteredUrl = buildEhSearchUrl("exhentai", "full color", {
    minRating: 4,
    excludeCategories: ["Non-H", "Cosplay"],
    next: "4420576",
  });
  assert.match(filteredUrl, /^https:\/\/exhentai\.org\/\?/);
  assert.match(filteredUrl, /f_search=full\+color/);
  assert.match(filteredUrl, /f_sr=on/);
  assert.match(filteredUrl, /f_srdd=4/);
  assert.match(filteredUrl, /f_cats=320/);
  assert.match(filteredUrl, /next=4420576/);
  assert.equal(buildEhPopularUrl("exhentai"), "https://exhentai.org/popular");
  assert.equal(buildEhPopularUrl("e-hentai"), "https://e-hentai.org/popular");
  assert.equal(buildEhToplistUrl("day"), "https://e-hentai.org/toplist.php?tl=15");
  assert.equal(buildEhToplistUrl("month"), "https://e-hentai.org/toplist.php?tl=13");
  assert.equal(buildEhToplistUrl("year"), "https://e-hentai.org/toplist.php?tl=12");
  assert.equal(buildEhToplistUrl("all"), "https://e-hentai.org/toplist.php?tl=11");

  // 4) 模拟真实 /popular 与 /toplist.php?tl=15 页面 HTML fixture
  const POPULAR_HTML = `<!doctype html><html><head><title>Popular - ExHentai.org</title></head><body>
  <table class="itg gltc">
    <tr>
      <td class="gl1c glcat"><div class="cn">Doujinshi</div></td>
      <td class="gl2c">
        <div class="glthumb"><img data-src="https://s.ehgt.org/t/22/33/pop.jpg" /></div>
        <div class="ir" style="background-position:0px -21px;opacity:1"></div>
        <div id="posted_5500111">2026-12-20 18:00</div>
      </td>
      <td class="gl3c glname">
        <a href="https://exhentai.org/g/5500111/aabbccddee/">
          <div class="glink">[Popular] High Rated Work</div>
          <div><div class="gt" title="language:chinese">chinese</div><div class="gt" title="other:full color">full color</div></div>
        </a>
      </td>
      <td class="gl4c glhide"><div><a href="https://exhentai.org/uploader/Bob">Bob</a></div><div>42 pages</div></td>
    </tr>
  </table>
  <div class="searchnav"><a id="unext" href="https://exhentai.org/?f_search=full+color&amp;next=4420576">Next &gt;</a></div>
  </body></html>`;

  const TOPLIST_HTML = `<!doctype html><html><head><title>E-Hentai.org - Top Lists</title></head><body>
  <table class="itg gltc">
    <tr>
      <td class="gl1c glcat"><div class="cn">Manga</div></td>
      <td class="gl2c">
        <div class="ir" style="background-position:0px -1px;opacity:1"></div>
        <div id="posted_6600222">2026-12-21 08:00</div>
      </td>
      <td class="gl3c glname">
        <a href="https://e-hentai.org/g/6600222/1122334455/">
          <div class="glink">[Toplist] Daily #1</div>
          <div><div class="gt" title="language:chinese">chinese</div></div>
        </a>
      </td>
      <td class="gl4c glhide"><div><a href="https://e-hentai.org/uploader/Carol">Carol</a></div><div>30 pages</div></td>
    </tr>
  </table>
  </body></html>`;

  const popParsed = parseEhSearchHtml(POPULAR_HTML, 10);
  assert.equal(popParsed.items.length, 1);
  assert.equal(popParsed.items[0]?.rating, 4.5);
  assert.equal(popParsed.nextCursor, "4420576");

  const topParsed = parseEhSearchHtml(TOPLIST_HTML, 10);
  assert.equal(topParsed.items.length, 1);
  assert.equal(topParsed.items[0]?.rating, 5);
  assert.equal(topParsed.items[0]?.url, "https://e-hentai.org/g/6600222/1122334455/");
  assert.equal(topParsed.nextCursor, undefined);

  // 5) execEhBrowseKernel：popular / toplist / search 过滤与评分展示 + 非法 next 校验
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-upgrade-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const prompts = loadPrompts(PROMPT_ROOT);
  const requested: string[] = [];
  const ehFetch: EhHttpFetch = async (req) => {
    requested.push(req.url);
    if (req.url.includes("toplist.php")) {
      return { finalUrl: req.url, status: 200, contentType: "text/html", html: TOPLIST_HTML };
    }
    return { finalUrl: req.url, status: 200, contentType: "text/html", html: POPULAR_HTML };
  };
  const deps = {
    prompts,
    mediaRoot,
    ehFetch,
    browserEnabled: () => true,
    react: () => {},
  };

  const popOut = await execEhBrowseKernel({
    args: { action: "popular", site: "exhentai" },
    scope: { conversationId: "c1", scopeKey: "r-pop", round: "r-pop" },
    deps,
  });
  const popText = popOut.output[0]!.text;
  assert.equal(requested.at(-1), "https://exhentai.org/popular");
  assert.match(popText, /★4\.5/);
  assert.equal(seenLinksOf("r-pop").has("https://exhentai.org/g/5500111/aabbccddee/"), true);

  const topOut = await execEhBrowseKernel({
    args: { action: "toplist", period: "day" },
    scope: { conversationId: "c1", scopeKey: "r-top", round: "r-top" },
    deps,
  });
  const topText = topOut.output[0]!.text;
  assert.equal(requested.at(-1), "https://e-hentai.org/toplist.php?tl=15");
  assert.match(topText, /★5/);
  assert.equal(seenLinksOf("r-top").has("https://e-hentai.org/g/6600222/1122334455/"), true);

  const searchOut = await execEhBrowseKernel({
    args: { action: "search", site: "exhentai", query: "full color", minRating: 4, excludeCategories: ["Non-H"], next: "4420576" },
    scope: { conversationId: "c1", scopeKey: "r-srch", round: "r-srch" },
    deps,
  });
  const searchText = searchOut.output[0]!.text;
  assert.match(requested.at(-1)!, /f_sr=on.*f_srdd=4.*f_cats=256.*next=4420576|f_cats=256/);
  assert.match(searchText, /★4\.5/);
  assert.match(searchText, /next=4420576/);

  await assert.rejects(
    () =>
      execEhBrowseKernel({
        args: { action: "search", next: "not-a-number" },
        scope: { conversationId: "c1", scopeKey: "r-bad", round: "r-bad" },
        deps,
      }),
    /next/,
  );
});
