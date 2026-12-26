import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Aria2Error, type Aria2Client } from "../src/external/aria2.ts";
import {
  createCompositeDownloadClient,
  createQBittorrentClient,
  resolveDownloadBackends,
  resolveQBittorrentConfig,
} from "../src/external/qbittorrent.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HASH_A = "306956335e0c3623017540c7763bddd70a9b8d6b";
const HASH_B = "4e34b15b9cfe30c6a933deff70fe9f6bad2f0a3a";
const MAGNET_A = `magnet:?xt=urn:btih:${HASH_A}&dn=DemoVideo`;

test("resolveQBittorrentConfig: 缺 URL 或密码 fail-closed，合法配置规范化去尾斜杠与缺省用户名", () => {
  assert.equal(resolveQBittorrentConfig({}), undefined);
  assert.equal(resolveQBittorrentConfig({ QBITTORRENT_URL: "http://qb:8080" }), undefined);
  assert.equal(resolveQBittorrentConfig({ QBITTORRENT_PASSWORD: "secret" }), undefined);
  assert.equal(resolveQBittorrentConfig({ QBITTORRENT_URL: "ftp://qb:8080", QBITTORRENT_PASSWORD: "secret" }), undefined);

  const cfg = resolveQBittorrentConfig({
    QBITTORRENT_URL: "http://qbittorrent:8080///",
    QBITTORRENT_PASSWORD: "top-secret-password",
    QBITTORRENT_DOWNLOAD_DIR: "/downloads",
  });
  assert.deepEqual(cfg, {
    baseUrl: "http://qbittorrent:8080",
    username: "admin",
    password: "top-secret-password",
    downloadDir: "/downloads",
  });
});

