import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { seenLinksOf } from "../src/egress/seen-links.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../src/channel/chat-sandbox.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { isBrowserBusy, tryAcquireBrowserLock } from "../src/tools/browser-shared.ts";
import { toAbortError } from "../src/lib/abort.ts";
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
import {
  EH_PACK_DELAY_JITTER_MS,
  EH_PACK_DELAY_MS,
  EH_PACK_FILENAME_MAX,
  EH_PACK_MAX_BYTES,
  EH_PACK_MAX_PAGES,
  createEhBrowseTool,
  execEhBrowseKernel,
  sanitizePackFilename,
} from "../src/tools/eh_browse/tool.ts";
import { estimateStoreZipSize } from "../src/tools/eh_browse/zip.ts";
import { EhHttpFetchError, type EhHttpFetch, type EhHttpFetchOptions, type EhHttpFetchResult } from "../src/tools/eh_browse/eh-http.ts";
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
  assert.equal(existsSync(join(chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:659976571")!, coverMatch[0])), true);
  assert.equal(readFileSync(join(chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:659976571")!, coverMatch[0])).equals(SAMPLE_JPG), true);
  // F-98c1635a7aed：预览页链接模板占位符不得损坏
  assert.match(galText, /P1=https:\/\/exhentai\.org\/s\/[0-9a-f]+\/4404649-1/i, `sample 非空时应渲染预览页链接，实得:\n${galText}`);
  assert.doesNotMatch(galText, /\{\{|sample\.map/, "不得残留畸形占位符");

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
  assert.equal(existsSync(join(chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:659976571")!, pageMatch[0])), true);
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
  const filesBefore = readdirSync(join(chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:659976571")!, "eh")).length;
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
  assert.equal(readdirSync(join(chatSandboxRoot(effectiveSandboxRoot(undefined, mediaRoot), "qq:group:659976571")!, "eh")).length, filesBefore, "失败分支不得落盘垃圾文件");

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
  Object.assign(prompts.messages, loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("eh_browse")!.messages);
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

// ───────────────────────── action="pack"：批量抓页打包 zip ─────────────────────────

const PACK_GID = "4404649";
const PACK_GALLERY_URL = "https://exhentai.org/g/4404649/5a3d4b93de/";
const PACK_IMG_PREFIX = "https://abcd.hath.network:12345/h/pack/";
/** 阅读页 ptoken 必须是十六进制（parseEhReaderUrl 校验 [0-9a-f]{6,32}）。 */
const PACK_PTOK = (page: number): string => `aaaaaaa${String(page).padStart(3, "0")}`;
const PACK_READER_URL = (page: number): string => `https://exhentai.org/s/${PACK_PTOK(page)}/${PACK_GID}-${page}`;
const PACK_ZIP_RE = /eh\/\d{13}-[0-9a-f]{8}-[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.(?:zip|cbz)/;

function packJpg(size: number): Buffer {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), 0x42)]);
}

/** 阅读页 HTML：页码 / 总页数 + `#i3` 内 `<a href=下一页><img id="img" src=原图>`；hasNext=false 时没有 `<a>`（无 nextUrl）。 */
function packReaderHtml(page: number, totalPages: number, opts: { hasNext?: boolean } = {}): string {
  const hasNext = opts.hasNext ?? page < totalPages;
  const img = `<img id="img" src="${PACK_IMG_PREFIX}${String(page).padStart(3, "0")}.jpg" />`;
  const next = hasNext ? `<a href="${PACK_READER_URL(page + 1)}">${img}</a>` : img;
  return `<html><body><div class="sn"><span>${page}</span> / <span>${totalPages}</span></div><div id="i3">${next}</div></body></html>`;
}

/** 画廊页 / 分页（每片 3 页）：`?p=N` 对应第 3N+1..3N+3 页的阅读链接。 */
function packGalleryHtml(totalPages: number, slice: number): string {
  const links = Array.from({ length: 3 }, (_, i) => `<a href="${PACK_READER_URL(slice * 3 + i + 1)}"><img alt="${slice * 3 + i + 1}" /></a>`).join("\n");
  return `<html><body><h1 id="gn">[Artist] Pack Sample &amp; More</h1><div id="gdd"><table><tr><td class="gdt1">Length:</td><td class="gdt2">${totalPages} pages</td></tr></table></div><div id="gdt">${links}</div></body></html>`;
}

interface PackFetchOptions {
  totalPages?: number;
  imageBytes?: (page: number) => Buffer;
  /** 按页覆写阅读页 HTML（模拟 509 / 封禁 / 缺 nextUrl）；返回 undefined 用默认。 */
  readerHtml?: (page: number) => string | undefined;
  /** 按分片覆写画廊页 HTML（模拟分页里没有下一页）；返回 undefined 用默认。 */
  galleryHtml?: (slice: number) => string | undefined;
  /** 抓原图前的钩子（模拟取消）。 */
  onImage?: (page: number) => void;
}

/** pack 专用 ehFetch 桩：按 URL 形状分发画廊页 / 分页 / 阅读页 / 原图，并像真实 fetch 一样尊重 signal（已中止即抛 AbortError）。 */
function makePackFetch(options: PackFetchOptions = {}) {
  const totalPages = options.totalPages ?? 24;
  const calls: EhHttpFetchOptions[] = [];
  const ehFetch: EhHttpFetch = async (req) => {
    calls.push(req);
    if (req.signal?.aborted) throw toAbortError(req.signal.reason);
    if (req.mode === "html") {
      if (req.url.includes("/g/")) {
        const slice = Number(/[?&]p=(\d+)/.exec(req.url)?.[1] ?? 0);
        return { finalUrl: req.url, status: 200, contentType: "text/html", html: options.galleryHtml?.(slice) ?? packGalleryHtml(totalPages, slice) };
      }
      const ref = parseEhReaderUrl(req.url)!;
      return { finalUrl: req.url, status: 200, contentType: "text/html", html: options.readerHtml?.(ref.page) ?? packReaderHtml(ref.page, totalPages) };
    }
    const page = Number(/(\d{3})\.jpg$/.exec(req.url)![1]);
    options.onImage?.(page);
    return { finalUrl: req.url, status: 200, contentType: "image/jpeg", bytes: options.imageBytes?.(page) ?? packJpg(2000) };
  };
  return { ehFetch, calls, totalPages };
}

/** 只读 STORE zip 的 Local File Header，按顺序取包内文件名。 */
function readStoreZipNames(zip: Buffer): string[] {
  const names: string[] = [];
  let offset = 0;
  while (offset + 4 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const size = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    names.push(zip.subarray(offset + 30, offset + 30 + nameLen).toString("utf8"));
    offset += 30 + nameLen + extraLen + size;
  }
  return names;
}

function ehDirFiles(mediaRoot: string): string[] {
  const dir = join(mediaRoot, "eh");
  return existsSync(dir) ? readdirSync(dir) : [];
}

function packDeps(mediaRoot: string, ehFetch: EhHttpFetch) {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, mediaRoot, ehFetch, browserEnabled: () => true, react: () => {} };
}

const escapeRe = (s: string): string => s.replace(/[.?/]/g, "\\$&");

test("eh_browse pack：常量与 sanitizePackFilename 纯函数（默认 40 页 / 30 MiB / 800ms+250ms 抖动；只保留 [A-Za-z0-9._-]、≤64 字符、以 .zip|.cbz 结尾、空壳回退缺省名）", () => {
  assert.equal(EH_PACK_MAX_PAGES, 40);
  assert.equal(EH_PACK_MAX_BYTES, 30 * 1024 * 1024);
  assert.ok(EH_PACK_MAX_BYTES < 32 * 1024 * 1024, "低于 QQ 出口 32 MiB 留余量");
  assert.equal(EH_PACK_DELAY_MS, 800);
  assert.equal(EH_PACK_DELAY_JITTER_MS, 250);
  assert.equal(EH_PACK_FILENAME_MAX, 64);

  assert.equal(sanitizePackFilename(undefined, "4404649", 1, 20), "eh-4404649-p1-20.zip", "缺省 eh-<gid>-p<起始>-<结束>.zip");
  assert.equal(sanitizePackFilename("fries 4404649 第1-20页.zip", "4404649", 1, 20), "fries44046491-20.zip", "非法字符剥离、空格删掉");
  assert.equal(sanitizePackFilename("fries.CBZ", "4404649", 1, 20), "fries.cbz", "cbz 后缀保留并小写");
  assert.equal(sanitizePackFilename("no-ext", "4404649", 1, 20), "no-ext.zip", "没给合法后缀按 .zip");
  assert.equal(sanitizePackFilename("a.tar.gz", "4404649", 1, 20), "a.tar.gz.zip");
  assert.equal(sanitizePackFilename("../../etc/passwd", "4404649", 1, 20), "etcpasswd.zip", "路径分隔符与首尾点横杠全部剥掉");
  assert.equal(sanitizePackFilename("..\\..\\x.zip", "4404649", 1, 20), "x.zip");
  for (const empty of ["", " ", "..", "...", "-", "_", "__--"]) {
    assert.equal(sanitizePackFilename(empty, "4404649", 1, 20), "eh-4404649-p1-20.zip", `空壳 ${JSON.stringify(empty)} 回退缺省名`);
  }
  // 只给了后缀：主体回退缺省名，但用户点名的 .cbz 后缀保留
  assert.equal(sanitizePackFilename(".zip", "4404649", 1, 20), "eh-4404649-p1-20.zip");
  assert.equal(sanitizePackFilename(".CBZ", "4404649", 1, 20), "eh-4404649-p1-20.cbz");
  const long = sanitizePackFilename(`${"x".repeat(100)}.zip`, "4404649", 1, 20);
  assert.equal(long.length, EH_PACK_FILENAME_MAX, "含扩展名恰好 64 字符");
  assert.ok(long.endsWith(".zip"));
  const longCbz = sanitizePackFilename(`${"y".repeat(100)}.cbz`, "4404649", 1, 20);
  assert.equal(longCbz.length, EH_PACK_FILENAME_MAX);
  assert.ok(longCbz.endsWith(".cbz"));
  for (let i = 0; i < 200; i += 1) {
    const random = Array.from({ length: 40 }, () => String.fromCharCode(32 + Math.floor(Math.random() * 95))).join("");
    const out = sanitizePackFilename(`${random}.zip`, "1", 2, 3);
    assert.match(out, /^[A-Za-z0-9._-]+\.zip$/);
    assert.ok(out.length <= EH_PACK_FILENAME_MAX);
    assert.doesNotMatch(out, /^\./, "不以点开头（不是隐藏文件）");
  }
});

test("eh_browse pack：沿 nextUrl 链式抓多页打成 STORE zip，包内按 0001.jpg / 0002.png 命名，seen-links 只登记画廊与阅读页规范链接（双站展开）", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const { ehFetch, calls } = makePackFetch({ imageBytes: (page) => (page === 2 ? SAMPLE_PNG : packJpg(1500)) });
  const deps = packDeps(mediaRoot, ehFetch);
  const out = await execEhBrowseKernel({
    args: { action: "pack", url: PACK_GALLERY_URL, endPage: 3 },
    scope: { conversationId: "c-pack", scopeKey: "r-pack", round: "r-pack" },
    deps,
    packDelayMs: 0,
  });
  const text = out.output[0]!.text;
  assert.match(text, /^\[eh_browse pack\] .*Pack Sample/m);
  assert.match(text, /已打包：第 1–3 页，共 3 页（画廊共 24 页）/);
  assert.match(text, /包内按页码命名 0001\.jpg … 0003\.jpg/);
  assert.match(text, /^解压密码：[a-z2-9]{8}$/m, "加密 zip 必须输出 8 位随机解压密码");
  assert.doesNotMatch(text, /提前收口|续抓建议|备注/, "用户指定 endPage=3 抓满即正常结束，不出续抓提示");
  const rel = PACK_ZIP_RE.exec(text)![0];
  assert.match(text, new RegExp(`^压缩包：${escapeRe(rel)}$`, "m"), "成品路径独占一行、标签紧贴冒号");
  assert.ok(existsSync(join(mediaRoot, rel)), `落盘 ${rel}`);
  assert.match(rel, /-eh-4404649-p1-3\.zip$/, "缺省文件名 eh-<gid>-p<起始>-<结束>.zip");
  assert.deepEqual(ehDirFiles(mediaRoot), [rel.slice("eh/".length)], "eh/ 下只有这一个成品");
  const zip = readFileSync(join(mediaRoot, rel));
  assert.equal(zip.readUInt32LE(0), 0x04034b50, "ZIP 魔数");
  assert.deepEqual(readStoreZipNames(zip), ["0001.jpg", "0002.png", "0003.jpg"], "包内按页码 4 位零填充命名，扩展名取自真实字节魔数");
  // 请求序列：画廊 1 → 阅读页 1 → 原图 1 → 阅读页 2 → 原图 2 → 阅读页 3 → 原图 3（沿 nextUrl 链式前进，不反复查画廊）
  assert.deepEqual(calls.map((c) => c.mode), ["html", "html", "image", "html", "image", "html", "image"]);
  assert.deepEqual(
    calls.filter((c) => c.mode === "html").map((c) => c.url),
    [PACK_GALLERY_URL, PACK_READER_URL(1), PACK_READER_URL(2), PACK_READER_URL(3)],
  );
  // seen-links：画廊 + 走过的阅读页（双站等价展开）；HATH 图片节点与标题里的任意外链绝不登记
  const seen = seenLinksOf("r-pack");
  for (const url of [PACK_GALLERY_URL, PACK_READER_URL(1), PACK_READER_URL(2), PACK_READER_URL(3)]) {
    assert.equal(seen.has(url), true, url);
    assert.equal(seen.has(url.replace("exhentai.org", "e-hentai.org")), true, `${url} 的 e-hentai 等价链接`);
  }
  assert.equal([...seen].some((u) => u.includes("hath.network")), false, "图片节点地址不登记");
  assert.equal(seen.size, 8, "恰好 4 条 × 双站");
});

test("eh_browse pack：不传 endPage 时抓到画廊末页为止；缺省页数上限 40（24 页的画廊一卷抓完，不出续抓提示）", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-all-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const { ehFetch, calls } = makePackFetch({ totalPages: 24 });
  const out = await execEhBrowseKernel({
    args: { action: "pack", url: PACK_GALLERY_URL },
    scope: { conversationId: "c-pack", scopeKey: "r-pack-all", round: "r-pack-all" },
    deps: packDeps(mediaRoot, ehFetch),
    packDelayMs: 0,
  });
  const text = out.output[0]!.text;
  assert.match(text, /已打包：第 1–24 页，共 24 页（画廊共 24 页）/);
  assert.doesNotMatch(text, /提前收口|续抓建议|备注/);
  const zip = readFileSync(join(mediaRoot, PACK_ZIP_RE.exec(text)![0]));
  const names = readStoreZipNames(zip);
  assert.equal(names.length, 24);
  assert.equal(names[0], "0001.jpg");
  assert.equal(names[23], "0024.jpg");
  assert.equal(calls.filter((c) => c.mode === "image").length, 24, "每页只抓一次原图");
  assert.equal(calls.filter((c) => c.mode === "html" && c.url.includes("/g/")).length, 1, "画廊页只查一次");
});

test("eh_browse pack：撞 packMaxPages 上限时截断，已抓页照常打包并给出续抓 startPage 与下一页阅读链接（续抓页登记 seen-links）", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-cap-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const { ehFetch, calls } = makePackFetch();
  const out = await execEhBrowseKernel({
    args: { action: "pack", url: PACK_GALLERY_URL },
    scope: { conversationId: "c-pack", scopeKey: "r-pack-cap", round: "r-pack-cap" },
    deps: packDeps(mediaRoot, ehFetch),
    packDelayMs: 0,
    packMaxPages: 2,
  });
  const text = out.output[0]!.text;
  assert.match(text, /已打包：第 1–2 页，共 2 页（画廊共 24 页）/);
  assert.match(text, /提前收口：已达单次最多 2 页上限/);
  assert.match(text, /续抓建议：再调一次 eh_browse\(action="pack", url=https:\/\/exhentai\.org\/g\/4404649\/5a3d4b93de\/, startPage=3\)/);
  assert.match(text, new RegExp(`^下一页阅读链接：${escapeRe(PACK_READER_URL(3))}$`, "m"));
  const rel = PACK_ZIP_RE.exec(text)![0];
  assert.match(rel, /-eh-4404649-p1-2\.zip$/);
  assert.deepEqual(readStoreZipNames(readFileSync(join(mediaRoot, rel))), ["0001.jpg", "0002.jpg"]);
  // 第 3 页没有真的去抓（续抓链接来自第 2 页的 nextUrl），但作为续抓入口登记进 seen-links
  assert.equal(calls.some((c) => c.url === PACK_READER_URL(3)), false);
  assert.equal(seenLinksOf("r-pack-cap").has(PACK_READER_URL(3)), true);
  assert.equal(seenLinksOf("r-pack-cap").has(PACK_READER_URL(3).replace("exhentai.org", "e-hentai.org")), true);
});

test("eh_browse pack：单卷体积护栏——第 2 页装不下就以 size_limit 收口、前 1 页照常打包并给出续抓起点；第 1 页就超限直接报错不落盘", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-size-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const one = estimateStoreZipSize([{ name: "0001.jpg", byteLength: 2000 }], { encrypted: true });
  const two = estimateStoreZipSize([{ name: "0001.jpg", byteLength: 2000 }, { name: "0002.jpg", byteLength: 2000 }], { encrypted: true });
  assert.ok(one < two);

  // (a) 1 页装得下、2 页装不下：前 1 页打成 zip，报告从第 2 页续抓
  const a = makePackFetch();
  const outA = await execEhBrowseKernel({
    args: { action: "pack", url: PACK_GALLERY_URL },
    scope: { conversationId: "c-pack", scopeKey: "r-pack-size", round: "r-pack-size" },
    deps: packDeps(mediaRoot, a.ehFetch),
    packDelayMs: 0,
    packMaxBytes: two - 1,
  });
  const textA = outA.output[0]!.text;
  assert.match(textA, /已打包：第 1–1 页，共 1 页（画廊共 24 页）/);
  assert.match(textA, new RegExp(`提前收口：再加第 2 页就会超过单卷体积上限（${two - 1} 字节）`));
  assert.match(textA, /续抓建议：.*startPage=2/);
  assert.match(textA, new RegExp(`^下一页阅读链接：${escapeRe(PACK_READER_URL(2))}$`, "m"));
  const relA = PACK_ZIP_RE.exec(textA)![0];
  const zipA = readFileSync(join(mediaRoot, relA));
  assert.deepEqual(readStoreZipNames(zipA), ["0001.jpg"]);
  assert.equal(zipA.byteLength, one, "实际落盘字节数 = 预估值（估算与真实布局精确一致）");
  assert.ok(zipA.byteLength <= two - 1);
  assert.match(relA, /-eh-4404649-p1-1\.zip$/);
  // 第 2 页的原图抓回来才发现装不下：共抓 2 张原图，没有第 3 次
  assert.equal(a.calls.filter((c) => c.mode === "image").length, 2);
  assert.equal(a.calls.some((c) => c.url === PACK_READER_URL(3)), false);

  // (b) 第 1 页就超限 → 抛参数级错误，eh/ 下不新增任何文件
  const b = makePackFetch();
  const before = ehDirFiles(mediaRoot).length;
  await assert.rejects(
    () =>
      execEhBrowseKernel({
        args: { action: "pack", url: PACK_GALLERY_URL },
        scope: { conversationId: "c-pack", scopeKey: "r-pack-size-b", round: "r-pack-size-b" },
        deps: packDeps(mediaRoot, b.ehFetch),
        packDelayMs: 0,
        packMaxBytes: one - 1,
      }),
    /第 1 页原图 2000 字节.*超过单卷体积上限/,
  );
  assert.equal(ehDirFiles(mediaRoot).length, before, "第 1 页就超限不落盘");
});

test("eh_browse pack：中途遇 509 限流立即停手不重试，已抓前 k 页照常打成 zip 并回报 509 停止原因与续抓起点", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-509-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const { ehFetch, calls } = makePackFetch({ readerHtml: (page) => (page === 2 ? READER_509_HTML : undefined) });
  const deps = packDeps(mediaRoot, ehFetch);
  const out = await execEhBrowseKernel({
    args: { action: "pack", url: PACK_GALLERY_URL },
    scope: { conversationId: "c-pack", scopeKey: "r-pack-509", round: "r-pack-509" },
    deps,
    packDelayMs: 0,
    packMaxPages: 5,
  });
  const text = out.output[0]!.text;
  assert.match(text, /已打包：第 1–1 页，共 1 页（画廊共 24 页）/);
  assert.match(text, /中途出错已停手（不重试）：.*509/, `停止原因带 509：${text}`);
  assert.match(text, new RegExp(escapeRe(deps.prompts.messages["eh_browse_509"] ?? "")), "停止原因用 messages.json 的 eh_browse_509 文案");
  assert.match(text, /续抓建议：.*startPage=2/);
  assert.match(text, new RegExp(`^下一页阅读链接：${escapeRe(PACK_READER_URL(2))}$`, "m"));
  assert.doesNotMatch(text, /提前收口：已达单次最多/, "不是页数上限");
  const rel = PACK_ZIP_RE.exec(text)![0];
  assert.deepEqual(readStoreZipNames(readFileSync(join(mediaRoot, rel))), ["0001.jpg"], "已抓到的第 1 页不丢");
  // 第 2 页阅读页只抓了一次就停：没有重试、没有去抓第 3 页、没有抓第 2 页原图
  assert.equal(calls.filter((c) => c.url === PACK_READER_URL(2)).length, 1, "509 页不重试");
  assert.equal(calls.some((c) => c.url === PACK_READER_URL(3)), false);
  assert.equal(calls.filter((c) => c.mode === "image").length, 1);
});

test("eh_browse pack：AbortSignal 取消立刻中止且不落盘（抓第 2 页时取消 / 礼貌延迟中取消均上抛 AbortError，不拿已抓页去打包）", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-abort-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const isAbort = (err: unknown) => err instanceof Error && err.name === "AbortError";

  // (a) 第 1 页已装包、抓第 2 页原图时取消 → AbortError 上抛，eh/ 下没有任何文件
  const controllerA = new AbortController();
  const a = makePackFetch({ onImage: (page) => { if (page === 2) controllerA.abort(); } });
  await assert.rejects(
    () =>
      execEhBrowseKernel({
        args: { action: "pack", url: PACK_GALLERY_URL },
        scope: { conversationId: "c-pack", scopeKey: "r-pack-abort-a", round: "r-pack-abort-a" },
        deps: packDeps(mediaRoot, a.ehFetch),
        signal: controllerA.signal,
        packDelayMs: 0,
      }),
    isAbort,
  );
  assert.deepEqual(ehDirFiles(mediaRoot), [], "取消不落盘（哪怕已抓到第 1 页）");
  assert.equal(a.calls.filter((c) => c.mode === "image").length, 2, "第 2 页原图那次请求被中止后不再有后续请求");

  // (b) 礼貌延迟中取消：packDelayMs=5000，第 1 页抓完后 20ms 取消 → 立刻 AbortError，绝不拖到 5 秒
  const controllerB = new AbortController();
  const b = makePackFetch();
  const startedAt = Date.now();
  const pending = execEhBrowseKernel({
    args: { action: "pack", url: PACK_GALLERY_URL },
    scope: { conversationId: "c-pack", scopeKey: "r-pack-abort-b", round: "r-pack-abort-b" },
    deps: packDeps(mediaRoot, b.ehFetch),
    signal: controllerB.signal,
    packDelayMs: 5_000,
  });
  setTimeout(() => controllerB.abort(), 20);
  await assert.rejects(() => pending, isAbort);
  assert.ok(Date.now() - startedAt < 2_000, "延迟中取消应立即返回，不等计时结束");
  assert.equal(b.calls.filter((c) => c.mode === "html" && c.url.includes("/s/")).length, 1, "第 1 页之后在延迟里被取消，第 2 页阅读页没抓");
  assert.deepEqual(ehDirFiles(mediaRoot), []);

  // (c) 进入循环前就已取消 → 同样 AbortError，连网都不出
  const controllerC = new AbortController();
  controllerC.abort();
  const c = makePackFetch();
  await assert.rejects(
    () =>
      execEhBrowseKernel({
        args: { action: "pack", url: PACK_GALLERY_URL },
        scope: { conversationId: "c-pack", scopeKey: "r-pack-abort-c", round: "r-pack-abort-c" },
        deps: packDeps(mediaRoot, c.ehFetch),
        signal: controllerC.signal,
        packDelayMs: 0,
      }),
    isAbort,
  );
  assert.equal(c.calls.length, 0);
});

test("eh_browse pack：第 1 页即受阻（IP 封禁）直接抛错不落盘；坏图同样不落盘", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-ban-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const banned = makePackFetch({ readerHtml: () => "Your IP address has been temporarily banned for 6 hours" });
  await assert.rejects(
    () =>
      execEhBrowseKernel({
        args: { action: "pack", url: PACK_GALLERY_URL },
        scope: { conversationId: "c-pack", scopeKey: "r-pack-ban", round: "r-pack-ban" },
        deps: packDeps(mediaRoot, banned.ehFetch),
        packDelayMs: 0,
      }),
    /打开阅读页受阻.*封禁/,
  );
  assert.deepEqual(ehDirFiles(mediaRoot), []);
  assert.equal(banned.calls.filter((c) => c.mode === "image").length, 0, "受阻后不去抓原图");

  const bad = makePackFetch({ imageBytes: () => Buffer.from("<html>not an image</html>", "utf8") });
  await assert.rejects(
    () =>
      execEhBrowseKernel({
        args: { action: "pack", url: PACK_GALLERY_URL },
        scope: { conversationId: "c-pack", scopeKey: "r-pack-bad", round: "r-pack-bad" },
        deps: packDeps(mediaRoot, bad.ehFetch),
        packDelayMs: 0,
      }),
    /图片|格式/,
  );
  assert.deepEqual(ehDirFiles(mediaRoot), []);
});

test("eh_browse pack：翻画廊分页定位下一页时出错（分页被挡）→ 已抓页照常打包、报告停止原因，续抓只给 startPage、绝不把已装包的当前页当「下一页阅读链接」", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-fallback-err-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  // 第 3 页没有 nextUrl → 走画廊分页兜底；第 4 页不在首页（1–3 页）里必须翻 ?p=1，而分页返回封禁页
  const fetch = makePackFetch({
    readerHtml: (page) => (page === 3 ? packReaderHtml(3, 24, { hasNext: false }) : undefined),
    galleryHtml: (slice) => (slice === 0 ? packGalleryHtml(24, 0) : "Your IP address has been temporarily banned for 6 hours"),
  });
  const out = await execEhBrowseKernel({
    args: { action: "pack", url: PACK_GALLERY_URL, startPage: 3, endPage: 6 },
    scope: { conversationId: "c-pack", scopeKey: "r-pack-fallback-err", round: "r-pack-fallback-err" },
    deps: packDeps(mediaRoot, fetch.ehFetch),
    packDelayMs: 0,
  });
  const text = out.output[0]!.text;
  assert.match(text, /已打包：第 3–3 页，共 1 页（画廊共 24 页）/);
  assert.match(text, /^中途出错已停手（不重试）：打开画廊分页受阻.*封禁/m, "停止原因如实回报");
  assert.match(text, /续抓建议：.*startPage=4/, "续抓起点是没抓到的第 4 页");
  assert.doesNotMatch(text, /下一页阅读链接：/, "当前阅读页（第 3 页）已装包，不能当续抓入口指回去");
  assert.match(text, /url=https:\/\/exhentai\.org\/g\/4404649\/5a3d4b93de\//, "改用画廊链接 + startPage 续抓");
  const rel = PACK_ZIP_RE.exec(text)![0];
  assert.deepEqual(readStoreZipNames(readFileSync(join(mediaRoot, rel))), ["0003.jpg"], "已抓到的第 3 页不丢");
  assert.equal(fetch.calls.some((c) => c.url === PACK_READER_URL(4)), false, "没有去抓第 4 页");
  assert.equal(fetch.calls.some((c) => c.mode === "image" && c.url.includes("/004.jpg")), false);
  assert.equal(fetch.calls.filter((c) => c.url === `${PACK_GALLERY_URL}?p=1`).length, 1, "分页只试了一次就停手");
});

test("eh_browse pack：参数校验（endPage<startPage 抛错不出网、阅读页起点只能从该页开始、非法 url）与阅读页起点 / 自定义 cbz 文件名 / nextUrl 缺失兜底", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-args-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const base = makePackFetch();
  const run = (args: Record<string, unknown>, fetch = base.ehFetch, extra: Record<string, unknown> = {}, key = `r-pack-args-${Math.random()}`) =>
    execEhBrowseKernel({
      args: args as never,
      scope: { conversationId: "c-pack", scopeKey: key, round: key },
      deps: packDeps(mediaRoot, fetch),
      packDelayMs: 0,
      ...extra,
    });

  // 1) endPage < startPage → 参数错误，连网都不出
  await assert.rejects(() => run({ action: "pack", url: PACK_GALLERY_URL, startPage: 5, endPage: 2 }), /endPage（2）不能小于 startPage（5）/);
  await assert.rejects(() => run({ action: "pack", url: PACK_GALLERY_URL, startPage: 5, endPage: 0 }), /endPage（1）不能小于 startPage（5）/, "endPage 先夹到 1..2000 再比较");
  assert.equal(base.calls.length, 0, "参数错误连网都不出");
  // 2) 阅读页起点 + 不同的 startPage → 明确拒绝（阅读页链接里没有画廊 token，定位不了别的页）
  await assert.rejects(() => run({ action: "pack", url: PACK_READER_URL(3), startPage: 5 }), /只能从第 3 页开始抓.*第 5 页.*画廊链接/);
  assert.equal(base.calls.length, 0);
  // 3) 非法 url
  await assert.rejects(() => run({ action: "pack", url: "https://example.com/g/1/abc/" }), /e-hentai|exhentai|链接/);
  await assert.rejects(() => run({ action: "pack" }), /e-hentai|exhentai|链接/);
  assert.equal(base.calls.length, 0);

  // 4) 阅读页起点 + 自定义 cbz 文件名：直接从该页起（不查画廊页），清洗后以 .cbz 结尾；总页数取自阅读页
  const fromReader = makePackFetch();
  const outReader = await run({ action: "pack", url: PACK_READER_URL(7), filename: "Fries #7-9 (中文).CBZ" }, fromReader.ehFetch, { packMaxPages: 3 }, "r-pack-reader");
  const textReader = outReader.output[0]!.text;
  assert.match(textReader, /已打包：第 7–9 页，共 3 页（画廊共 24 页）/);
  assert.match(textReader, /提前收口：已达单次最多 3 页上限/);
  assert.match(textReader, /续抓建议：.*startPage=10/);
  assert.match(textReader, new RegExp(`^下一页阅读链接：${escapeRe(PACK_READER_URL(10))}$`, "m"));
  const relReader = PACK_ZIP_RE.exec(textReader)![0];
  assert.match(relReader, /-Fries7-9\.cbz$/, "非法字符剥离、后缀小写");
  assert.match(textReader, /^\[eh_browse pack\] Gallery 4404649$/m, "阅读页起点拿不到标题时用 Gallery <gid>");
  assert.deepEqual(readStoreZipNames(readFileSync(join(mediaRoot, relReader))), ["0007.jpg", "0008.jpg", "0009.jpg"], "文件名用真实页码");
  assert.equal(fromReader.calls.some((c) => c.url.includes("/g/")), false, "阅读页起点不查画廊页");
  assert.equal(seenLinksOf("r-pack-reader").has(PACK_GALLERY_URL), false);
  assert.equal(seenLinksOf("r-pack-reader").has(PACK_READER_URL(7)), true);

  // 5) 阅读页起点、下一页没有 nextUrl 且拿不到画廊分页 → 正常结束并给备注，不出续抓建议
  const noNext = makePackFetch({ readerHtml: (page) => (page === 8 ? packReaderHtml(8, 24, { hasNext: false }) : undefined) });
  const outNoNext = await run({ action: "pack", url: PACK_READER_URL(8) }, noNext.ehFetch, { packMaxPages: 5 }, "r-pack-nonext");
  const textNoNext = outNoNext.output[0]!.text;
  assert.match(textNoNext, /已打包：第 8–8 页，共 1 页（画廊共 24 页）/);
  assert.match(textNoNext, /^备注：阅读页没有下一页链接（阅读页起点拿不到画廊分页），已在此收口$/m);
  assert.doesNotMatch(textNoNext, /续抓建议|提前收口/);

  // 6) 画廊起点、nextUrl 缺失 → 翻画廊分页（?p=N）定位下一页继续抓
  const fallback = makePackFetch({ readerHtml: (page) => (page === 3 ? packReaderHtml(3, 24, { hasNext: false }) : undefined) });
  const outFallback = await run({ action: "pack", url: PACK_GALLERY_URL, startPage: 3 }, fallback.ehFetch, { packMaxPages: 2 }, "r-pack-fallback");
  const textFallback = outFallback.output[0]!.text;
  assert.match(textFallback, /已打包：第 3–4 页，共 2 页（画廊共 24 页）/);
  assert.doesNotMatch(textFallback, /备注|中途出错/, "分页兜底成功，不算异常");
  const htmlUrls = fallback.calls.filter((c) => c.mode === "html").map((c) => c.url);
  assert.deepEqual(htmlUrls, [
    PACK_GALLERY_URL,
    PACK_READER_URL(3),
    PACK_GALLERY_URL,
    `${PACK_GALLERY_URL}?p=1`,
    PACK_READER_URL(4),
  ], "第 3 页缺 nextUrl → 再查画廊首页（无第 4 页）→ 查 ?p=1 分页定位第 4 页");
  // 7) 已是画廊末页（totalPages=3、从第 3 页起）→ 正常结束，无需续抓
  const lastPage = makePackFetch({ totalPages: 3, readerHtml: (page) => (page === 3 ? packReaderHtml(3, 3, { hasNext: false }) : undefined) });
  const outLast = await run({ action: "pack", url: PACK_GALLERY_URL, startPage: 3 }, lastPage.ehFetch, { packMaxPages: 5 }, "r-pack-last");
  assert.match(outLast.output[0]!.text, /已打包：第 3–3 页，共 1 页（画廊共 3 页）/);
  assert.doesNotMatch(outLast.output[0]!.text, /续抓建议|备注/, "已是画廊末页，无需续抓也不算异常");
  // 8) 同样缺 nextUrl，但画廊分页里也定位不到下一页（?p=1 为空）→ 正常结束并给备注，不出续抓建议
  const deadEnd = makePackFetch({
    readerHtml: (page) => (page === 3 ? packReaderHtml(3, 24, { hasNext: false }) : undefined),
    galleryHtml: (slice) => (slice === 0 ? packGalleryHtml(24, 0) : "<html><body><div id='gdt'></div></body></html>"),
  });
  const outDead = await run({ action: "pack", url: PACK_GALLERY_URL, startPage: 3 }, deadEnd.ehFetch, { packMaxPages: 5 }, "r-pack-dead");
  const textDead = outDead.output[0]!.text;
  assert.match(textDead, /已打包：第 3–3 页，共 1 页（画廊共 24 页）/);
  assert.match(textDead, /^备注：阅读页没有下一页链接，画廊分页里也没找到第 4 页，已在此收口$/m);
  assert.doesNotMatch(textDead, /续抓建议|中途出错|提前收口/);
  assert.equal(deadEnd.calls.filter((c) => c.url === `${PACK_GALLERY_URL}?p=1`).length, 1, "只翻一次分页就收口");
});

test("eh_browse pack：硬保险——站点反复吐回同一页（页码不前进）时到 maxPages 即收口，绝不无限循环", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-eh-pack-loop-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  // 每个阅读页 URL 都返回「第 1 页 / 24、nextUrl 指向下一页」的 HTML：actualPage 永远是 1，targetEndPage 永远到不了
  const stuck = makePackFetch({ readerHtml: () => packReaderHtml(1, 24, { hasNext: true }) });
  const out = await execEhBrowseKernel({
    args: { action: "pack", url: PACK_GALLERY_URL },
    scope: { conversationId: "c-pack", scopeKey: "r-pack-loop", round: "r-pack-loop" },
    deps: packDeps(mediaRoot, stuck.ehFetch),
    packDelayMs: 0,
    packMaxPages: 3,
  });
  const text = out.output[0]!.text;
  assert.match(text, /^备注：已到单次 3 页的处理上限，已在此收口$/m);
  assert.equal(stuck.calls.filter((c) => c.mode === "image").length, 3, "恰好处理 maxPages 轮就停");
  assert.equal(existsSync(join(mediaRoot, PACK_ZIP_RE.exec(text)![0])), true, "已抓页照常落盘");
});
