/**
 * test/aria2-client.test.ts — aria2 JSON-RPC 客户端与 download.dir 热配置单测。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEMP_DIR = mkdtempSync(join(tmpdir(), "yugang-dl-cfg-"));
const TEMP_CFG_PATH = join(TEMP_DIR, "fish.config.json");
process.env.YUGANG_FISH_CONFIG = TEMP_CFG_PATH;

const {
  Aria2Error,
  createAria2Client,
  formatBytes,
  resolveAria2Config,
} = await import("../src/external/aria2.ts");
const {
  DEFAULT_DOWNLOAD_CONFIG,
  checkDownloadConfigBlock,
  resolveEffectiveDownloadDir,
  validateDownloadDir,
} = await import("../src/fish-config-download.ts");
const { loadFishConfig } = await import("../src/fish-config.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createConfigTool } = await import("../src/tools/config/tool.ts");

after(() => {
  rmSync(TEMP_DIR, { recursive: true, force: true });
});

const HASH_A = "0123456789abcdef0123456789abcdef01234567";
const MAGNET_A = `magnet:?xt=urn:btih:${HASH_A}&dn=SampleShow`;
const SECRET = "super-secret-aria2-token-xyz";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("resolveAria2Config", () => {
  it("fails closed when URL or secret is missing or URL scheme is invalid", () => {
    assert.equal(resolveAria2Config({}), undefined);
    assert.equal(resolveAria2Config({ ARIA2_RPC_URL: "http://aria2:6800/jsonrpc" }), undefined);
    assert.equal(resolveAria2Config({ ARIA2_RPC_SECRET: SECRET }), undefined);
    assert.equal(
      resolveAria2Config({ ARIA2_RPC_URL: "ftp://aria2:6800/jsonrpc", ARIA2_RPC_SECRET: SECRET }),
      undefined,
    );
    assert.equal(
      resolveAria2Config({ ARIA2_RPC_URL: "not-a-url", ARIA2_RPC_SECRET: SECRET }),
      undefined,
    );
  });

  it("returns config for valid env and ignores invalid ARIA2_DOWNLOAD_DIR", () => {
    const cfg = resolveAria2Config({
      ARIA2_RPC_URL: "http://aria2:6800/jsonrpc",
      ARIA2_RPC_SECRET: SECRET,
      ARIA2_DOWNLOAD_DIR: "/downloads",
    });
    assert.deepEqual(cfg, {
      rpcUrl: "http://aria2:6800/jsonrpc",
      secret: SECRET,
      downloadDir: "/downloads",
    });

    const badRelative = resolveAria2Config({
      ARIA2_RPC_URL: "http://aria2:6800/jsonrpc",
      ARIA2_RPC_SECRET: SECRET,
      ARIA2_DOWNLOAD_DIR: "relative/dir",
    });
    assert.equal(badRelative?.downloadDir, undefined);

    const badTraversal = resolveAria2Config({
      ARIA2_RPC_URL: "http://aria2:6800/jsonrpc",
      ARIA2_RPC_SECRET: SECRET,
      ARIA2_DOWNLOAD_DIR: "/downloads/../etc",
    });
    assert.equal(badTraversal?.downloadDir, undefined);
  });
});

describe("download hot config (src/fish-config-download.ts + fish-config + config tool)", () => {
  it("validates download.dir paths and rejects traversal/system roots/control chars", () => {
    assert.deepEqual(validateDownloadDir("", {}), { ok: true, value: "" });
    assert.deepEqual(validateDownloadDir("yugang", { ARIA2_DOWNLOAD_DIR: "/downloads" }), { ok: true, value: "yugang" });
    assert.deepEqual(validateDownloadDir("anime/2026", { ARIA2_DOWNLOAD_DIR: "/downloads" }), { ok: true, value: "anime/2026" });
    assert.deepEqual(validateDownloadDir("v1..v2", { ARIA2_DOWNLOAD_DIR: "/downloads" }), { ok: true, value: "v1..v2" });
    assert.deepEqual(validateDownloadDir("/downloads/movies", { ARIA2_DOWNLOAD_DIR: "/downloads" }), { ok: true, value: "/downloads/movies" });
    assert.deepEqual(validateDownloadDir("/Volumes/WD HC320/视频", {}), { ok: true, value: "/Volumes/WD HC320/视频" });

    // Container mode rejects absolute paths outside /downloads at write-time
    assert.equal(validateDownloadDir("/Volumes/WD HC320/视频", { ARIA2_DOWNLOAD_DIR: "/downloads" }).ok, false);
    assert.equal(validateDownloadDir("/Volumes/WD HC320/视频", { YUGANG_CONTAINER: "1" }).ok, false);
    // External mode without ARIA2_DOWNLOAD_DIR rejects relative subdirs
    assert.equal(validateDownloadDir("anime", {}).ok, false);

    for (const bad of ["../etc", "a/./b", "a/../b", "..\\etc", "a\0b", "a\nb", "/tmp", "/tmp/x", "/config", "/etc/passwd", "/proc/1", "/var/log", "/app/src", "/data/x", "/private/tmp", "/System/Library", "/usr/local", "/root", 123]) {
      const res = validateDownloadDir(bad, { ARIA2_DOWNLOAD_DIR: "/downloads" });
      assert.equal(res.ok, false, `expected reject for ${JSON.stringify(bad)}`);
    }
    // sanitizeEnvDownloadDir also blocks system roots like /config
    const badEnvDir = resolveAria2Config({
      ARIA2_RPC_URL: "http://aria2:6800/jsonrpc",
      ARIA2_RPC_SECRET: SECRET,
      ARIA2_DOWNLOAD_DIR: "/config",
    });
    assert.equal(badEnvDir?.downloadDir, undefined);
  });

  it("checks download block with credential guard and download.dir error prefix", () => {
    const okEmpty = checkDownloadConfigBlock({ dir: "" });
    assert.equal(okEmpty.ok, true);
    if (okEmpty.ok) assert.deepEqual(okEmpty.value, { dir: "" });

    const badDir = checkDownloadConfigBlock({ dir: "../etc" });
    assert.equal(badDir.ok, false);
    if (!badDir.ok) assert.ok(badDir.reason.startsWith("download.dir "), `got: ${badDir.reason}`);

    const cred = checkDownloadConfigBlock({ dir: "ok", secret: "nope" });
    assert.equal(cred.ok, false);
  });

  it("resolves effective download dir for container vs external mode", () => {
    assert.equal(resolveEffectiveDownloadDir("", "/downloads"), undefined);
    assert.equal(resolveEffectiveDownloadDir("yugang", "/downloads"), "/downloads/yugang");
    assert.equal(resolveEffectiveDownloadDir("/downloads/movies", "/downloads"), "/downloads/movies");
    // Container mode blocks absolute paths outside /downloads
    assert.equal(resolveEffectiveDownloadDir("/Volumes/WD HC320/视频", "/downloads"), undefined);
    // External mode allows valid non-system absolute paths; rejects relative when envDownloadDir unset
    assert.equal(resolveEffectiveDownloadDir("/Volumes/WD HC320/视频", undefined), "/Volumes/WD HC320/视频");
    assert.equal(resolveEffectiveDownloadDir("anime", undefined), undefined);
    assert.equal(resolveEffectiveDownloadDir("anime", "/Volumes/WD HC320/下载"), "/Volumes/WD HC320/下载/anime");
  });

  it("integrates with loadFishConfig and createConfigTool set download.dir", async () => {
    const prevEnv = process.env.ARIA2_DOWNLOAD_DIR;
    process.env.ARIA2_DOWNLOAD_DIR = "/downloads";
    try {
      const cfgPath = TEMP_CFG_PATH;
      const defaults = loadFishConfig({ path: cfgPath });
      assert.deepEqual(defaults.config.download, DEFAULT_DOWNLOAD_CONFIG);

      writeFileSync(cfgPath, JSON.stringify({ download: { dir: "init" } }), "utf8");
      const loaded = loadFishConfig({ path: cfgPath });
      assert.deepEqual(loaded.config.download, { dir: "init" });

      const prompts = loadPrompts(join(ROOT, "prompt"));
      const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
      mergeToolMessages(manifests, prompts.messages);
      const reg = createConfigTool(manifests.get("config")!, {
        prompts,
        mediaRoot: TEMP_DIR,
        master: "10001",
        chatKeyOf: () => "qq:private:10001",
        triggerOf: () => ({ mentionsBot: false, userId: 10001 }),
      } as any);
      assert.ok(reg);

      const api = {
        conversationId: "conv-private",
        snapshot: async () => ({ run: { inputs: [{}] } }),
      };
      const setOk = (await (reg as any).execute({ action: "set", field: "download.dir", value: "anime" }, api, {})) as {
        output: Array<{ text: string }>;
      };
      assert.match(setOk.output.map((o) => o.text).join("\n"), /anime/);
      assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).download.dir, "anime");

      await (reg as any).execute({ action: "set", field: "download.dir", value: "" }, api, {});
      assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).download.dir, "");

      await assert.rejects(
        () => (reg as any).execute({ action: "set", field: "download.dir", value: "../etc" }, api, {}),
        /download\.dir/,
      );
      assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).download.dir, "");
    } finally {
      if (prevEnv === undefined) delete process.env.ARIA2_DOWNLOAD_DIR;
      else process.env.ARIA2_DOWNLOAD_DIR = prevEnv;
    }
  });
});

describe("createAria2Client", () => {
  it("deduplicates against active/waiting queues and sends token + dir for new magnets", async () => {
    const calls: Array<{ method: string; params: unknown[] }> = [];
    const client = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { id: string; method: string; params: unknown[] };
          calls.push({ method: body.method, params: body.params });
          if (body.method === "system.multicall") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              result: [[[]], [[]]],
            });
          }
          if (body.method === "aria2.addUri") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              result: "0123456789abcdef",
            });
          }
          throw new Error(`unexpected method: ${body.method}`);
        },
      },
    );

    const added = await client.addMagnet(MAGNET_A, { dir: "/downloads/anime" });
    assert.equal(added.gid, "0123456789abcdef");
    assert.equal(added.infoHash, HASH_A);
    assert.equal(added.duplicate, false);
    assert.equal(added.dir, "/downloads/anime");

    assert.equal(calls[0].method, "system.multicall");
    const subCalls = calls[0].params[0] as Array<{ methodName: string; params: unknown[] }>;
    assert.equal(subCalls[0].methodName, "aria2.tellActive");
    assert.equal(subCalls[1].methodName, "aria2.tellWaiting");
    assert.equal(subCalls[1].params[1], 0);
    assert.equal(subCalls[1].params[2], 1000);
    assert.ok(Array.isArray(subCalls[1].params[3]));

    assert.equal(calls[1].method, "aria2.addUri");
    assert.equal(calls[1].params[0], `token:${SECRET}`);
    assert.deepEqual(calls[1].params[1], [`magnet:?xt=urn:btih:${HASH_A}&dn=SampleShow`]);
    assert.deepEqual(calls[1].params[2], { dir: "/downloads/anime" });
  });

  it("addHttpUrl validates URL/filename with zero fetch calls, dedupes by uri and sends token + dir + out", async () => {
    let fetchCount = 0;
    const invalid = createAria2Client({ rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET }, {
      fetch: async () => {
        fetchCount += 1;
        throw new Error("must not fetch");
      },
    });
    await assert.rejects(invalid.addHttpUrl("http://127.0.0.1/a.zip"), (err: unknown) => err instanceof Aria2Error && err.code === "invalid_url");
    await assert.rejects(invalid.addHttpUrl("ftp://example.com/a.zip"), (err: unknown) => err instanceof Aria2Error && err.code === "invalid_url");
    await assert.rejects(invalid.addHttpUrl("https://example.com/a.zip", { filename: "../x" }), (err: unknown) => err instanceof Aria2Error && err.code === "invalid_filename");
    await assert.rejects(invalid.addHttpUrl("https://example.com/a.zip", { filename: ".hidden" }), (err: unknown) => err instanceof Aria2Error && err.code === "invalid_filename");
    assert.equal(fetchCount, 0);

    const calls: Array<{ method: string; params: unknown[] }> = [];
    const client = createAria2Client({ rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET }, {
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { id: string; method: string; params: unknown[] };
        calls.push({ method: body.method, params: body.params });
        if (body.method === "system.multicall") {
          return jsonResponse({
            jsonrpc: "2.0",
            id: body.id,
            result: [[[]], [[{ gid: "aaaaaaaaaaaaaaaa", status: "waiting", totalLength: "5", files: [{ uris: [{ uri: "https://cdn.example.com/old.zip" }] }] }]]],
          });
        }
        return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "bbbbbbbbbbbbbbbb" });
      },
    });
    const dup = await client.addHttpUrl("https://cdn.example.com/old.zip");
    assert.equal(dup.duplicate, true);
    assert.equal(dup.gid, "aaaaaaaaaaaaaaaa");
    assert.equal(dup.status, "waiting");
    assert.equal(calls.length, 1);

    const added = await client.addHttpUrl("https://example.com/a.zip#frag", { filename: " Show.zip ", dir: "/downloads/anime" });
    assert.equal(added.duplicate, false);
    assert.equal(added.gid, "bbbbbbbbbbbbbbbb");
    assert.equal(added.url, "https://example.com/a.zip");
    assert.equal(added.filename, "Show.zip");
    assert.equal(added.dir, "/downloads/anime");
    const add = calls[calls.length - 1];
    assert.equal(add.method, "aria2.addUri");
    assert.equal(add.params[0], `token:${SECRET}`);
    assert.deepEqual(add.params[1], ["https://example.com/a.zip"]);
    assert.deepEqual(add.params[2], { dir: "/downloads/anime", out: "Show.zip" });
  });

  it("returns duplicate: true without calling addUri when infoHash is already queued", async () => {
    let addUriCalled = false;
    const client = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { id: string; method: string };
          if (body.method === "system.multicall") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              result: [
                [[{ gid: "aaaabbbbccccdddd", status: "active", infoHash: HASH_A.toUpperCase() }]],
                [[]],
              ],
            });
          }
          if (body.method === "aria2.addUri") addUriCalled = true;
          throw new Error(`unexpected method: ${body.method}`);
        },
      },
    );

    const res = await client.addMagnet(MAGNET_A);
    assert.equal(res.duplicate, true);
    assert.equal(res.gid, "aaaabbbbccccdddd");
    assert.equal(res.status, "active");
    assert.equal(addUriCalled, false);
  });

  it("serializes concurrent addMagnet calls for the same infoHash (no TOCTOU double submit)", async () => {
    let addUriCount = 0;
    const queued: Array<{ gid: string; status: string; infoHash: string }> = [];
    const client = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { id: string; method: string };
          if (body.method === "system.multicall") {
            await new Promise((r) => setTimeout(r, 15));
            return jsonResponse({ jsonrpc: "2.0", id: body.id, result: [[queued], [[]]] });
          }
          if (body.method === "aria2.addUri") {
            addUriCount += 1;
            const gid = "1111222233334444";
            queued.push({ gid, status: "active", infoHash: HASH_A });
            return jsonResponse({ jsonrpc: "2.0", id: body.id, result: gid });
          }
          throw new Error(`unexpected: ${body.method}`);
        },
      },
    );

    const [r1, r2] = await Promise.all([client.addMagnet(MAGNET_A), client.addMagnet(MAGNET_A)]);
    assert.equal(addUriCount, 1);
    assert.equal(r1.duplicate, false);
    assert.equal(r2.duplicate, true);
    assert.equal(r1.gid, r2.gid);
  });

  it("rejects non-magnet URIs and invalid GIDs with zero fetch calls", async () => {
    let fetchCount = 0;
    const client = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async () => {
          fetchCount += 1;
          return jsonResponse({});
        },
      },
    );

    await assert.rejects(
      () => client.addMagnet("http://127.0.0.1/a.bin"),
      (err: unknown) => err instanceof Aria2Error && err.code === "invalid_magnet",
    );
    await assert.rejects(
      () => client.addMagnet("file:///etc/passwd"),
      (err: unknown) => err instanceof Aria2Error && err.code === "invalid_magnet",
    );
    await assert.rejects(
      () => client.tellStatus("not-a-gid"),
      (err: unknown) => err instanceof Aria2Error && err.code === "invalid_gid",
    );
    await assert.rejects(
      () => client.removeTask("../bad"),
      (err: unknown) => err instanceof Aria2Error && err.code === "invalid_gid",
    );
    assert.equal(fetchCount, 0);
  });

  it("parses tellStatus, listTasks, and removeTask fallback to removeDownloadResult", async () => {
    const methods: string[] = [];
    const client = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { id: string; method: string };
          methods.push(body.method);
          if (body.method === "aria2.tellStatus") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                gid: "0123456789abcdef",
                status: "active",
                infoHash: HASH_A,
                totalLength: "1000",
                completedLength: "250",
                downloadSpeed: "50",
                uploadSpeed: "10",
                connections: "8",
                numSeeders: "3",
                dir: "/downloads",
                bittorrent: { info: { name: "TestAnime" } },
              },
            });
          }
          if (body.method === "system.multicall") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              result: [
                [[{ gid: "1111111111111111", status: "active", totalLength: "100", completedLength: "50", downloadSpeed: "10", uploadSpeed: "0", connections: "2", files: [{ path: "/downloads/foo.mkv" }] }]],
                [[]],
                [[{ gid: "2222222222222222", status: "complete", totalLength: "200", completedLength: "200", downloadSpeed: "0", uploadSpeed: "0", connections: "0" }]],
              ],
            });
          }
          if (body.method === "aria2.remove") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: 1, message: "Active Download not found for GID#2222222222222222" },
            });
          }
          if (body.method === "aria2.removeDownloadResult") {
            return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "OK" });
          }
          throw new Error(`unexpected: ${body.method}`);
        },
      },
    );

    const status = await client.tellStatus("0123456789abcdef");
    assert.equal(status.name, "TestAnime");
    assert.equal(status.progressPercent, 25);
    assert.equal(status.numSeeders, 3);
    assert.equal(status.totalLength, 1000);

    const list = await client.listTasks({ limit: 50 });
    assert.equal(list.active.length, 1);
    assert.equal(list.active[0].name, "foo.mkv");
    assert.equal(list.stopped.length, 1);

    const rem = await client.removeTask("2222222222222222");
    assert.deepEqual(rem, { gid: "2222222222222222", removed: true });
    assert.ok(methods.includes("aria2.remove"));
    assert.ok(methods.includes("aria2.removeDownloadResult"));
  });

  it("redacts aria2 RPC secret from HTTP and JSON-RPC error messages", async () => {
    const client401 = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async () => new Response(`Unauthorized token=${SECRET}`, { status: 401 }),
      },
    );
    await assert.rejects(
      () => client401.listTasks(),
      (err: unknown) =>
        err instanceof Aria2Error &&
        err.code === "auth_failed" &&
        !err.message.includes(SECRET),
    );

    const client500 = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async () =>
          jsonResponse({
            jsonrpc: "2.0",
            id: "1",
            error: { code: -1, message: `bad secret ${SECRET} leaked` },
          }),
      },
    );
    await assert.rejects(
      () => client500.listTasks(),
      (err: unknown) =>
        err instanceof Aria2Error &&
        err.code === "rpc_error" &&
        !err.message.includes(SECRET),
    );
  });

  it("follows followedBy GID in tellStatus/removeTask, rejects multicall faults, and uses tellStopped offset -1", async () => {
    const calls: Array<{ method: string; params: unknown[] }> = [];
    const client = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { id: string; method: string; params: unknown[] };
          calls.push({ method: body.method, params: body.params });
          if (body.method === "aria2.tellStatus" && body.params[1] === "aaaa000000000001") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                gid: "aaaa000000000001",
                status: "complete",
                followedBy: ["bbbb000000000002"],
                totalLength: "100",
                completedLength: "100",
              },
            });
          }
          if (body.method === "aria2.tellStatus" && body.params[1] === "bbbb000000000002") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                gid: "bbbb000000000002",
                status: "active",
                totalLength: "2000",
                completedLength: "400",
                downloadSpeed: "100",
                bittorrent: { info: { name: "RealContent.mkv" } },
              },
            });
          }
          if (body.method === "aria2.remove" || body.method === "aria2.removeDownloadResult") {
            return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "OK" });
          }
          if (body.method === "system.multicall") {
            return jsonResponse({
              jsonrpc: "2.0",
              id: body.id,
              result: [
                [[{ gid: "1111111111111111", status: "active" }, { gid: "2222222222222222", status: "active" }]],
                [[]],
                [[]],
              ],
            });
          }
          throw new Error(`unexpected: ${body.method}`);
        },
      },
    );

    const status = await client.tellStatus("aaaa000000000001");
    assert.equal(status.gid, "bbbb000000000002");
    assert.equal(status.status, "active");
    assert.equal(status.name, "RealContent.mkv");

    await client.removeTask("aaaa000000000001");
    const removedGids = calls.filter((c) => c.method === "aria2.remove").map((c) => c.params[1]);
    assert.deepEqual(removedGids, ["bbbb000000000002", "aaaa000000000001"]);

    const list = await client.listTasks({ limit: 1 });
    assert.equal(list.active.length, 2, "tellActive must not be sliced by limit");
    const mc = calls.find((c) => c.method === "system.multicall")!;
    const sub = mc.params[0] as Array<{ methodName: string; params: unknown[] }>;
    assert.equal(sub[2].methodName, "aria2.tellStopped");
    assert.equal(sub[2].params[1], -1);

    // Multicall fault must throw auth_failed and redact secret
    const faultClient = createAria2Client(
      { rpcUrl: "http://aria2:6800/jsonrpc", secret: SECRET },
      {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { id: string };
          return jsonResponse({
            jsonrpc: "2.0",
            id: body.id,
            result: [{ faultCode: 1, faultString: `Unauthorized secret=${SECRET}` }],
          });
        },
      },
    );
    await assert.rejects(
      () => faultClient.listTasks(),
      (err: unknown) => err instanceof Aria2Error && err.code === "auth_failed" && !err.message.includes(SECRET),
    );
    await assert.rejects(
      () => faultClient.addMagnet(MAGNET_A),
      (err: unknown) => err instanceof Aria2Error && err.code === "auth_failed" && !err.message.includes(SECRET),
    );
  });

  it("formats byte sizes readably", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1024), "1.0 KB");
    assert.equal(formatBytes(1024 * 1024 * 2.5), "2.5 MB");
    assert.equal(formatBytes(1024 ** 3 * 1.25), "1.25 GB");
  });
});
