import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";
import * as paths from "../src/paths.ts";
import { FISH_CONFIG_FIELDS, loadFishConfig } from "../src/fish-config.ts";
import { loadFishModels } from "../src/model/config.ts";
import { createConfigTool } from "../src/tools/config/tool.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE_KEY = "test-key-0123456789abcdef";

test("src/paths.ts 导出 BROWSER_PROFILES_ROOT 与 BROWSER_MEDIA_ROOT 并派生自 DATA_HOME / MEDIA_ROOT", () => {
  const rec = paths as Record<string, unknown>;
  assert.equal(typeof rec["BROWSER_PROFILES_ROOT"], "string", "缺少 BROWSER_PROFILES_ROOT");
  assert.equal(typeof rec["BROWSER_MEDIA_ROOT"], "string", "缺少 BROWSER_MEDIA_ROOT");
  assert.equal(rec["BROWSER_PROFILES_ROOT"], join(paths.DATA_HOME, "browser-profiles"));
  assert.equal(rec["BROWSER_MEDIA_ROOT"], join(paths.MEDIA_ROOT, "browser"));

  const res = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import * as p from './src/paths.ts'; console.log(JSON.stringify({ profiles: p.BROWSER_PROFILES_ROOT, media: p.BROWSER_MEDIA_ROOT }));",
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        BROWSER_PROFILES_ROOT: "/tmp/custom-browser-profiles",
        BROWSER_MEDIA_ROOT: "/tmp/custom-browser-media",
      },
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim()) as { profiles: string; media: string };
  assert.equal(parsed.profiles, "/tmp/custom-browser-profiles");
  assert.equal(parsed.media, "/tmp/custom-browser-media");
});