test("createQBittorrentClient: 自动登录、403 重登、磁力去重与提交、状态映射、删除与密码脱敏", async () => {
  let loginCalls = 0;
  let expiredOnce = false;
  const torrents = new Map<string, Record<string, unknown>>();
  const deletePayloads: string[] = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = new Headers(init?.headers);

    if (path === "/api/v2/auth/login") {
      loginCalls += 1;
      const params = new URLSearchParams(body);
      if (params.get("password") !== "super-secret-pw") {
        return new Response("Fails.", { status: 200 });
      }
      return new Response(loginCalls === 1 ? "Ok." : null, {
        status: loginCalls === 1 ? 200 : 204,
        headers: { "set-cookie": loginCalls === 1 ? `SID=sid-${loginCalls}; HttpOnly; Path=/` : `QBT_SID_8080=sid-${loginCalls}; HttpOnly; Path=/` },
      });
    }

    // 模拟第 1 次会话过期触发 403 自动重登
    if (!expiredOnce && path === "/api/v2/torrents/info" && headers.get("cookie") === "SID=sid-1" && torrents.size > 0) {
      expiredOnce = true;
      return new Response("Forbidden", { status: 403 });
    }

    if (path === "/api/v2/torrents/info") {
      const hashes = url.searchParams.get("hashes")?.split("|").filter(Boolean);
      const list = hashes
        ? hashes.map((h) => torrents.get(h)).filter((x): x is Record<string, unknown> => Boolean(x))
        : [...torrents.values()];
      return new Response(JSON.stringify(list), { status: 200, headers: { "content-type": "application/json" } });
    }

    if (path === "/api/v2/torrents/add") {
      const params = new URLSearchParams(body);
      const rawUrl = params.get("urls") ?? "";
      const savepath = params.get("savepath") ?? "/downloads";
      const match = /btih:([0-9a-f]{40})/i.exec(rawUrl);
      if (!match) return new Response("Fails.", { status: 200 });
      const h = match[1]!.toLowerCase();
      torrents.set(h, {
        hash: h,
        infohash_v1: h,
        name: "DemoVideo",
        state: "downloading",
        total_size: 1_000_000,
        completed: 250_000,
        dlspeed: 512_000,
        upspeed: 10_000,
        num_seeds: 5,
        num_leechs: 12,
        progress: 0.25,
        save_path: savepath,
      });
      return new Response("Ok.", { status: 200 });
    }

    if (path === "/api/v2/torrents/delete") {
      deletePayloads.push(body);
      const params = new URLSearchParams(body);
      for (const h of (params.get("hashes") ?? "").split("|")) torrents.delete(h);
      return new Response("", { status: 200 });
    }

    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const client = createQBittorrentClient(
    { baseUrl: "http://qb:8080", username: "admin", password: "super-secret-pw", downloadDir: "/downloads" },
    { fetch: mockFetch },
  );

  // 1. 提交新磁力
  const added = await client.addMagnet(MAGNET_A);
  assert.equal(added.duplicate, false);
  assert.equal(added.gid, HASH_A);
  assert.equal(added.infoHash, HASH_A);
  assert.equal(added.dir, "/downloads");
  assert.equal(loginCalls, 1);

  // 2. 再次提交同磁力触发 403 自动重登 + 去重返回 duplicate: true
  const dup = await client.addMagnet(MAGNET_A);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.gid, HASH_A);
  assert.equal(loginCalls, 2);

  // 3. 加入完成态与排队态任务，校验 listTasks 分桶与 tellStatus 前缀匹配
  torrents.set(HASH_B, {
    hash: HASH_B,
    name: "DoneMovie",
    state: "stalledUP",
    total_size: 2_000_000,
    completed: 2_000_000,
    dlspeed: 0,
    upspeed: 0,
    num_seeds: 10,
    num_leechs: 0,
    progress: 1,
    save_path: "/downloads",
  });
  const list = await client.listTasks();
  assert.equal(list.active.length, 1);
  assert.equal(list.active[0]!.progressPercent, 25);
  assert.equal(list.active[0]!.connections, 17);
  assert.equal(list.active[0]!.numSeeders, 5);
  assert.equal(list.stopped.length, 1);
  assert.equal(list.stopped[0]!.status, "complete");

  const byPrefix = await client.tellStatus(HASH_A.slice(0, 12));
  assert.equal(byPrefix.gid, HASH_A);

  // 4. 删除任务（不删本地文件）
  const removed = await client.removeTask(HASH_A);
  assert.equal(removed.removed, true);
  assert.match(deletePayloads[0]!, /deleteFiles=false/);

  // 5. 错误脱敏：密码绝不进异常消息
  const badClient = createQBittorrentClient(
    { baseUrl: "http://qb:8080", username: "admin", password: "wrong-secret-xyz" },
    {
      fetch: (async () => {
        throw new Error("boom wrong-secret-xyz");
      }) as unknown as typeof fetch,
    },
  );
  await assert.rejects(
    () => badClient.listTasks(),
    (err: unknown) => err instanceof Aria2Error && !err.message.includes("wrong-secret-xyz"),
  );
});

