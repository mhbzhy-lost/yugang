/**
 * test/aria2-compose.test.ts — aria2 sidecar Dockerfile、entrypoint 配置生成与 compose.yaml 不变量单测。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("docker/Dockerfile.aria2", () => {
  it("pins same digest as root Dockerfile, runs as 501:501, and checks aria2c --version", () => {
    const rootFrom = read("Dockerfile").match(/^FROM\s+(\S+)/m)?.[1];
    assert.ok(rootFrom && rootFrom.includes("@sha256:"), `root Dockerfile missing digest: ${rootFrom}`);

    const df = read("docker/Dockerfile.aria2");
    assert.ok(df.includes(`FROM ${rootFrom}`), "Dockerfile.aria2 must reuse exact root digest");
    assert.match(df, /\baria2\b/);
    assert.match(df, /\bca-certificates\b/);
    assert.match(df, /\bprocps\b/);
    assert.match(df, /groupadd\s+-g\s+501\s+aria2/);
    assert.match(df, /useradd\s+-u\s+501\s+-g\s+501/);
    assert.match(df, /^USER\s+501:501\s*$/m);
    assert.match(df, /aria2c\s+--version/);
    assert.doesNotMatch(df, /\bnpm\s+(install|ci)\b/);
  });
});

describe("docker/aria2-entrypoint.mjs", () => {
  it("generates secure config with secret, DHT persistence, and session resume", async () => {
    // @ts-expect-error -- pure .mjs container entrypoint has no .d.ts
    const mod = await import("../docker/aria2-entrypoint.mjs");
    const withSecret = mod.buildAria2Conf(
      { ARIA2_RPC_SECRET: "my-secret-value" },
      { sessionExists: true },
    );
    assert.equal(withSecret.secretConfigured, true);
    assert.match(withSecret.confText, /^rpc-listen-all=true$/m);
    assert.match(withSecret.confText, /^rpc-secret=my-secret-value$/m);
    assert.match(withSecret.confText, /^dir=\/downloads$/m);
    assert.match(withSecret.confText, /^save-session=\/config\/aria2\.session$/m);
    assert.match(withSecret.confText, /^save-session-interval=60$/m);
    assert.match(withSecret.confText, /^input-file=\/config\/aria2\.session$/m);
    assert.match(withSecret.confText, /^dht-file-path=\/config\/dht\.dat$/m);
    assert.match(withSecret.confText, /^dht-entry-point=dht\.transmissionbt\.com:6881$/m);
    assert.match(withSecret.confText, /^seed-time=0$/m);
    assert.match(withSecret.confText, /^enable-dht=true$/m);
    assert.match(withSecret.confText, /^enable-peer-exchange=true$/m);
    assert.match(withSecret.confText, /^bt-max-peers=100$/m);
    assert.match(withSecret.confText, /^bt-tracker=https:\/\/.*udp:\/\//m);
    assert.match(withSecret.confText, /^bt-enable-lpd=false$/m);
    assert.match(withSecret.confText, /^continue=true$/m);
    assert.match(withSecret.confText, /^auto-file-renaming=true$/m);
    assert.match(withSecret.confText, /^max-connection-per-server=8$/m);
    assert.match(withSecret.confText, /^split=8$/m);
    assert.match(withSecret.confText, /^min-split-size=4M$/m);

    const noSession = mod.buildAria2Conf(
      { ARIA2_RPC_SECRET: "my-secret-value" },
      { sessionExists: false },
    );
    assert.doesNotMatch(noSession.confText, /^input-file=/m);
  });

  it("restricts RPC to loopback with ephemeral secret when ARIA2_RPC_SECRET is unset", async () => {
    // @ts-expect-error -- pure .mjs container entrypoint has no .d.ts
    const mod = await import("../docker/aria2-entrypoint.mjs");
    const withoutSecret = mod.buildAria2Conf({}, { sessionExists: false });
    assert.equal(withoutSecret.secretConfigured, false);
    assert.match(withoutSecret.confText, /^rpc-listen-all=false$/m);
    const match = withoutSecret.confText.match(/^rpc-secret=(.+)$/m);
    assert.ok(match && match[1].length >= 16, "must generate strong ephemeral rpc-secret");
  });

  it("writes all-proxy and no-proxy when ARIA2_PROXY is a valid http(s) URL, and ignores none/direct/invalid values", async () => {
    // @ts-expect-error -- pure .mjs container entrypoint has no .d.ts
    const mod = await import("../docker/aria2-entrypoint.mjs");
    const withProxy = mod.buildAria2Conf(
      { ARIA2_RPC_SECRET: "s", ARIA2_PROXY: "http://host.docker.internal:7897" },
      { sessionExists: false },
    );
    assert.equal(withProxy.proxy, "http://host.docker.internal:7897");
    assert.match(withProxy.confText, /^all-proxy=http:\/\/host\.docker\.internal:7897$/m);
    assert.match(withProxy.confText, /^no-proxy=.*host\.docker\.internal/m);

    for (const bad of ["", "none", "direct", "socks5://127.0.0.1:1080", "http://bad\nseed-time=999"]) {
      const res = mod.buildAria2Conf({ ARIA2_RPC_SECRET: "s", ARIA2_PROXY: bad }, { sessionExists: false });
      assert.equal(res.proxy, undefined);
      assert.doesNotMatch(res.confText, /^all-proxy=/m);
      assert.doesNotMatch(res.confText, /^seed-time=999$/m);
    }
  });
});

describe("compose.yaml aria2 sidecar invariants", () => {
  it("defines hardened aria2 service with long-syntax bind mount and wires fish without hard depends_on", () => {
    const compose = read("compose.yaml");
    assert.doesNotMatch(compose, /^volumes:\s*$/m, "must have zero top-level named volumes");

    const aria2Start = compose.indexOf("\n  aria2:");
    assert.ok(aria2Start > 0, "aria2 service missing in compose.yaml");
    const nextService = compose.slice(aria2Start + 9).search(/\n(?:  [a-z0-9_-]+:|networks:)/);
    const aria2Block = nextService > 0 ? compose.slice(aria2Start, aria2Start + 9 + nextService) : compose.slice(aria2Start);

    assert.match(aria2Block, /dockerfile:\s*docker\/Dockerfile\.aria2/);
    assert.match(aria2Block, /image:\s*yugang-aria2:latest/);
    assert.match(aria2Block, /container_name:\s*yugang-aria2/);
    assert.match(aria2Block, /init:\s*true/);
    assert.match(aria2Block, /user:\s*"501:501"/);
    assert.match(aria2Block, /read_only:\s*true/);
    assert.match(aria2Block, /cap_drop:\s*\n\s*-\s*ALL/);
    assert.match(aria2Block, /no-new-privileges:true/);
    assert.match(aria2Block, /pids_limit:\s*128/);
    assert.match(aria2Block, /mem_limit:\s*1g/);
    assert.doesNotMatch(aria2Block, /^\s*ports:/m);
    assert.doesNotMatch(aria2Block, /sandbox-net/);
    assert.match(aria2Block, /type:\s*bind/);
    assert.match(aria2Block, /source:\s*\$\{ARIA2_HOST_DOWNLOAD_DIR:-\/Volumes\/WD HC320\/下载\}/);
    assert.match(aria2Block, /target:\s*\/downloads/);
    assert.match(aria2Block, /create_host_path:\s*false/);
    assert.match(aria2Block, /\.\/var\/aria2:\/config/);
    assert.match(aria2Block, /HOME:\s*\/tmp/);
    assert.match(aria2Block, /XDG_CACHE_HOME:\s*\/tmp/);
    assert.match(aria2Block, /XDG_CONFIG_HOME:\s*\/tmp/);
    assert.match(aria2Block, /TZ:\s*Asia\/Shanghai/);
    assert.match(aria2Block, /ARIA2_PROXY:\s*\$\{ARIA2_PROXY:-http:\/\/host\.docker\.internal:7897\}/);
    assert.match(aria2Block, /healthcheck:/);
    assert.match(aria2Block, /pgrep.*aria2c/);

    const fishStart = compose.indexOf("\n  fish:");
    const sixtyStart = compose.indexOf("\n  sixty:");
    const fishBlock = compose.slice(fishStart, sixtyStart);
    assert.match(fishBlock, /ARIA2_RPC_URL:\s*http:\/\/aria2:6800\/jsonrpc/);
    assert.match(fishBlock, /ARIA2_RPC_SECRET:\s*\$\{ARIA2_RPC_SECRET:-\}/);
    assert.match(fishBlock, /ARIA2_DOWNLOAD_DIR:\s*\/downloads/);
    assert.match(fishBlock, /NO_PROXY:.*\baria2\b/);

    const dependsBlock = fishBlock.match(/depends_on:[\s\S]*?(?=\n\s{4}\w+:)/)?.[0] ?? "";
    assert.doesNotMatch(dependsBlock, /\baria2\b/, "fish.depends_on must not hard-block on aria2");

    const arch = JSON.parse(read("spec/architecture.json")) as {
      compose: { local_build_images: string[] };
    };
    assert.ok(arch.compose.local_build_images.includes("yugang-aria2:latest"));
  });
});