test("FISH_CONFIG_FIELDS 注册 browserEnabled / browserMaxSteps / browserMaxPerRound 为 hot 且严格校验整数范围", () => {
  const enabledSpec = FISH_CONFIG_FIELDS.find((f) => f.name === "browserEnabled");
  const maxStepsSpec = FISH_CONFIG_FIELDS.find((f) => f.name === "browserMaxSteps");
  const maxPerRoundSpec = FISH_CONFIG_FIELDS.find((f) => f.name === "browserMaxPerRound");

  assert.ok(enabledSpec, "FISH_CONFIG_FIELDS 缺少 browserEnabled");
  assert.ok(maxStepsSpec, "FISH_CONFIG_FIELDS 缺少 browserMaxSteps");
  assert.ok(maxPerRoundSpec, "FISH_CONFIG_FIELDS 缺少 browserMaxPerRound");

  assert.equal(enabledSpec.effect, "hot");
  assert.equal(maxStepsSpec.effect, "hot");
  assert.equal(maxPerRoundSpec.effect, "hot");

  assert.deepEqual(enabledSpec.check(true), { ok: true, value: true });
  assert.deepEqual(enabledSpec.check(false), { ok: true, value: false });
  assert.equal(enabledSpec.check("true").ok, false);
  assert.equal(enabledSpec.check(1).ok, false);

  assert.deepEqual(maxStepsSpec.check(1), { ok: true, value: 1 });
  assert.deepEqual(maxStepsSpec.check(12), { ok: true, value: 12 });
  assert.deepEqual(maxStepsSpec.check(30), { ok: true, value: 30 });
  assert.equal(maxStepsSpec.check(0).ok, false);
  assert.equal(maxStepsSpec.check(31).ok, false);
  assert.equal(maxStepsSpec.check(1.5).ok, false);
  assert.equal(maxStepsSpec.check("abc").ok, false);

  assert.deepEqual(maxPerRoundSpec.check(1), { ok: true, value: 1 });
  assert.deepEqual(maxPerRoundSpec.check(2), { ok: true, value: 2 });
  assert.deepEqual(maxPerRoundSpec.check(5), { ok: true, value: 5 });
  assert.equal(maxPerRoundSpec.check(0).ok, false);
  assert.equal(maxPerRoundSpec.check(6).ok, false);
  assert.equal(maxPerRoundSpec.check(1.5).ok, false);

  const dir = mkdtempSync(join(tmpdir(), "fish-browser-cfg-"));
  try {
    const cfgPath = join(dir, "fish.config.json");
    const def = loadFishConfig({ path: cfgPath });
    assert.equal((def.config as unknown as Record<string, unknown>)["browserEnabled"], false);
    assert.equal((def.config as unknown as Record<string, unknown>)["browserMaxSteps"], 12);
    assert.equal((def.config as unknown as Record<string, unknown>)["browserMaxPerRound"], 2);

    writeFileSync(
      cfgPath,
      JSON.stringify({ browserEnabled: true, browserMaxSteps: 20, browserMaxPerRound: 3 }),
    );
    const loaded = loadFishConfig({ path: cfgPath });
    assert.equal((loaded.config as unknown as Record<string, unknown>)["browserEnabled"], true);
    assert.equal((loaded.config as unknown as Record<string, unknown>)["browserMaxSteps"], 20);
    assert.equal((loaded.config as unknown as Record<string, unknown>)["browserMaxPerRound"], 3);
    assert.deepEqual(loaded.problems, []);

    const example = loadFishConfig({ path: join(ROOT, "fish.config.example") });
    assert.deepEqual(example.problems, []);
    assert.equal((example.config as unknown as Record<string, unknown>)["browserEnabled"], false);
    assert.equal((example.config as unknown as Record<string, unknown>)["browserMaxSteps"], 12);
    assert.equal((example.config as unknown as Record<string, unknown>)["browserMaxPerRound"], 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("models.browser 缺省回退 main、显式配置优先，且 config 工具 models_switch 支持 role: browser", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fish-browser-role-"));
  try {
    const modelsPath = join(dir, "models.json");
    const credentialsPath = join(dir, "auth.json");
    writeFileSync(
      modelsPath,
      JSON.stringify({
        models: { main: { provider: "gw", model: "Fast" } },
        providers: {
          gw: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9/v1",
            models: [{ id: "Fast", contextWindow: 1000, maxTokens: 100 }],
          },
          other: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:10/v1",
            models: [{ id: "BrowserModel", contextWindow: 4000, maxTokens: 400 }],
          },
        },
      }),
    );
    writeFileSync(credentialsPath, JSON.stringify({ gw: { key: FAKE_KEY }, other: { key: FAKE_KEY } }), {
      mode: 0o600,
    });

    const fallback = loadFishModels({ modelsPath, credentialsPath }) as unknown as Record<string, unknown>;
    assert.equal(fallback["browser"], fallback["main"], "未配置 models.browser 时应回退到 main");

    const schema = JSON.parse(readFileSync(join(ROOT, "src/tools/config/schema.json"), "utf8")) as {
      parameters: { properties: { role: { enum: string[] } } };
    };
    assert.ok(
      schema.parameters.properties.role.enum.includes("browser"),
      "src/tools/config/schema.json 的 role.enum 必须包含 browser",
    );

    const MASTER = "10001";
    const PRIVATE = "private-conv";
    const prompts = loadPrompts(join(ROOT, "prompt"));
    const manifests = loadToolManifests(join(ROOT, "src/tools"), { memeTags: prompts.memeTags });
    mergeToolMessages(manifests, prompts.messages);
    const tool = createConfigTool(manifests.get("config")!, {
      prompts,
      mediaRoot: dir,
      master: MASTER,
      chatKeyOf: (conversationId) => (conversationId === PRIVATE ? `qq:private:${MASTER}` : "qq:group:42"),
      triggerOf: () => ({ mentionsBot: false, userId: Number(MASTER) }),
      modelsPath,
    });
    assert.ok(tool);
    const api = {
      conversationId: PRIVATE,
      submissionId: "sub-1",
      callId: "call_test",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : undefined),
    } as never;

    const result = (await tool.execute(
      { action: "models_switch", role: "browser", provider: "other", model: "BrowserModel" } as never,
      api,
      {} as never,
    )) as { output: { type: string; text: string }[] };
    const text = result.output.map((item) => item.text).join("\n");
    assert.match(text, /browser/);

    const resolved = loadFishModels({ modelsPath, credentialsPath }) as unknown as {
      browser: { providerId: string; modelId: string };
    };
    assert.equal(resolved.browser.providerId, "other");
    assert.equal(resolved.browser.modelId, "BrowserModel");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docker/Dockerfile.browser、compose.yaml 与 .env.example 满足浏览器侧车隔离与编排契约", () => {
  const dockerfile = readFileSync(join(ROOT, "docker/Dockerfile.browser"), "utf8");
  // 必须复用仓内已核验的多架构 digest（与根 Dockerfile / docker/Dockerfile.sandbox 同源），且含原生 linux/arm64 Chromium
  const digestInRoot = /^FROM\s+\S+@(sha256:[0-9a-f]{64})/m.exec(readFileSync(join(ROOT, "Dockerfile"), "utf8"))?.[1];
  assert.ok(digestInRoot, "根 Dockerfile 必须固定 @sha256 digest");
  assert.match(
    dockerfile,
    new RegExp(`^FROM\\s+node:26-slim@${digestInRoot}`, "m"),
    "Dockerfile.browser 必须复用仓内已核验的 node:26-slim @sha256 多架构 digest",
  );
  assert.match(dockerfile, /^WORKDIR\s+\/srv/m);
  assert.match(dockerfile, /agent-browser@0\.45\.1/);
  assert.match(dockerfile, /apt-get install[\s\S]*chromium/);
  assert.doesNotMatch(dockerfile, /playwright/i, "浏览器 sidecar 不得再依赖 playwright");
  assert.match(dockerfile, /AGENT_BROWSER_EXECUTABLE_PATH=\/usr\/bin\/chromium/);
  assert.match(dockerfile, /\/run\/no-downloads/);
  assert.match(dockerfile, /chmod 0500 \/run\/no-downloads/);
  assert.match(dockerfile, /agent-browser --version/);
  assert.match(dockerfile, /"success":true/, "构建期 smoke 必须检查 --json 的 success 字段（--json 模式下未知 flag 也返回 exit 0）");
  assert.match(dockerfile, /USER 501:501/);
  assert.match(dockerfile, /\/srv\/server\.mjs|browser-server\/server\.mjs/);

  const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");
  const browserIdx = compose.search(/^\s{2}browser:/m);
  assert.ok(browserIdx >= 0, "compose.yaml 必须声明 browser 服务");
  const afterBrowser = compose.slice(browserIdx);
  const nextTop = afterBrowser.slice(10).search(/^(?:networks:|\s{2}[a-z][a-z0-9_-]*:)/m);
  const rawBrowserBlock = nextTop >= 0 ? afterBrowser.slice(0, nextTop + 10) : afterBrowser;
  const browserBlock = rawBrowserBlock
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

  assert.match(browserBlock, /dockerfile:\s*docker\/Dockerfile\.browser/);
  assert.match(browserBlock, /user:\s*["']?501:501["']?/);
  assert.match(browserBlock, /read_only:\s*true/, "浏览器 sidecar 必须 rootfs 只读");
  assert.match(browserBlock, /cap_drop:\s*\n\s+-\s+ALL/);
  assert.match(browserBlock, /no-new-privileges:true/);
  assert.match(browserBlock, /pids_limit:\s*256/);
  assert.match(browserBlock, /mem_limit:\s*2g/);
  assert.match(browserBlock, /shm_size:\s*["']?1gb["']?/);
  assert.match(browserBlock, /healthcheck:/);
  assert.match(browserBlock, /networks:\s*\n\s+-\s+default\b/);
  assert.doesNotMatch(browserBlock, /sandbox-net/);
  assert.doesNotMatch(browserBlock, /ports:/);
  assert.doesNotMatch(browserBlock, /\.env\b/);
  assert.doesNotMatch(browserBlock, /\.\/config\b/);
  assert.doesNotMatch(browserBlock, /fish\.db/);
  assert.doesNotMatch(browserBlock, /\.:\s*\/app|\.:\/app/);
  assert.doesNotMatch(browserBlock, /\.\/var:\/data/);
  assert.match(browserBlock, /\.\/var\/browser-profiles:\/profiles/);
  assert.doesNotMatch(browserBlock, /var\/media\/browser/, "截图落盘目录已随截屏能力一并移除");
  assert.doesNotMatch(browserBlock, /PLAYWRIGHT_BROWSERS_PATH/);
  assert.match(browserBlock, /AGENT_BROWSER_EXECUTABLE_PATH:\s*\/usr\/bin\/chromium/);

  assert.match(compose, /depends_on:\s*(?:\n\s+-\s+\S+)*\n\s+-\s+browser\b/, "fish.depends_on 必须保持 list 语法并包含 browser");
  assert.match(compose, /BROWSER_SERVER_URL:\s*http:\/\/browser:9333/);
  assert.match(compose, /BROWSER_SERVER_TOKEN:/);
  const noProxyLine = compose.split("\n").find((line) => line.includes("NO_PROXY:")) ?? "";
  assert.ok(noProxyLine.includes("browser"), `fish.NO_PROXY 必须包含 browser：${noProxyLine}`);

  const envExample = readFileSync(join(ROOT, ".env.example"), "utf8");
  for (const key of ["BROWSER_SERVER_URL", "BROWSER_SERVER_TOKEN", "BROWSER_PROFILES_ROOT", "BROWSER_MEDIA_ROOT", "BROWSER_PROXY"]) {
    assert.ok(envExample.includes(key), `.env.example 缺少 ${key}`);
  }
});