test("createCompositeDownloadClient: 磁力走 qB、直链走 aria2、列表双端聚合与单端故障容错", async () => {
  const calls: string[] = [];
  const qb: Aria2Client = {
    addMagnet: async () => (calls.push("qb:addMagnet"), { gid: HASH_A, infoHash: HASH_A, duplicate: false }),
    addHttpUrl: async () => {
      throw new Error("should not call qb.addHttpUrl");
    },
    tellStatus: async (id) => (calls.push(`qb:status:${id}`), { gid: id, status: "active", name: "bt", totalLength: 100, completedLength: 50, downloadSpeed: 10, uploadSpeed: 0, connections: 3, progressPercent: 50 }),
    listTasks: async () => ({
      active: [{ gid: HASH_A, status: "active", name: "bt", totalLength: 100, completedLength: 50, downloadSpeed: 10, uploadSpeed: 0, connections: 3, progressPercent: 50 }],
      waiting: [],
      stopped: [],
    }),
    removeTask: async (id) => (calls.push(`qb:remove:${id}`), { gid: id, removed: true }),
  };
  const aria2: Aria2Client = {
    addMagnet: async () => {
      throw new Error("should prefer qb for magnet");
    },
    addHttpUrl: async (url) => (calls.push("aria2:addHttpUrl"), { gid: "0123456789abcdef", url, duplicate: false }),
    tellStatus: async (id) => (calls.push(`aria2:status:${id}`), { gid: id, status: "active", name: "http.zip", totalLength: 200, completedLength: 100, downloadSpeed: 20, uploadSpeed: 0, connections: 1, progressPercent: 50 }),
    listTasks: async () => ({
      active: [{ gid: "0123456789abcdef", status: "active", name: "http.zip", totalLength: 200, completedLength: 100, downloadSpeed: 20, uploadSpeed: 0, connections: 1, progressPercent: 50 }],
      waiting: [],
      stopped: [],
    }),
    removeTask: async (id) => (calls.push(`aria2:remove:${id}`), { gid: id, removed: true }),
  };

  const composite = createCompositeDownloadClient({ qbittorrent: qb, aria2 });
  await composite.addMagnet(MAGNET_A);
  await composite.addHttpUrl("https://example.com/a.zip");
  await composite.tellStatus(HASH_A);
  await composite.tellStatus("0123456789abcdef");
  await composite.removeTask(HASH_A);
  await composite.removeTask("0123456789abcdef");

  assert.deepEqual(calls, [
    "qb:addMagnet",
    "aria2:addHttpUrl",
    `qb:status:${HASH_A}`,
    "aria2:status:0123456789abcdef",
    `qb:remove:${HASH_A}`,
    "aria2:remove:0123456789abcdef",
  ]);

  const merged = await composite.listTasks();
  assert.equal(merged.active.length, 2);

  // 单端故障容错：aria2 离线时仍正常返回 qB 队列
  const degraded = createCompositeDownloadClient({
    qbittorrent: qb,
    aria2: { ...aria2, listTasks: async () => Promise.reject(new Aria2Error("network_error", "aria2 down")) },
  });
  const partial = await degraded.listTasks();
  assert.equal(partial.active.length, 1);
  assert.equal(partial.active[0]!.gid, HASH_A);

  // resolveDownloadBackends 仅配 qB 也视为 configured
  const qbOnly = resolveDownloadBackends({ QBITTORRENT_URL: "http://qb:8080", QBITTORRENT_PASSWORD: "pw" });
  assert.equal(qbOnly.configured, true);
  assert.deepEqual(qbOnly.secrets, ["pw"]);
});

test("compose.yaml: qbittorrent sidecar 固定 digest、长语法绑定外置盘且不阻断 fish 启动", () => {
  const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");
  const qbStart = compose.indexOf("\n  qbittorrent:");
  assert.ok(qbStart > 0, "qbittorrent service missing in compose.yaml");
  const nextSection = compose.indexOf("\nnetworks:", qbStart);
  const qbBlock = compose.slice(qbStart, nextSection > qbStart ? nextSection : undefined);

  assert.match(qbBlock, /image:\s*lscr\.io\/linuxserver\/qbittorrent@sha256:[0-9a-f]{64}/);
  assert.match(qbBlock, /container_name:\s*yugang-qbittorrent/);
  assert.match(qbBlock, /16881:16881\/tcp/);
  assert.match(qbBlock, /16881:16881\/udp/);
  assert.doesNotMatch(qbBlock, /8080:8080/);
  assert.match(qbBlock, /create_host_path:\s*false/);
  assert.match(qbBlock, /\$\{QBITTORRENT_CONFIG_DIR:-\.\.\/yugang-qbittorrent\}:\/config/);
  assert.doesNotMatch(qbBlock, /\.\/var\/qbittorrent:\/config/);

  const fishStart = compose.indexOf("\n  fish:");
  const sixtyStart = compose.indexOf("\n  sixty:");
  const fishBlock = compose.slice(fishStart, sixtyStart);
  assert.match(fishBlock, /QBITTORRENT_URL:\s*http:\/\/qbittorrent:8080/);
  assert.match(fishBlock, /NO_PROXY:.*\bqbittorrent\b/);
  const dependsBlock = fishBlock.match(/depends_on:[\s\S]*?(?=\n\s{4}\w+:)/)?.[0] ?? "";
  assert.doesNotMatch(dependsBlock, /\bqbittorrent\b/);
});
