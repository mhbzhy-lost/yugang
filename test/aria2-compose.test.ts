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

describe("aria2 sidecar security invariants", () => {
  it("runs as non-root 501:501 with read_only, cap_drop ALL, no-new-privileges, zero host ports, and off sandbox-net", () => {
    const df = read("docker/Dockerfile.aria2");
    assert.match(df, /^USER\s+501:501\s*$/m);

    const compose = read("compose.yaml");
    const aria2Start = compose.indexOf("\n  aria2:");
    assert.ok(aria2Start > 0, "aria2 service missing in compose.yaml");
    const nextService = compose.slice(aria2Start + 9).search(/\n(?:  [a-z0-9_-]+:|networks:)/);
    const aria2Block = nextService > 0 ? compose.slice(aria2Start, aria2Start + 9 + nextService) : compose.slice(aria2Start);

    assert.match(aria2Block, /user:\s*"501:501"/);
    assert.match(aria2Block, /read_only:\s*true/);
    assert.match(aria2Block, /cap_drop:\s*\n\s*-\s*ALL/);
    assert.match(aria2Block, /no-new-privileges:true/);
    assert.doesNotMatch(aria2Block, /^\s*ports:/m);
    assert.doesNotMatch(aria2Block, /sandbox-net/);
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

