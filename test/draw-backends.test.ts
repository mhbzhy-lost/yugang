import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

type MockHandler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

async function withMockComfy(
  handler: MockHandler,
  onWs?: (send: (payload: unknown) => void) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });

  if (onWs) {
    server.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string") {
        socket.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.on("data", (buf: Buffer) => {
        if ((buf[0] & 0x0f) === 0x08) socket.end();
      });
      const send = (payload: unknown) => {
        if (socket.destroyed) return;
        const data = Buffer.from(JSON.stringify(payload), "utf8");
        const header = data.length < 126
          ? Buffer.from([0x81, data.length])
          : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
        socket.write(Buffer.concat([header, data]));
      };
      onWs(send);
    });
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function sendJson(res: ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

test("零 IO ids.ts 与分层红线：不含 fs / fish-config 依赖", async () => {
  const ids = await import("../src/tools/draw/backends/ids.ts");
  const registry = await import("../src/tools/draw/backends/registry.ts");
  assert.equal(ids.DEFAULT_DRAW_BACKEND, "anima3.8b");
  // 结构不变量替代逐项手抄数组镜像：新增后端无需同步任何固定清单
  assert.equal(new Set(ids.DRAW_BACKEND_IDS).size, ids.DRAW_BACKEND_IDS.length, "DRAW_BACKEND_IDS 不得有重复项");
  assert.equal(
    new Set(ids.CONFIGURABLE_DRAW_BACKEND_IDS).size,
    ids.CONFIGURABLE_DRAW_BACKEND_IDS.length,
    "CONFIGURABLE_DRAW_BACKEND_IDS 不得有重复项",
  );
  assert.ok(
    (ids.CONFIGURABLE_DRAW_BACKEND_IDS as readonly string[]).includes(ids.DEFAULT_DRAW_BACKEND),
    "DEFAULT_DRAW_BACKEND 必须属于 CONFIGURABLE_DRAW_BACKEND_IDS",
  );
  assert.deepEqual(
    new Set(ids.CONFIGURABLE_DRAW_BACKEND_IDS),
    new Set(ids.DRAW_BACKEND_IDS.filter((id) => id !== "anima3.8b-wan")),
    "除专用视频底模 anima3.8b-wan 外，全部 DRAW_BACKEND_IDS 均须可配置",
  );
  assert.deepEqual(
    new Set([...registry.DRAW_BACKENDS.values()].map((b) => b.id)),
    new Set(ids.DRAW_BACKEND_IDS),
    "DRAW_BACKENDS 注册 id 集合必须与 DRAW_BACKEND_IDS 完全一致",
  );

  const idsSource = readFileSync(join(ROOT, "src/tools/draw/backends/ids.ts"), "utf8");
  assert.ok(!/from\s+["']node:/.test(idsSource), "ids.ts 不应引入 node:* 模块");
  assert.ok(!/import\s/.test(idsSource), "ids.ts 应保持零外部 import");

  for (const rel of [
    "src/tools/draw/engine.ts",
    "src/tools/draw/models.ts",
    "src/tools/draw/backends/types.ts",
    "src/tools/draw/backends/registry.ts",
    "src/tools/draw/backends/anima3.8b/index.ts",
    "src/tools/draw/backends/anima3.8b/regional-multi.ts",
    "src/tools/draw/backends/anima-primitives.ts",
    "src/tools/draw/backends/anima2.9b/index.ts",
    "src/tools/draw/backends/anima2.9b/regional-multi.ts",
    "src/tools/draw/backends/miaomiao-2.9b/index.ts",
    "src/tools/draw/backends/miaomiao-2.9b/regional-multi.ts",
    "src/tools/draw/backends/nova-2.9b/index.ts",
    "src/tools/draw/backends/nova-2.9b/regional-multi.ts",
    "src/tools/draw/backends/hooch-2.9b/index.ts",
    "src/tools/draw/backends/hooch-2.9b/regional-multi.ts",
    "src/tools/draw/backends/anima2b/index.ts",
    "src/tools/draw/backends/anima2b-v30/index.ts",
    "src/tools/draw/backends/anima3.8b-v30e25/index.ts",
    "src/tools/draw/backends/anima3.8b-v30e25/regional-multi.ts",
    "src/tools/draw/backends/anima2b-v30e25/index.ts",
    "src/tools/draw/backends/anima2b-v30e25/regional-multi.ts",
    "src/tools/draw/backends/krea2/index.ts",
    "src/tools/draw/backends/glossline-3.8b/index.ts",
    "src/tools/draw/backends/glossline-3.8b/regional-multi.ts",
    "src/tools/draw/backends/nova-reorange-2.9b/index.ts",
    "src/tools/draw/backends/nova-reorange-2.9b/regional-multi.ts",
    "src/tools/draw/backends/anima3.8b-q35/index.ts",
    "src/tools/draw/backends/anima3.8b-wan/index.ts",
  ]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    assert.ok(!src.includes("fish-config"), `${rel} 严禁 import fish-config.ts`);
  }
});

test("backends registry 键集一致、getDrawBackend 与 validateAllDrawBackends", async () => {
  const ids = await import("../src/tools/draw/backends/ids.ts");
  const registry = await import("../src/tools/draw/backends/registry.ts");
  const anima = await import("../src/tools/draw/backends/anima3.8b/index.ts");

  assert.deepEqual([...registry.DRAW_BACKENDS.keys()], [...ids.DRAW_BACKEND_IDS]);
  assert.equal(registry.getDrawBackend("anima3.8b"), anima.anima38bBackend);
  assert.equal(registry.getDrawBackend("missing"), undefined);

  const customMap = new Map([["custom", anima.anima38bBackend]]);
  assert.equal(registry.getDrawBackend("custom", customMap), anima.anima38bBackend);
  assert.equal(registry.getDrawBackend("anima3.8b", customMap), undefined);

  assert.doesNotThrow(() => registry.validateAllDrawBackends());
});

test("validateAnima38bTemplates 纯函数：篡改 7 份模板关键节点或底模名抛 contract mismatch", async () => {
  const { validateAnima38bTemplates } = await import("../src/tools/draw/backends/anima3.8b/index.ts");
  const load = (f: string) => JSON.parse(readFileSync(join(ROOT, `src/tools/draw/backends/anima3.8b/${f}`), "utf8"));
  const bundle = {
    singleChat: load("single-chat.json"),
    singleFast: load("single-fast.json"),
    single: load("single.json"),
    singleHd: load("single-hd.json"),
    multiFast: load("multi-fast.json"),
    multi: load("multi.json"),
    multiHd: load("multi-hd.json"),
  };

  assert.doesNotThrow(() => validateAnima38bTemplates(bundle));

  const badChatNode = structuredClone(bundle.singleChat);
  badChatNode["7"].class_type = "WrongNode";
  assert.throws(() => validateAnima38bTemplates({ ...bundle, singleChat: badChatNode }), /contract mismatch/);

  const badChatStage2a = structuredClone(bundle.singleChat);
  badChatStage2a["72"] = { class_type: "KSampler", inputs: {} };
  assert.throws(() => validateAnima38bTemplates({ ...bundle, singleChat: badChatStage2a }), /contract mismatch/);

  const badFastNode = structuredClone(bundle.singleFast);
  badFastNode["7"].class_type = "WrongNode";
  assert.throws(() => validateAnima38bTemplates({ ...bundle, singleFast: badFastNode }), /contract mismatch/);

  const badFastUnet = structuredClone(bundle.singleFast);
  badFastUnet["1"].inputs.unet_name = "other.safetensors";
  assert.throws(() => validateAnima38bTemplates({ ...bundle, singleFast: badFastUnet }), /contract mismatch/);

  const badMulti = structuredClone(bundle.multi);
  badMulti["11"].class_type = "WrongSampler";
  assert.throws(() => validateAnima38bTemplates({ ...bundle, multi: badMulti }), /contract mismatch/);

  const badSingle = structuredClone(bundle.single);
  badSingle["38"].class_type = "PreviewImage";
  assert.throws(() => validateAnima38bTemplates({ ...bundle, single: badSingle }), /contract mismatch/);
});

test("anima3.8b chat 模式：单阶段 864x1152 / 30 步 / 10s deadline / 零 Stage 2a / Role LoRA 93 接线", async () => {
  const { anima38bBackend, FBCACHE_PROFILES } = await import("../src/tools/draw/backends/anima3.8b/index.ts");
  const { DRAW_BACKENDS } = await import("../src/tools/draw/backends/registry.ts");

  assert.equal(anima38bBackend.capabilities.modes.chat, true);
  for (const [id, backend] of DRAW_BACKENDS) {
    if (id !== "anima3.8b") {
      assert.notEqual(backend.capabilities.modes.chat, true, `${id} 不应声明 chat 模式`);
    }
  }

  const built = anima38bBackend.buildGraph({
    mode: "chat",
    fast: true,
    prompt: "1girl, smile",
    width: 1200,
    height: 1600,
    hd: false,
    role: { inject: "aigirls, aigirls（deepseek）, blue hair", lora: { file: "aigrilsV1.0.safetensors", weight: 0.8 } },
  });
  assert.equal(built.outputNode, "9");
  assert.equal(built.outputType, "temp");
  assert.equal(built.deadline, 10_000);
  assert.equal(built.workingVariant, "draw_fast");
  assert.equal(built.stageNodes, undefined);
  assert.deepEqual(built.graph["9"]?.inputs.images, ["43", 0]);
  for (const id of ["70", "71", "72", "73", "90", "91", "92"]) {
    assert.equal(built.graph[id], undefined, `chat 模式不应包含 Stage 2a 节点 ${id}`);
  }
  assert.equal(built.graph["6"]?.inputs.width, 864);
  assert.equal(built.graph["6"]?.inputs.height, 1152);
  assert.equal(built.graph["7"]?.inputs.steps, 30);
  assert.equal(built.graph["7"]?.inputs.cfg, 4.5);
  assert.equal(built.graph["901"]?.class_type, "PatchSageAttention");
  for (const [k, v] of Object.entries(FBCACHE_PROFILES.fast)) {
    assert.equal(built.graph["902"]?.inputs[k], v);
  }
  assert.equal(built.graph["93"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(built.graph["93"]?.inputs.text, "<lora:aigrilsV1.0.safetensors:0.8>");
  assert.deepEqual(built.graph["101"]?.inputs.model, ["93", 0]);
  assert.deepEqual(built.graph["4"]?.inputs.clip, ["93", 1]);
  assert.deepEqual(built.graph["5"]?.inputs.clip, ["93", 1]);
});

test("V8 chat 模式 pos 直通词位于预设正向词之后、agent 正文之前", async () => {
  const { anima38bBackend } = await import("../src/tools/draw/backends/anima3.8b/index.ts");
  const chatPos = anima38bBackend.buildGraph({
    mode: "chat",
    fast: true,
    prompt: "1girl, smile",
    width: 1200,
    height: 1600,
    hd: false,
    pos: "bp_chat",
  } as never);
  const text4 = String(chatPos.graph["4"]?.inputs.text);
  assert.ok(
    text4.startsWith("anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, bp_chat, 1girl, smile"),
    `chat 拼接顺序：预设正向词 → 用户 pos → agent 正文：${text4}`,
  );
});

test("anima3.8b 后端四模式、ref+fast 叠加、stageNodes 与跨族降级矩阵", async () => {
  const { anima38bBackend, ANIMA38B_RATIO_SIZES } = await import("../src/tools/draw/backends/anima3.8b/index.ts");

  assert.equal(anima38bBackend.id, "anima3.8b");
  assert.equal(anima38bBackend.loraFamily, "anima");
  assert.deepEqual(anima38bBackend.capabilities, {
    modes: { single: true, fast: true, chat: true, ref: true, multi: true },
    hd: true,
    styleModes: ["single", "fast", "ref"],
    framing: true,
    spacing: true,
    layout: true,
    placement: true,
  });
  for (const [w, h] of Object.values(anima38bBackend.ratioSizes)) {
    assert.equal(w % 8, 0);
    assert.equal(h % 8, 0);
  }
  // V8 正常档位（~1.9 MP）：全部 16 的倍数（兼容双人 RS 画布），Stage 2a 动态倍率封顶 1.4x 且精修单边 ≤ 2500
  assert.deepEqual(ANIMA38B_RATIO_SIZES, {
    "1:1": [1376, 1376],
    "3:4": [1200, 1600],
    "4:3": [1600, 1200],
    "2:3": [1120, 1680],
    "3:2": [1680, 1120],
    "9:16": [1040, 1840],
    "16:9": [1840, 1040],
    "9:19.5": [944, 2048],
  });
  for (const [ratio, [w, h]] of Object.entries(ANIMA38B_RATIO_SIZES)) {
    assert.equal(w % 16, 0);
    assert.equal(h % 16, 0);
    assert.ok(w * h >= 1_850_000 && w * h <= 2_000_000, `${ratio} ${w}x${h}`);
    const gSingle = anima38bBackend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl, solo", width: w, height: h, seed: 42 }).graph;
    const gMulti = anima38bBackend.buildGraph({ mode: "multi", fast: false, hd: false, prompt: "2girls", width: w, height: h, seed: 42, parts: [{ text: "a" }, { text: "b" }] }).graph;
    const scaleBy = Number(gSingle["23"]?.inputs.scale_by);
    assert.equal(gMulti["23"]?.inputs.scale_by, scaleBy, `anima3.8b multi ${ratio} scale_by`);
    const stage2aScale = Math.round(scaleBy * 4 * 1000) / 1000;
    const refinedW = Math.round(w * stage2aScale);
    const refinedH = Math.round(h * stage2aScale);
    assert.ok(Math.max(refinedW, refinedH) <= 2500, `anima3.8b ${ratio} Stage 2a exceeds 2500: ${refinedW}x${refinedH}`);
    assert.equal(gSingle["211"]?.inputs.max_value, Math.round(refinedW * refinedH * 0.04 * 4), `anima3.8b ${ratio} FaceDetailer max_value`);
  }
  for (const [ratio, expectedScaleBy] of [["3:4", 0.35], ["9:16", 0.325], ["9:19.5", 0.3]] as const) {
    const [w, h] = ANIMA38B_RATIO_SIZES[ratio];
    const g = anima38bBackend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl, solo", width: w, height: h, seed: 42 }).graph;
    assert.equal(g["23"]?.inputs.scale_by, expectedScaleBy, `anima3.8b ${ratio} scale_by`);
  }
  assert.ok(Math.abs(ANIMA38B_RATIO_SIZES["9:19.5"][0] / ANIMA38B_RATIO_SIZES["9:19.5"][1] - 9 / 19.5) < 0.002);
  assert.equal(ANIMA38B_RATIO_SIZES["3:4"][0] * 4, ANIMA38B_RATIO_SIZES["3:4"][1] * 3);

  // 1. single（有 LoRA vs 跨族降级）
  const singleWithLora = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "standing outdoors",
    width: 912,
    height: 1216,
    hd: false,
    seed: 101,
    role: { inject: "claude_girl, orange hair", lora: { file: "claude.safetensors", weight: 1 } },
    pos: "bp1",
    neg: "bn1",
  });
  assert.equal(singleWithLora.workingVariant, "draw_interaction");
  assert.equal(singleWithLora.stageNodes, undefined);
  // V8 正常模式（hd=false）：仅 Stage 2a（1.4x）一次精修，无 Stage 2b / 无像素超分节点
  assert.deepEqual(singleWithLora.stageMap, {
    sketch: ["14", "22"],
    refine: ["22", "27"],
    detail: ["213"],
  });
  for (const ids of Object.values(singleWithLora.stageMap)) {
    for (const id of ids ?? []) assert.ok(singleWithLora.graph[id], `stageMap 引用了不存在的节点 ${id}`);
  }
  for (const id of ["196", "197", "198", "199", "200", "95", "96", "97"]) {
    assert.equal(singleWithLora.graph[id], undefined, `V8 正常模式不应存在节点 ${id}`);
  }
  assert.equal(singleWithLora.outputNode, "38");
  assert.equal(singleWithLora.outputType, "output");
  assert.equal(singleWithLora.deadline, 1_500_000);
  assert.equal(singleWithLora.graph["4"]?.class_type, "AnimaLoRARemapTagLoader");
  // V8 无 shift 节点：HaDeS "101" 与 Stage 2a "27" / FaceDetailer "213" 直连角色 LoRA 输出，采样器统一 dpmpp_2m / sgm_uniform
  assert.equal(singleWithLora.graph["98"], undefined);
  assert.equal(singleWithLora.graph["99"], undefined);
  assert.equal(singleWithLora.graph["101"]?.class_type, "HaDeSAnimaAttentionGuidance");
  assert.deepEqual(singleWithLora.graph["101"]?.inputs.model, ["4", 0]);
  assert.deepEqual(singleWithLora.graph["27"]?.inputs.model, ["4", 0]);
  assert.deepEqual(singleWithLora.graph["38"]?.inputs.images, ["213", 0]);
  assert.deepEqual(singleWithLora.graph["213"]?.inputs.image, ["28", 0]);
  assert.deepEqual(singleWithLora.graph["213"]?.inputs.model, ["4", 0]);
  assert.equal(singleWithLora.graph["101"]?.inputs.only_anima, true);
  assert.equal(singleWithLora.graph["101"]?.inputs.nag_scale, 3.0);
  assert.deepEqual(singleWithLora.graph["11"]?.inputs.model, ["101", 0]);
  assert.equal(singleWithLora.graph["11"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(singleWithLora.graph["11"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(singleWithLora.graph["27"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(singleWithLora.graph["27"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(singleWithLora.graph["27"]?.inputs.steps, 20);
  assert.equal(singleWithLora.graph["27"]?.inputs.cfg, 3.0);
  assert.equal(singleWithLora.graph["27"]?.inputs.denoise, 0.32);
  assert.equal(singleWithLora.graph["213"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(singleWithLora.graph["213"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(singleWithLora.graph["11"]?.inputs.steps, 40);
  assert.equal(singleWithLora.graph["11"]?.inputs.cfg, 4.5);
  const V8_HEAD = "anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, ";
  const singlePos = String(singleWithLora.graph["7"]?.inputs.text);
  assert.equal(singlePos, `${V8_HEAD}bp1, 1girl, solo, standing outdoors, claude_girl, orange hair`, `V8 拼接顺序：预设正向词 → 用户 pos → agent 正文：${singlePos}`);
  assert.equal(String(singleWithLora.graph["25"]?.inputs.text), singlePos);
  // neg 直通词追加在底模负向词之后（两个负向节点同步）
  const singleNeg = String(singleWithLora.graph["8"]?.inputs.text);
  assert.ok(singleNeg.endsWith(", bn1"), `V8 neg 直通词追加在负向词尾：${singleNeg}`);
  assert.equal(String(singleWithLora.graph["26"]?.inputs.text), singleNeg);
  assert.ok(!singlePos.includes("bn1"), "neg 直通词绝不混进正向词");

  const singleDegraded = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "standing outdoors",
    width: 912,
    height: 1216,
    hd: false,
    seed: 101,
    role: { inject: "claude_girl, orange hair", lora: undefined },
  });
  assert.equal(singleDegraded.stageNodes, undefined);
  assert.equal(singleDegraded.graph["4"], undefined);
  assert.equal(singleDegraded.graph["98"], undefined);
  assert.equal(singleDegraded.graph["99"], undefined);
  assert.deepEqual(singleDegraded.graph["901"], { class_type: "PatchSageAttention", inputs: { model: ["1", 0], backend: "sage" } });
  // single 非 hd：PatchSageAttention 之后再串 single 高画质档 AnimaFirstBlockCache（0.06 / 0.20~0.80 / 连跳 1），HaDeS / Stage 2a / FaceDetailer 取链尾
  assert.deepEqual(singleDegraded.graph["902"], {
    class_type: "AnimaFirstBlockCache",
    inputs: { model: ["901", 0], residual_diff_threshold: 0.06, start_percent: 0.2, end_percent: 0.8, max_consecutive_skips: 1 },
  });
  assert.deepEqual(singleDegraded.graph["101"]?.inputs.model, ["902", 0]);
  assert.deepEqual(singleDegraded.graph["27"]?.inputs.model, ["902", 0]);
  assert.deepEqual(singleDegraded.graph["213"]?.inputs.model, ["902", 0]);
  assert.deepEqual(singleDegraded.graph["7"]?.inputs.clip, ["2", 0]);
  assert.ok(String(singleDegraded.graph["7"]?.inputs.text).includes("claude_girl, orange hair"));
  assert.ok(String(singleDegraded.graph["25"]?.inputs.text).includes("claude_girl, orange hair"));

  // 2. fast（有 LoRA+style vs 跨族降级）
  const fastWithLora = anima38bBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "smiling",
    width: 1056,
    height: 1056,
    hd: false,
    seed: 202,
    role: { inject: "claude_girl, orange hair", lora: { file: "claude.safetensors", weight: 1 } },
    style: { file: "hsr.safetensors", weight: 0.7 },
    pos: "bp_fast",
    neg: "bn_fast",
  });
  assert.ok(String(fastWithLora.graph["4"]?.inputs.text).startsWith(`${V8_HEAD}bp_fast, smiling, claude_girl, orange hair`), `fast 拼接顺序：预设正向词 → 用户 pos → agent 正文，无人物级头部注入：${fastWithLora.graph["4"]?.inputs.text}`);
  assert.ok(String(fastWithLora.graph["71"]?.inputs.text).startsWith(`${V8_HEAD}bp_fast, smiling, claude_girl, orange hair`));
  assert.ok(String(fastWithLora.graph["5"]?.inputs.text).endsWith(", bn_fast"), `fast neg 直通词追加在负向词尾：${fastWithLora.graph["5"]?.inputs.text}`);
  assert.equal(fastWithLora.workingVariant, "draw_fast");
  assert.deepEqual(fastWithLora.stageNodes, ["43", "91"]);
  assert.equal(fastWithLora.outputNode, "9");
  assert.equal(fastWithLora.outputType, "temp");
  assert.equal(fastWithLora.deadline, 240_000);
  // 1056×1056（~1.12 MP）超过 FAST_TARGET_PIXELS（864×1152 ≈ 1.00 MP）：等比压到 992×992（16 对齐）
  assert.equal(fastWithLora.graph["6"]?.inputs.width, 992);
  assert.equal(fastWithLora.graph["6"]?.inputs.height, 992);
  // fast 专属：PatchSageAttention 之后再串 AnimaFirstBlockCache（LoRA 链与 HaDeS / Stage 2a 均取链尾）
  assert.deepEqual(fastWithLora.graph["901"], { class_type: "PatchSageAttention", inputs: { model: ["1", 0], backend: "sage" } });
  assert.deepEqual(fastWithLora.graph["902"]?.inputs.model, ["901", 0]);
  assert.deepEqual(fastWithLora.graph["88"]?.inputs.model, ["902", 0]);
  assert.equal(fastWithLora.graph["7"]?.inputs.steps, 30, "fast 初采样降到 30 步");
  assert.equal(fastWithLora.graph["7"]?.inputs.cfg, 4.5);
  assert.equal(fastWithLora.graph["92"]?.inputs.scale_by, 0.35);
  assert.deepEqual(fastWithLora.graph["72"]?.inputs.latent_image, ["70", 0]);
  assert.equal(fastWithLora.graph["72"]?.inputs.steps, 20);
  assert.equal(fastWithLora.graph["72"]?.inputs.cfg, 3.0);
  assert.equal(fastWithLora.graph["72"]?.inputs.denoise, 0.32);
  assert.equal(fastWithLora.graph["88"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(fastWithLora.graph["93"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(fastWithLora.graph["98"], undefined);
  assert.equal(fastWithLora.graph["99"], undefined);
  assert.deepEqual(fastWithLora.graph["101"]?.inputs.model, ["93", 0]);
  assert.deepEqual(fastWithLora.graph["7"]?.inputs.model, ["101", 0]);
  assert.equal(fastWithLora.graph["7"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(fastWithLora.graph["7"]?.inputs.scheduler, "sgm_uniform");
  assert.deepEqual(fastWithLora.graph["72"]?.inputs.model, ["93", 0]);
  assert.equal(fastWithLora.graph["72"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(fastWithLora.graph["72"]?.inputs.scheduler, "sgm_uniform");
  assert.ok(String(fastWithLora.graph["5"]?.inputs.text).includes("bad hands"));

  const fastDegraded = anima38bBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "smiling",
    width: 1056,
    height: 1056,
    hd: false,
    role: { inject: "claude_girl, orange hair", lora: undefined },
  });
  assert.equal(fastDegraded.graph["93"], undefined);
  assert.ok(String(fastDegraded.graph["4"]?.inputs.text).includes("claude_girl, orange hair"));
  assert.ok(String(fastDegraded.graph["71"]?.inputs.text).includes("claude_girl, orange hair"));

  // 3. ref (fast=false) 与 ref+fast (fast=true)
  const refInput = "yugang-ref-12345678-1234-1234-1234-1234567890ab.png";
  const refNormal = anima38bBackend.buildGraph({
    mode: "ref",
    fast: false,
    prompt: "red dress",
    width: 912,
    height: 1216,
    hd: false,
    refInputName: refInput,
    refStrength: 0.45,
    role: { inject: "claude_girl, orange hair", lora: undefined },
  });
  assert.equal(refNormal.workingVariant, "draw");
  assert.deepEqual(refNormal.stageNodes, ["43", "91"]);
  assert.equal(refNormal.graph["6"], undefined);
  assert.equal(refNormal.graph["19"]?.inputs.image, refInput);
  assert.equal(refNormal.graph["7"]?.inputs.denoise, 0.45);
  assert.equal(refNormal.graph["7"]?.inputs.steps, 38);
  assert.equal(refNormal.graph["7"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(refNormal.graph["7"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(refNormal.graph["98"], undefined);
  assert.equal(refNormal.graph["99"], undefined);
  assert.deepEqual(refNormal.graph["101"]?.inputs.model, ["901", 0]);
  assert.deepEqual(refNormal.graph["72"]?.inputs.model, ["901", 0]);
  assert.equal(refNormal.graph["902"], undefined, "ref 非 fast 不挂 AnimaFirstBlockCache");
  assert.equal(refNormal.graph["72"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(refNormal.graph["72"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(refNormal.graph["72"]?.inputs.steps, 20);
  assert.equal(refNormal.graph["72"]?.inputs.denoise, 0.32);
  assert.equal(refNormal.graph["93"], undefined);
  assert.ok(String(refNormal.graph["4"]?.inputs.text).includes("claude_girl, orange hair"));

  const refFast = anima38bBackend.buildGraph({
    mode: "ref",
    fast: true,
    prompt: "red dress",
    width: 912,
    height: 1216,
    hd: false,
    refInputName: refInput,
    refStrength: 0.45,
  });
  assert.equal(refFast.workingVariant, "draw_fast");
  assert.deepEqual(refFast.stageNodes, ["43", "91"]);
  assert.equal(refFast.graph["6"], undefined);
  assert.equal(refFast.graph["19"]?.inputs.image, refInput);
  assert.deepEqual(refFast.graph["7"]?.inputs.latent_image, ["20", 0]);
  assert.equal(refFast.graph["7"]?.inputs.denoise, 0.45);
  assert.equal(refFast.graph["7"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(refFast.graph["7"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(refFast.graph["7"]?.inputs.steps, 30, "ref+fast 初采样同样降到 30 步");
  assert.equal(refFast.graph["92"]?.inputs.scale_by, 0.35);
  assert.deepEqual(refFast.graph["72"]?.inputs.latent_image, ["70", 0]);
  assert.equal(refFast.graph["72"]?.inputs.steps, 20);
  assert.equal(refFast.graph["72"]?.inputs.cfg, 3.0);
  assert.equal(refFast.graph["72"]?.inputs.denoise, 0.32);
  assert.equal(refFast.graph["98"], undefined);
  assert.equal(refFast.graph["99"], undefined);
  for (const built of [fastWithLora, fastDegraded, refFast]) {
    for (const id of built.stageNodes ?? []) assert.ok(built.graph[id], `stageNodes ${id} 必须存在`);
    for (const [id, node] of Object.entries(built.graph)) {
      for (const value of Object.values(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string") assert.ok(built.graph[value[0]], `节点 ${id} 断链 → ${value[0]}`);
      }
    }
    assert.deepEqual(built.graph["9"]?.inputs.images, ["73", 0]);
    assert.deepEqual(built.graph["73"]?.inputs.samples, ["72", 0]);
    assert.equal(built.stageMap, undefined);
  }

  // 4. multi（全双人统一走 RS 注意力区域隔离：1-LoRA/2-LoRA 交叠框隔离，同 LoRA/0-LoRA 共享权重注意力隔离）
  const multiWithLora = anima38bBackend.buildGraph({
    mode: "multi",
    fast: false,
    prompt: "talking in cafe",
    width: 1216,
    height: 912,
    hd: true,
    layout: "left_right",
    framing: "wide",
    spacing: "apart",
    pos: "bp_common",
    neg: "bn_common",
    parts: [
      { text: "on left, smiling", role: { inject: "claude_girl, orange hair", lora: { file: "claude.safetensors", weight: 1 } } },
      { text: "on right, waving", role: { inject: "aigirls, blue hair", lora: { file: "aigirls.safetensors", weight: 1 } } },
    ],
  });
  assert.equal(multiWithLora.workingVariant, "draw_interaction");
  assert.equal(multiWithLora.stageNodes, undefined);
  assert.deepEqual(multiWithLora.stageMap, {
    sketch: ["12", "22"],
    refine: ["22", "27"],
    detail: ["96"],
  });
  assert.ok(!multiWithLora.stageMap?.sketch?.includes("11"));
  for (const ids of Object.values(multiWithLora.stageMap)) {
    for (const id of ids ?? []) assert.ok(multiWithLora.graph[id], `stageMap 引用了不存在的节点 ${id}`);
  }
  assert.equal(multiWithLora.outputNode, "38");
  assert.equal(multiWithLora.outputType, "output");
  assert.equal(multiWithLora.graph["4"], undefined);
  assert.equal(multiWithLora.graph["101"], undefined);
  assert.equal(multiWithLora.graph["213"], undefined);
  assert.equal(multiWithLora.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(multiWithLora.graph["301"]?.class_type, "RSMultiCharacterPrompt");
  assert.equal(multiWithLora.graph["302"]?.class_type, "RSMultiCharacterLoRA");
  assert.equal(multiWithLora.graph["302"]?.inputs.character1_lora, "claude.safetensors");
  assert.equal(multiWithLora.graph["302"]?.inputs.character1_lora_strength, 0.9);
  assert.equal(multiWithLora.graph["302"]?.inputs.character2_lora, "aigirls.safetensors");
  assert.equal(multiWithLora.graph["302"]?.inputs.character2_lora_strength, 0.9);
  assert.equal(multiWithLora.graph["303"]?.class_type, "RSMultiCharacterPosition");
  assert.equal(multiWithLora.graph["304"]?.class_type, "RSMultiCharacterInteraction");
  assert.equal(multiWithLora.graph["305"]?.class_type, "RSMultiCharacterFinalize");
  for (const n of Object.values(multiWithLora.graph)) {
    assert.notEqual(n.class_type, "RegionalSampler");
    assert.notEqual(n.class_type, "FeatherMask");
    assert.notEqual(n.class_type, "YugangPoseLayout");
    assert.notEqual(n.class_type, "RSMultiCharacterPose3D");
  }
  // V8 HD：扩散止步于 Stage 2a，之后仅叠加 4x-AnimeSharp × 0.375（净 1.5x）纯像素超分，无 Stage 2b
  assert.deepEqual(multiWithLora.graph["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(multiWithLora.graph["96"]?.inputs.image, ["28", 0]);
  for (const id of ["196", "197", "198", "199", "200"]) assert.equal(multiWithLora.graph[id], undefined, `V8 HD 不应存在二次扩散节点 ${id}`);
  const multiPos11 = String(multiWithLora.graph["11"]?.inputs.prompt);
  const multiPos25 = String(multiWithLora.graph["25"]?.inputs.text);
  assert.ok(!multiPos11.includes("claude_girl"));
  assert.ok(!multiPos11.includes("aigirls"));
  assert.ok(multiPos11.startsWith(`${V8_HEAD}bp_common, 2girls, talking in cafe, wide shot, full body, standing apart`), `multi Stage 1 拼接顺序：预设正向词 → 用户 pos → 公共场景词：${multiPos11}`);
  assert.ok(multiPos25.startsWith(`${V8_HEAD}bp_common, 2girls, talking in cafe, wide shot, full body, standing apart. `), `multi Stage 2 拼接顺序：预设正向词 → 用户 pos → agent 正文，无人物级头部注入：${multiPos25}`);
  assert.ok(multiPos25.includes("claude_girl, orange hair"));
  assert.ok(multiPos25.includes("aigirls, blue hair"));
  assert.equal(String(multiWithLora.graph["11"]?.inputs.negative_prompt), String(multiWithLora.graph["26"]?.inputs.text));
  assert.ok(String(multiWithLora.graph["11"]?.inputs.negative_prompt).endsWith(", bn_common"), `multi neg 直通词追加在负向词尾：${multiWithLora.graph["11"]?.inputs.negative_prompt}`);

  // 同 .safetensors LoRA（如 deepseek + glm 共用 aigrilsV1.0.safetensors）走共享权重 RS 注意力隔离
  const multiSameLora = anima38bBackend.buildGraph({
    mode: "multi",
    fast: false,
    prompt: "standing in hallway",
    width: 1216,
    height: 912,
    hd: false,
    parts: [
      { text: "reading book", role: { inject: "claude_girl, orange hair", lora: { file: "aigrilsV1.0.safetensors", weight: 0.8 } } },
      { text: "drinking tea", role: { inject: "aigirls, blue hair", lora: { file: "aigrilsV1.0.safetensors", weight: 0.95 } } },
    ],
  });
  assert.deepEqual(multiSameLora.stageMap, {
    sketch: ["12", "22"],
    refine: ["22", "27"],
  });
  assert.equal(multiSameLora.graph["199"], undefined);
  assert.deepEqual(multiSameLora.graph["38"]?.inputs.images, ["28", 0]);
  assert.ok(!multiSameLora.stageMap?.sketch?.includes("11"));
  for (const ids of Object.values(multiSameLora.stageMap)) {
    for (const id of ids ?? []) assert.ok(multiSameLora.graph[id], `stageMap 引用了不存在的节点 ${id}`);
  }
  assert.equal(multiSameLora.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(multiSameLora.graph["4"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(multiSameLora.graph["4"]?.inputs.text, "<lora:aigrilsV1.0.safetensors:0.95>");
  assert.equal(multiSameLora.graph["302"]?.inputs.character1_lora, "None");
  assert.equal(multiSameLora.graph["302"]?.inputs.character2_lora, "None");
  assert.equal(multiSameLora.graph["213"], undefined);
  const sameLoraPos25 = String(multiSameLora.graph["25"]?.inputs.text);
  assert.ok(sameLoraPos25.includes("2girls, standing in hallway. On the left, claude_girl, orange hair, reading book. On the right, aigirls, blue hair, drinking tea."));
  assert.equal(sameLoraPos25.match(/claude_girl/g)?.length, 1);

  // 0-LoRA 双人（含跨族降级与总长 > 800 突破单人上限）走共享权重 RS 注意力隔离
  const longLeft = "wearing ornate black coat, ".repeat(18) + "smiling gently";
  const longRight = "wearing flowing white gown, ".repeat(18) + "waving softly";
  assert.ok(longLeft.length <= 800 && longRight.length <= 800 && longLeft.length + longRight.length > 800);
  const multiDegraded = anima38bBackend.buildGraph({
    mode: "multi",
    fast: false,
    prompt: "talking in cafe",
    width: 1216,
    height: 912,
    hd: false,
    parts: [
      { text: longLeft, role: { inject: "claude_girl, orange hair", lora: undefined } },
      { text: longRight, role: { inject: "aigirls, blue hair", lora: undefined } },
    ],
  });
  assert.equal(multiDegraded.stageNodes, undefined);
  assert.equal(multiDegraded.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(multiDegraded.graph["4"], undefined);
  assert.equal(multiDegraded.graph["213"], undefined);
  assert.equal(multiDegraded.graph["302"]?.inputs.character1_lora, "None");
  assert.equal(multiDegraded.graph["302"]?.inputs.character2_lora, "None");
  assert.ok(!String(multiDegraded.graph["11"]?.inputs.prompt).includes("claude_girl"));
  assert.ok(String(multiDegraded.graph["301"]?.inputs.character1).includes("claude_girl, orange hair"));
  assert.ok(String(multiDegraded.graph["301"]?.inputs.character2).includes("aigirls, blue hair"));
  assert.ok(String(multiDegraded.graph["25"]?.inputs.text).includes("claude_girl, orange hair"));
  assert.ok(String(multiDegraded.graph["25"]?.inputs.text).includes("aigirls, blue hair"));

  // 16:9 wide + placement="right" 透传到 RS 框坐标与阶段提示词
  const multiWideRight = anima38bBackend.buildGraph({
    mode: "multi",
    fast: false,
    prompt: "2girls, holding hands, walking on wide quiet street",
    width: 1280,
    height: 720,
    hd: false,
    framing: "wide",
    spacing: "together",
    placement: "right",
    parts: [
      { text: "silver hair, smile" },
      { text: "black hair, ponytail" },
    ],
  });
  assert.equal(multiWideRight.graph["303"]?.inputs.character1_x, 0.665);
  assert.equal(multiWideRight.graph["303"]?.inputs.character2_x, 0.835);
  assert.equal(multiWideRight.graph["303"]?.inputs.character1_width, 0.28);
  assert.ok(String(multiWideRight.graph["11"]?.inputs.prompt).includes("walking on wide quiet street, wide shot"), "Stage 1 common 已去人物词，仅保留景别与场景");
  assert.ok(!String(multiWideRight.graph["11"]?.inputs.prompt).includes("full body"), "偏置时 full body 回填角色槽而非 common");
  assert.ok(String(multiWideRight.graph["301"]?.inputs.character1).includes("full body"));
  assert.ok(String(multiWideRight.graph["25"]?.inputs.text).includes("on the right side of the frame."));

  // 16:9 very_wide + placement="right" 透传到 RS 缩小框与阶段提示词（不注入 distant）
  const multiVeryWideRight = anima38bBackend.buildGraph({
    mode: "multi",
    fast: false,
    prompt: "2girls, holding hands, walking along river. Wide riverside park on the left.",
    width: 1280,
    height: 720,
    hd: false,
    framing: "very_wide",
    spacing: "together",
    placement: "right",
    parts: [
      { text: "silver hair, smile" },
      { text: "black hair, ponytail" },
    ],
  });
  assert.equal(multiVeryWideRight.graph["303"]?.inputs.character1_x, 0.765);
  assert.equal(multiVeryWideRight.graph["303"]?.inputs.character1_y, 0.78);
  assert.equal(multiVeryWideRight.graph["303"]?.inputs.character1_width, 0.14);
  assert.equal(multiVeryWideRight.graph["303"]?.inputs.character1_height, 0.34);
  assert.equal(multiVeryWideRight.graph["303"]?.inputs.character2_x, 0.875);
  assert.equal(multiVeryWideRight.graph["303"]?.inputs.character_count, 4, "压顶 + 左侧空景框；右侧留白 < 0.08 不占槽");
  const vwPos11 = String(multiVeryWideRight.graph["11"]?.inputs.prompt);
  const vwPos25 = String(multiVeryWideRight.graph["25"]?.inputs.text);
  assert.ok(vwPos11.includes("walking along river, very wide shot, scenery. Wide riverside park on the left."), `Stage 1 已去人物词：${vwPos11}`);
  assert.ok(!/\bholding hands\b|full body|right side of the frame/i.test(vwPos11));
  assert.ok(!/\bdistant\b/i.test(vwPos11));
  assert.ok(vwPos25.includes("very wide shot, full body, scenery, on the right side of the frame. Wide riverside park on the left. On the left, silver hair, smile. On the right, black hair, ponytail."));
});

test("normalizeAnimaPrompt 与 promptProfile：普通下划线转空格、保护 score_*/@artist/role.inject、支持剥离 score_*", async () => {
  const { anima38bBackend, normalizeAnimaPrompt } = await import("../src/tools/draw/backends/anima3.8b/index.ts");

  assert.equal(
    normalizeAnimaPrompt("masterpiece, score_9, long_hair, cat_ears, xxx_(yyy_zzz), @foo_bar"),
    "masterpiece, score_9, long hair, cat ears, xxx \\(yyy zzz\\), @foo_bar",
  );
  assert.equal(
    normalizeAnimaPrompt("masterpiece, score_8, score_9, (long_hair:1.5), anime", { stripScoreTags: true }),
    "masterpiece, (long hair:1.5), anime",
  );

  const profile = {
    qualityPrefix: "masterpiece, best quality, score_9, anime",
    styleSuffix: "",
    negativeBaseline: "worst quality, low quality, score_1, score_2, blurry",
    stripScoreTags: true,
  };
  const gSingle = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "long_hair, standing_outdoors",
    width: 912,
    height: 1216,
    hd: false,
    role: { inject: "claude_girl, orange hair", lora: undefined },
    promptProfile: profile,
  });
  const sPos = String(gSingle.graph["7"]?.inputs.text);
  assert.ok(sPos.startsWith("masterpiece, best quality, anime, 1girl, solo, long hair, standing outdoors, claude_girl, orange hair"));
  assert.ok(!sPos.includes("score_"));
  assert.ok(!sPos.includes("film grain"));
  assert.equal(String(gSingle.graph["8"]?.inputs.text), "worst quality, low quality, blurry");
  assert.equal(String(gSingle.graph["26"]?.inputs.text), "worst quality, low quality, blurry");

  const gMulti = anima38bBackend.buildGraph({
    mode: "multi",
    fast: false,
    prompt: "holding_hands",
    width: 1216,
    height: 912,
    hd: false,
    parts: [
      { text: "long_hair", role: { inject: "claude_girl", lora: { file: "claude.safetensors", weight: 1 } } },
      { text: "short_hair" },
    ],
    promptProfile: profile,
  });
  assert.equal(gMulti.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(gMulti.graph["302"]?.class_type, "RSMultiCharacterLoRA");
  assert.equal(gMulti.graph["302"]?.inputs.character1_lora, "claude.safetensors");
  assert.equal(gMulti.graph["302"]?.inputs.character1_lora_strength, 0.9);
  assert.equal(gMulti.graph["302"]?.inputs.character2_lora, "None");
  assert.equal(gMulti.graph["26"]?.inputs.text, "worst quality, low quality, blurry");
  assert.equal(gMulti.graph["11"]?.inputs.negative_prompt, "worst quality, low quality, blurry");
  assert.ok(String(gMulti.graph["11"]?.inputs.prompt).includes("holding hands"));
  assert.ok(!String(gMulti.graph["11"]?.inputs.prompt).includes("score_"));
  assert.ok(String(gMulti.graph["25"]?.inputs.text).includes("holding hands"));
  assert.ok(!String(gMulti.graph["25"]?.inputs.text).includes("score_"));

  // single 管线直出 2girls / no humans 时不强加 "1girl, solo"
  const gTwoGirls = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "2girls, holding hands, sunset",
    width: 912,
    height: 1216,
    hd: false,
  });
  const twoPos = String(gTwoGirls.graph["7"]?.inputs.text);
  assert.ok(twoPos.includes("2girls, holding hands, sunset"));
  assert.ok(!twoPos.includes("1girl, solo"));

  const gScenery = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "no humans, mountain lake at dawn",
    width: 1216,
    height: 912,
    hd: false,
  });
  assert.ok(!String(gScenery.graph["7"]?.inputs.text).includes("1girl, solo"));

  // 跟随 LoRA 注入的 role.inject 自动解除人数限制（1girl/solo/1boy），且多主体时前置到人数 tag 之后、不污染另一名角色
  const gFastTwo = anima38bBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "2girls, holding hands",
    width: 912,
    height: 1216,
    hd: false,
    role: { inject: "aigirls, 1girl, solo, blue hair, blue eyes", lora: { file: "aigirls.safetensors", weight: 1 } },
  });
  const fastTwoPos = String(gFastTwo.graph["4"]?.inputs.text);
  assert.ok(fastTwoPos.includes("2girls, aigirls, blue hair, blue eyes, holding hands"));
  assert.ok(!/\b(?:1girl|solo)\b/i.test(fastTwoPos));

  const gSingleTwo = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, 1boy, walking together",
    width: 912,
    height: 1216,
    hd: false,
    role: { inject: "aigirls, 1girl, solo, blue hair", lora: { file: "aigirls.safetensors", weight: 1 } },
  });
  const singleTwoPos = String(gSingleTwo.graph["7"]?.inputs.text);
  assert.ok(singleTwoPos.includes("1girl, 1boy, aigirls, blue hair, walking together"));
  assert.ok(!/\bsolo\b/i.test(singleTwoPos));
  // 多主体传单一角色 LoRA 时，FaceDetailer 局部正向严禁注入该单角色特征词（防另一人被刷成同脸）
  const singleTwoFacePos = String(gSingleTwo.graph["212"]?.inputs.text);
  assert.ok(singleTwoFacePos.includes("detailed eyes, detailed face"));
  assert.ok(!singleTwoFacePos.includes("aigirls"));
  assert.ok(!singleTwoFacePos.includes("blue hair"));

  // 单人模式 FaceDetailer 照常保留 roleInject
  assert.ok(String(gSingle.graph["212"]?.inputs.text).includes("claude_girl, orange hair"));

  // 双人自然语言分句 + 1-LoRA：句末句号后不产生 `., ` 双标点，且角色触发词紧接人数 tag 之后
  const gSingleTwoNl = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "2girls, standing in a sunlit cafe. On the left, castorice_(honkai:_star_rail), the girl on the left wears a white cardigan. On the right, the girl on the right has short black hair and wears a red jacket. They are smiling.",
    width: 1216,
    height: 912,
    hd: false,
    role: { inject: "1girl, solo, castorice_(honkai:_star_rail), lavender hair", lora: { file: "castorice_anima_v2.safetensors", weight: 0.9 } },
  });
  const nlPos = String(gSingleTwoNl.graph["7"]?.inputs.text);
  const V8_HEAD = "anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, ";
  assert.ok(nlPos.includes("2girls, castorice \\(honkai: star rail\\), lavender hair, standing in a sunlit cafe."));
  assert.ok(!nlPos.includes("., "));
  assert.ok(nlPos.startsWith(V8_HEAD), `默认头部带 V8 二次元锚点与质量词：${nlPos}`);
  assert.ok(nlPos.endsWith("They are smiling."), `正文在尾部原样收尾、不再追加尾部锚点：${nlPos}`);
  assert.ok(!String(gSingleTwoNl.graph["212"]?.inputs.text).includes("lavender hair"));

  // single 模式支持风格化 LoRA（仅 style，以及 style + role 串联）
  const gSingleStyleOnly = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "2girls, walking in a park. On the left, a girl with red hair. On the right, a girl with blue hair.",
    width: 1216,
    height: 912,
    hd: false,
    style: { file: "HSR Anima.safetensors", weight: 0.7 },
  });
  assert.equal(gSingleStyleOnly.graph["88"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(gSingleStyleOnly.graph["88"]?.inputs.text, "<lora:HSR Anima.safetensors:0.7>");
  assert.equal(gSingleStyleOnly.graph["4"], undefined);
  assert.equal(gSingleStyleOnly.graph["98"], undefined);
  assert.equal(gSingleStyleOnly.graph["99"], undefined);
  assert.deepEqual(gSingleStyleOnly.graph["101"]?.inputs.model, ["88", 0]);
  assert.deepEqual(gSingleStyleOnly.graph["27"]?.inputs.model, ["88", 0]);
  assert.deepEqual(gSingleStyleOnly.graph["7"]?.inputs.clip, ["88", 1]);
  assert.deepEqual(gSingleStyleOnly.graph["212"]?.inputs.clip, ["88", 1]);

  const gSingleStyleAndRole = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "smile",
    width: 912,
    height: 1216,
    hd: false,
    style: { file: "HSR Anima.safetensors", weight: 0.7 },
    role: { inject: "claude_girl", lora: { file: "claude.safetensors", weight: 0.9 } },
  });
  assert.equal(gSingleStyleAndRole.graph["88"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(gSingleStyleAndRole.graph["4"]?.inputs.model, ["88", 0]);
  assert.deepEqual(gSingleStyleAndRole.graph["4"]?.inputs.clip, ["88", 1]);
  assert.deepEqual(gSingleStyleAndRole.graph["101"]?.inputs.model, ["4", 0]);
  assert.deepEqual(gSingleStyleAndRole.graph["27"]?.inputs.model, ["4", 0]);
  assert.deepEqual(gSingleStyleAndRole.graph["7"]?.inputs.clip, ["4", 1]);
});

test("V8 正常模式仅 Stage 2a（1.4x）且无 Stage 2b / 像素超分节点，三模式 stageMap 无悬空、全图无断链", async () => {
  const { anima38bBackend } = await import("../src/tools/draw/backends/anima3.8b/index.ts");

  const ref = "yugang-ref-12345678-1234-1234-1234-1234567890ab.png";
  const cases = {
    single: anima38bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false }),
    ref: anima38bBackend.buildGraph({ mode: "ref", fast: false, prompt: "smile", width: 912, height: 1216, hd: false, refInputName: ref }),
    multi: anima38bBackend.buildGraph({
      mode: "multi", fast: false, prompt: "cafe", width: 1216, height: 912, hd: false, parts: [{ text: "left" }, { text: "right" }],
    }),
  };
  assert.deepEqual(cases.single.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213"] });
  assert.deepEqual(cases.ref.stageMap, { sketch: ["43", "91"], refine: ["91", "72"] });
  assert.deepEqual(cases.multi.stageMap, { sketch: ["12", "22"], refine: ["22", "27"] });
  for (const [mode, built] of Object.entries(cases)) {
    for (const ids of Object.values(built.stageMap ?? {})) {
      for (const id of ids ?? []) assert.ok(built.graph[id], `${mode} stageMap 引用了不存在的节点 ${id}`);
    }
    for (const id of ["196", "197", "198", "199", "200", "95", "96", "97"]) {
      assert.equal(built.graph[id], undefined, `${mode} 正常模式不应存在节点 ${id}`);
    }
    for (const [id, node] of Object.entries(built.graph)) {
      for (const value of Object.values(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string") assert.ok(built.graph[value[0]], `${mode} 节点 ${id} 断链 → ${value[0]}`);
      }
    }
  }
  // Stage 2a = 模板自带 4x 超分 × 0.35 ≈ 1.4x
  assert.equal(cases.single.graph["23"]?.inputs.scale_by, 0.35);
  assert.equal(cases.multi.graph["23"]?.inputs.scale_by, 0.35);
  assert.equal(cases.ref.graph["92"]?.inputs.scale_by, 0.35);
  assert.deepEqual(cases.single.graph["38"]?.inputs.images, ["213", 0]);
  assert.deepEqual(cases.single.graph["213"]?.inputs.image, ["28", 0]);
  assert.deepEqual(cases.single.graph["28"]?.inputs.samples, ["27", 0]);
  assert.deepEqual(cases.multi.graph["38"]?.inputs.images, ["28", 0]);
  assert.deepEqual(cases.ref.graph["9"]?.inputs.images, ["73", 0]);
  assert.deepEqual(cases.ref.graph["72"]?.inputs.latent_image, ["70", 0]);
});

test("V8 HD 模式：扩散止步于 Stage 2a，三模式在最终图后接净 1.5x 纯像素超分（95/96/97）且无 Stage 2b，fast 忽略 hd", async () => {
  const { anima38bBackend } = await import("../src/tools/draw/backends/anima3.8b/index.ts");

  const assertHdPixelUpscale = (built: { graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> }, outNode: string, imageSrc: string, label: string) => {
    const g = built.graph;
    for (const id of ["196", "197", "198", "199", "200", "198", "98", "99"]) assert.equal(g[id], undefined, `${label} HD 不应存在二次扩散/shift 节点 ${id}`);
    assert.equal(g["95"]?.class_type, "UpscaleModelLoader", label);
    assert.deepEqual(g["95"]?.inputs, { model_name: "4x-AnimeSharp.safetensors" }, label);
    assert.equal(g["96"]?.class_type, "ImageUpscaleWithModel", label);
    assert.deepEqual(g["96"]?.inputs.upscale_model, ["95", 0], label);
    assert.deepEqual(g["96"]?.inputs.image, [imageSrc, 0], label);
    assert.equal(g["97"]?.class_type, "ImageScaleBy", label);
    assert.deepEqual(g["97"]?.inputs, { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 }, label);
    assert.equal(4 * Number(g["97"]?.inputs.scale_by), 1.5, `${label} 净 1.5x 像素超分`);
    assert.deepEqual(g[outNode]?.inputs.images, ["97", 0], label);
    // HD 0 扩散：KSampler 集合与正常模式完全一致
    const samplers = (graph: Record<string, { class_type: string }>) =>
      Object.entries(graph).filter(([, n]) => n.class_type === "KSampler").map(([id]) => id).sort();
    return samplers;
  };

  const gSingle = anima38bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: true });
  assert.equal(gSingle.graph["23"]?.inputs.scale_by, 0.35);
  assert.equal(gSingle.graph["27"]?.inputs.denoise, 0.32);
  assert.equal(gSingle.graph["27"]?.inputs.steps, 20);
  assert.deepEqual(gSingle.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213", "96"] });
  const samplers = assertHdPixelUpscale(gSingle, "38", "213", "single");
  // FaceDetailer 固定接 Stage 2a 解码图（1.4x），HD 像素超分在其之后
  assert.deepEqual(gSingle.graph["213"]?.inputs.image, ["28", 0]);
  const singleNormal = anima38bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false });
  assert.deepEqual(gSingle.graph["213"]?.inputs.denoise, singleNormal.graph["213"]?.inputs.denoise);
  assert.deepEqual(gSingle.graph["211"]?.inputs.max_value, singleNormal.graph["211"]?.inputs.max_value, "面积阈值固定按 1.4x");

  const gRef = anima38bBackend.buildGraph({
    mode: "ref", fast: false, prompt: "smile", width: 912, height: 1216, hd: true,
    refInputName: "yugang-ref-12345678-1234-1234-1234-1234567890ab.png",
  });
  assert.equal(gRef.deadline, 480_000);
  assert.deepEqual(gRef.stageMap, { sketch: ["43", "91"], refine: ["91", "72"], detail: ["96"] });
  assert.equal(gRef.graph["92"]?.inputs.scale_by, 0.35);
  assert.equal(gRef.graph["72"]?.inputs.denoise, 0.32);
  assertHdPixelUpscale(gRef, "9", "73", "ref");
  assert.equal(gRef.graph["213"], undefined);

  const gMulti = anima38bBackend.buildGraph({
    mode: "multi", fast: false, prompt: "cafe", width: 1216, height: 912, hd: true,
    parts: [{ text: "left" }, { text: "right" }],
  });
  assert.equal(gMulti.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(gMulti.graph["23"]?.inputs.scale_by, 0.35);
  assert.equal(gMulti.graph["27"]?.inputs.denoise, 0.12);
  assertHdPixelUpscale(gMulti, "38", "28", "multi");
  assert.equal(gMulti.graph["213"], undefined);
  assert.deepEqual(gMulti.stageMap, { sketch: ["12", "22"], refine: ["22", "27"], detail: ["96"] });
  for (const built of [gSingle, gRef, gMulti]) {
    for (const ids of Object.values(built.stageMap ?? {})) {
      for (const id of ids ?? []) assert.ok(built.graph[id], `stageMap 引用了不存在的节点 ${id}`);
    }
    for (const [id, node] of Object.entries(built.graph)) {
      for (const value of Object.values(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string") assert.ok(built.graph[value[0]], `节点 ${id} 断链 → ${value[0]}`);
      }
    }
  }
  // HD 0 扩散：三模式 KSampler 集合与各自正常模式一致
  const multiNormal = anima38bBackend.buildGraph({ mode: "multi", fast: false, prompt: "cafe", width: 1216, height: 912, hd: false, parts: [{ text: "left" }, { text: "right" }] });
  const refNormal = anima38bBackend.buildGraph({ mode: "ref", fast: false, prompt: "smile", width: 912, height: 1216, hd: false, refInputName: "yugang-ref-12345678-1234-1234-1234-1234567890ab.png" });
  assert.deepEqual(samplers(gMulti.graph), samplers(multiNormal.graph));
  assert.deepEqual(samplers(gRef.graph), samplers(refNormal.graph));
  assert.deepEqual(samplers(gSingle.graph), samplers(singleNormal.graph));

  // fast：完整 NL2 参数（40+20 步 / denoise 0.32 / 无 shift + dpmpp_2m/sgm_uniform），不开 FaceDetailer，基础分辨率等比压到 FAST_TARGET_PIXELS（864×1152 ≈ 1.00 MP，只缩不放；hd 不生效）
  const gFast = anima38bBackend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: false });
  const gFastHd = anima38bBackend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: true });
  for (const id of ["196", "197", "198", "199", "200", "95", "96", "97", "98", "99"]) assert.equal(gFastHd.graph[id], undefined, `fast+hd 不应存在节点 ${id}`);
  // 仅 seed 随机，其余结构（节点集合与非 seed 输入）完全一致
  const stripSeeds = (graph: Record<string, { inputs: Record<string, unknown> }>) =>
    Object.fromEntries(Object.entries(graph).map(([id, n]) => [id, { ...n, inputs: Object.fromEntries(Object.entries(n.inputs).filter(([k]) => k !== "seed")) }]).sort(([a], [b]) => a.localeCompare(b)));
  assert.deepEqual(stripSeeds(gFastHd.graph), stripSeeds(gFast.graph));
  assert.equal(gFastHd.deadline, 240_000);
  assert.equal(gFast.deadline, 240_000);
  assert.equal(gFast.graph["92"]?.inputs.scale_by, 0.35);
  assert.equal(gFast.graph["7"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(gFast.graph["7"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(gFast.graph["7"]?.inputs.steps, 30);
  assert.deepEqual(gFast.graph["72"]?.inputs.latent_image, ["70", 0]);
  assert.equal(gFast.graph["72"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(gFast.graph["72"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(gFast.graph["72"]?.inputs.denoise, 0.32);
  assert.equal(gFast.graph["72"]?.inputs.steps, 20);
  assert.equal(gFast.graph["72"]?.inputs.cfg, 3.0);
  assert.equal(gFast.graph["199"], undefined);
  assert.equal(gFast.graph["213"], undefined);
  // ref+fast 同样忽略 hd
  const gRefFastHd = anima38bBackend.buildGraph({ mode: "ref", fast: true, prompt: "smile", width: 912, height: 1216, hd: true, refInputName: "yugang-ref-12345678-1234-1234-1234-1234567890ab.png" });
  for (const id of ["196", "199", "95", "96", "97"]) assert.equal(gRefFastHd.graph[id], undefined, `ref+fast+hd 不应存在节点 ${id}`);
});

test("条件式远景 FaceDetailer：按 crop_region 绝对面积计算阈值、局部 Prompt 隔离、fast/ref/multi 不启用", async () => {
  const { anima38bBackend, calcRemoteFaceMaxArea } = await import("../src/tools/draw/backends/anima3.8b/index.ts");

  assert.equal(calcRemoteFaceMaxArea(1788, 2384, 2.0, 0.04), Math.round(1788 * 2384 * 0.04 * 4));
  assert.deepEqual(anima38bBackend.extraModelFileFields, { UltralyticsDetectorProvider: ["model_name"] });

  const gSingle = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "standing outdoors, beach background, full body",
    width: 912,
    height: 1216,
    hd: true,
    role: { inject: "claude_girl, orange hair, green eyes", lora: undefined },
  });
  assert.equal(gSingle.graph["210"]?.class_type, "UltralyticsDetectorProvider");
  assert.equal(gSingle.graph["210"]?.inputs.model_name, "bbox/face_yolov8m.pt");
  assert.equal(gSingle.graph["211"]?.class_type, "SEGSRangeFilterDetailerHookProvider");
  assert.equal(gSingle.graph["211"]?.inputs.target, "area(=w*h)");
  assert.equal(gSingle.graph["211"]?.inputs.mode, true);
  assert.equal(gSingle.graph["211"]?.inputs.min_value, 0);
  assert.equal(
    gSingle.graph["211"]?.inputs.max_value,
    calcRemoteFaceMaxArea(Math.round(912 * 1.4), Math.round(1216 * 1.4), 2.0, 0.04),
    "FaceDetailer 固定接 Stage 2a 1.4x 解码图（HD 像素超分在其之后）",
  );
  assert.equal(gSingle.graph["212"]?.class_type, "CLIPTextEncode");
  const localPos = String(gSingle.graph["212"]?.inputs.text);
  assert.ok(localPos.includes("detailed eyes, detailed face"));
  assert.ok(localPos.includes("claude_girl, orange hair, green eyes"));
  assert.ok(!localPos.includes("beach background"));
  assert.ok(!localPos.includes("standing outdoors"));
  assert.equal(gSingle.graph["213"]?.class_type, "FaceDetailer");
  assert.deepEqual(gSingle.graph["213"]?.inputs.detailer_hook, ["211", 0]);
  assert.deepEqual(gSingle.graph["213"]?.inputs.bbox_detector, ["210", 0]);
  assert.deepEqual(gSingle.graph["213"]?.inputs.positive, ["212", 0]);
  assert.deepEqual(gSingle.graph["213"]?.inputs.model, ["901", 0]);
  assert.equal(gSingle.graph["213"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(gSingle.graph["213"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(gSingle.graph["213"]?.inputs.denoise, 0.34);
  assert.equal(gSingle.graph["213"]?.inputs.feather, 32);
  assert.deepEqual(gSingle.graph["213"]?.inputs.image, ["28", 0]);
  assert.deepEqual(gSingle.graph["96"]?.inputs.image, ["213", 0]);
  assert.deepEqual(gSingle.graph["38"]?.inputs.images, ["97", 0]);
  for (const id of ["196", "199", "200"]) assert.equal(gSingle.graph[id], undefined);

  // V8 正常模式：FaceDetailer 接 Stage 2a 解码图，面积阈值按 1.4x 换算
  const gSingleNormal = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "standing outdoors, beach background, full body",
    width: 912,
    height: 1216,
    hd: false,
    role: { inject: "claude_girl, orange hair, green eyes", lora: undefined },
  });
  assert.equal(gSingleNormal.graph["199"], undefined);
  assert.equal(gSingleNormal.graph["200"], undefined);
  assert.deepEqual(gSingleNormal.graph["213"]?.inputs.image, ["28", 0]);
  assert.equal(
    gSingleNormal.graph["211"]?.inputs.max_value,
    calcRemoteFaceMaxArea(Math.round(912 * 1.4), Math.round(1216 * 1.4), 2.0, 0.04),
  );
  assert.equal(gSingleNormal.graph["211"]?.inputs.max_value, gSingle.graph["211"]?.inputs.max_value, "HD 与正常模式的面积阈值一致");
  for (const id of ["95", "96", "97"]) assert.equal(gSingleNormal.graph[id], undefined);

  const gMulti = anima38bBackend.buildGraph({
    mode: "multi",
    fast: false,
    prompt: "cafe",
    width: 1216,
    height: 912,
    hd: true,
    parts: [
      { text: "smiling", role: { inject: "claude_girl, orange hair, blue eyes", lora: undefined } },
      { text: "waving", role: { inject: "aigirls, blue hair, red eyes", lora: undefined } },
    ],
  });
  assert.equal(gMulti.graph["210"], undefined);
  assert.equal(gMulti.graph["211"], undefined);
  assert.equal(gMulti.graph["212"], undefined);
  assert.equal(gMulti.graph["213"], undefined);
  assert.deepEqual(gMulti.stageMap?.detail, ["96"], "multi HD 的 detail 阶段仅纯像素超分");

  const gFast = anima38bBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "smile",
    width: 912,
    height: 1216,
    hd: false,
  });
  assert.equal(gFast.graph["210"], undefined);
  assert.equal(gFast.graph["211"], undefined);
  assert.equal(gFast.graph["212"], undefined);
  assert.equal(gFast.graph["213"], undefined);

  const gRef = anima38bBackend.buildGraph({
    mode: "ref",
    fast: false,
    prompt: "smile",
    width: 912,
    height: 1216,
    hd: false,
    refInputName: "yugang-ref-12345678-1234-1234-1234-1234567890ab.png",
  });
  assert.equal(gRef.graph["210"], undefined);
  assert.equal(gRef.graph["211"], undefined);
  assert.equal(gRef.graph["212"], undefined);
  assert.equal(gRef.graph["213"], undefined);
});

test("buildQualityAbGraphs：全阶段固定 seed 可复现，且 baseline 与 candidate 差异完整", async () => {
  const { buildQualityAbGraphs } = await import("../scripts/experiments/anima-quality-ab.ts");
  const pairA = buildQualityAbGraphs({ prompt: "1girl, solo, long_hair, standing outdoors", seed: 4242, hd: true });
  const pairB = buildQualityAbGraphs({ prompt: "1girl, solo, long_hair, standing outdoors", seed: 4242, hd: true });
  assert.deepEqual(pairA.baseline, pairB.baseline);
  assert.deepEqual(pairA.candidate, pairB.candidate);

  assert.equal(pairA.baseline["11"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(pairA.baseline["11"]?.inputs.seed, 4242);
  assert.equal(pairA.baseline["27"]?.inputs.seed, 4243);
  assert.equal(pairA.baseline["23"]?.inputs.scale_by, 0.5);
  assert.equal(pairA.baseline["98"], undefined);
  assert.equal(pairA.baseline["101"], undefined);
  assert.equal(pairA.baseline["199"], undefined);
  assert.equal(pairA.baseline["213"], undefined);

  assert.equal(pairA.candidate["11"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(pairA.candidate["11"]?.inputs.seed, 4242);
  assert.equal(pairA.candidate["27"]?.inputs.seed, 4243);
  assert.equal(pairA.candidate["213"]?.inputs.seed, 4244);
  assert.equal(pairA.candidate["23"]?.inputs.scale_by, 0.35);
  // anima3.8b 无 shift 节点：HaDeS 接 PatchSageAttention 加速后的底模；HD 为净 1.5x 纯像素超分（95/96/97），无 Stage 2b 二次扩散
  assert.equal(pairA.candidate["98"], undefined);
  assert.equal(pairA.candidate["99"], undefined);
  assert.equal(pairA.candidate["101"]?.class_type, "HaDeSAnimaAttentionGuidance");
  assert.deepEqual(pairA.candidate["101"]?.inputs.model, ["901", 0]);
  assert.equal(pairA.candidate["199"], undefined);
  assert.equal(pairA.candidate["213"]?.class_type, "FaceDetailer");
  assert.equal(pairA.candidate["95"]?.class_type, "UpscaleModelLoader");
  assert.equal((pairA.summary.candidate as { hdPixelUpscale: boolean }).hdPixelUpscale, true);
  assert.equal(pairA.baseline["95"], undefined);
  assert.equal(pairA.baseline["96"], undefined);
  assert.equal(pairA.baseline["97"], undefined);
});

test("comfy.ts 兼容门面收敛为引擎 + 直出包装导出，ComfyBusy 与 runExclusive 与 engine.ts 同一", async () => {
  const comfy = await import("../src/tools/draw/comfy.ts");
  const engine = await import("../src/tools/draw/engine.ts");
  const keys = Object.keys(comfy);
  for (const expected of [
    "ComfyBusy",
    "ComfyExecutionFailed",
    "comfyUrl",
    "execGraph",
    "makeGraph",
    "uploadRefImage",
    "runExclusive",
  ]) {
    assert.ok(keys.includes(expected), `comfy.ts 缺少导出 ${expected}`);
  }
  assert.equal(comfy.ComfyBusy, engine.ComfyBusy);
  assert.equal(comfy.ComfyExecutionFailed, engine.ComfyExecutionFailed);
  assert.equal(comfy.runExclusive, engine.runExclusive);

  // 兼容构图函数 smoke check（fast 30 步；非 fast 非 ref 恢复 40 步且无 FBCache，hd 挂 95-97）
  const g1 = comfy.makeGraph({ prompt: "1girl", fast: true, lora: { file: "a.safetensors", weight: 1, inject: "tag1" } });
  assert.equal(g1["7"]?.inputs.steps, 30);
  assert.deepEqual(g1["72"]?.inputs.latent_image, ["70", 0]);
  assert.equal(g1["92"]?.inputs.scale_by, 0.35);
  assert.equal(g1["7"]?.inputs.sampler_name, "dpmpp_2m");

  const gDirect = comfy.makeGraph({ prompt: "1girl" });
  assert.equal(gDirect["7"]?.inputs.steps, 40);
  assert.equal(gDirect["902"], undefined);
  assert.equal(gDirect["95"], undefined);

  const gDirectHd = comfy.makeGraph({ prompt: "1girl", hd: true });
  assert.equal(gDirectHd["7"]?.inputs.steps, 40);
  assert.equal(gDirectHd["902"], undefined);
  assert.equal(gDirectHd["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(gDirectHd["96"]?.class_type, "ImageUpscaleWithModel");
  assert.equal(gDirectHd["97"]?.class_type, "ImageScaleBy");
});

test("统一单飞锁 runExclusive：并发拒、异常/abort 释放，与 runQwenDraw 共用", async () => {
  const { runExclusive, ComfyBusy } = await import("../src/tools/draw/engine.ts");
  const { runQwenDraw } = await import("../src/tools/qwen_draw/comfy.ts");

  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const holder = runExclusive(async () => {
    await gate;
    return "ok";
  });

  await assert.rejects(() => runExclusive(async () => "dup"), (e: unknown) => e instanceof ComfyBusy);
  await assert.rejects(
    () => runQwenDraw("http://127.0.0.1:1/", { prompt: "hello", ratio: "1:1", resolution: 1024, fast: false }, () => {}),
    (e: unknown) => e instanceof ComfyBusy,
  );

  release();
  assert.equal(await holder, "ok");

  // 内部抛错后释放锁
  await assert.rejects(() => runExclusive(async () => { throw new Error("boom"); }), /boom/);
  // AbortError 后释放锁
  const ac = new AbortController();
  ac.abort(new Error("cancelled"));
  await assert.rejects(() => runExclusive(async () => { ac.signal.throwIfAborted(); return "never"; }), /cancelled/);
  // 锁已恢复可用
  assert.equal(await runExclusive(async () => "recovered"), "recovered");
});

test("execGraph 多架构模型与 LoRA 清单核对、未注册节点区分及 stageNodes", async () => {
  const { execGraph } = await import("../src/tools/draw/engine.ts");

  let objectInfo: Record<string, unknown> = {};
  let wsEvents: unknown[] = [];
  let wsSend: ((payload: unknown) => void) | undefined;
  let submittedPromptId = "";

  const flushWsEvents = () => {
    if (!wsSend || !submittedPromptId || wsEvents.length === 0) return;
    const pending = wsEvents.splice(0);
    for (const ev of pending) {
      wsSend({ ...(ev as object), data: { ...((ev as { data?: object }).data ?? {}), prompt_id: submittedPromptId } });
    }
  };

  const server = await withMockComfy(
    (req, res, body) => {
      const url = req.url ?? "";
      if (url === "/queue") {
        sendJson(res, { queue_running: [], queue_pending: [] });
        return;
      }
      if (url.startsWith("/object_info/")) {
        const cls = decodeURIComponent(url.slice("/object_info/".length));
        sendJson(res, objectInfo[cls] ?? {});
        return;
      }
      if (url === "/prompt") {
        const parsed = JSON.parse(body) as { prompt_id: string };
        submittedPromptId = parsed.prompt_id;
        flushWsEvents();
        sendJson(res, { prompt_id: parsed.prompt_id });
        return;
      }
      if (url.startsWith("/history/")) {
        const id = url.slice("/history/".length);
        const respond = () => sendJson(res, {
          [id]: {
            status: { status_str: "success", completed: true },
            outputs: { "9": { images: [{ filename: "out.png", type: "temp", subfolder: "" }] } },
          },
        });
        if (wsEvents.length > 0) setTimeout(respond, 30);
        else respond();
        return;
      }
      if (url.startsWith("/view?")) {
        res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) });
        res.end(PNG);
        return;
      }
      sendJson(res, {}, 404);
    },
    (send) => {
      wsSend = send;
      flushWsEvents();
    },
  );

  try {
    // 1. LoraLoader / LoraLoaderModelOnly 缺文件拒、在场放行
    objectInfo = {
      LoraLoader: { LoraLoader: { input: { required: { lora_name: [["present.safetensors"], {}] } } } },
    };
    let submitted = false;
    await assert.rejects(
      () => execGraph(server.url, {
        "1": { class_type: "LoraLoader", inputs: { lora_name: "missing_lora.safetensors" } },
      }, { deadline: 5000, outputNode: "9", outputType: "temp", onSubmitted: () => { submitted = true; } }),
      /ComfyUI LoRA files missing: missing_lora\.safetensors/,
    );
    assert.equal(submitted, false);

    await assert.rejects(
      () => execGraph(server.url, {
        "1": { class_type: "LoraLoaderModelOnly", inputs: { lora_name: "missing_only.safetensors" } },
      }, { deadline: 5000, outputNode: "9", outputType: "temp", onSubmitted: () => { submitted = true; } }),
      /ComfyUI LoRA files missing: missing_only\.safetensors/,
    );
    assert.equal(submitted, false);

    // 2. DualCLIPLoader 逐字段（clip_name1 / clip_name2）与 CheckpointLoaderSimple 与 extraModelFileFields
    objectInfo = {
      LoraLoader: { LoraLoader: { input: { required: { lora_name: [["present.safetensors"], {}] } } } },
      CheckpointLoaderSimple: { CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sdxl.safetensors"], {}] } } } },
      DualCLIPLoader: {
        DualCLIPLoader: {
          input: {
            required: {
              clip_name1: [["clip1.safetensors"], {}],
              clip_name2: [["clip2.safetensors"], {}],
            },
          },
        },
      },
      CustomLoader: { CustomLoader: { input: { required: { my_model: [["custom.safetensors"], {}] } } } },
    };

    // DualCLIPLoader 缺 clip_name2
    await assert.rejects(
      () => execGraph(server.url, {
        "1": { class_type: "DualCLIPLoader", inputs: { clip_name1: "clip1.safetensors", clip_name2: "missing2.safetensors" } },
      }, { deadline: 5000, outputNode: "9", outputType: "temp", onSubmitted: () => { submitted = true; } }),
      /ComfyUI model files missing: DualCLIPLoader missing2\.safetensors/,
    );
    assert.equal(submitted, false);

    // extraModelFileFields 缺文件
    await assert.rejects(
      () => execGraph(server.url, {
        "1": { class_type: "CustomLoader", inputs: { my_model: "missing_custom.safetensors" } },
      }, {
        deadline: 5000,
        outputNode: "9",
        outputType: "temp",
        extraModelFileFields: { CustomLoader: ["my_model"] },
        onSubmitted: () => { submitted = true; },
      }),
      /ComfyUI model files missing: CustomLoader missing_custom\.safetensors/,
    );
    assert.equal(submitted, false);

    // 3. 未注册节点（{}）与清单格式异常区分
    objectInfo = {
      DualCLIPLoader: {},
      CheckpointLoaderSimple: { CheckpointLoaderSimple: { input: { required: { ckpt_name: "not-an-array" } } } },
    };
    await assert.rejects(
      () => execGraph(server.url, {
        "1": { class_type: "DualCLIPLoader", inputs: { clip_name1: "a", clip_name2: "b" } },
      }, { deadline: 5000, outputNode: "9", outputType: "temp", onSubmitted: () => {} }),
      /ComfyUI node not registered: DualCLIPLoader/,
    );
    await assert.rejects(
      () => execGraph(server.url, {
        "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl.safetensors" } },
      }, { deadline: 5000, outputNode: "9", outputType: "temp", onSubmitted: () => {} }),
      /invalid ComfyUI model inventory/,
    );

    // 4. 全在场放行 + stageNodes 自定义触发
    objectInfo = {
      LoraLoader: { LoraLoader: { input: { required: { lora_name: [["present.safetensors"], {}] } } } },
      CheckpointLoaderSimple: { CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sdxl.safetensors"], {}] } } } },
      DualCLIPLoader: {
        DualCLIPLoader: {
          input: {
            required: {
              clip_name1: [["clip1.safetensors"], {}],
              clip_name2: [["clip2.safetensors"], {}],
            },
          },
        },
      },
      CustomLoader: { CustomLoader: { input: { required: { my_model: [["custom.safetensors"], {}] } } } },
    };
    wsEvents = [{ type: "executing", data: { node: "50" } }];
    const stages: string[] = [];
    const out = await execGraph(server.url, {
      "1": { class_type: "LoraLoader", inputs: { lora_name: "present.safetensors" } },
      "2": { class_type: "LoraLoaderModelOnly", inputs: { lora_name: "present.safetensors" } },
      "3": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl.safetensors" } },
      "4": { class_type: "DualCLIPLoader", inputs: { clip_name1: "clip1.safetensors", clip_name2: "clip2.safetensors" } },
      "5": { class_type: "CustomLoader", inputs: { my_model: "custom.safetensors" } },
    }, {
      deadline: 5000,
      outputNode: "9",
      outputType: "temp",
      stageNodes: ["50"],
      extraModelFileFields: { CustomLoader: ["my_model"] },
      onSubmitted: () => { submitted = true; },
      onStage: (s) => stages.push(s),
    });
    assert.equal(submitted, true);
    assert.ok(out.equals(PNG));
    assert.deepEqual(stages, ["sketch"]);

    // stageNodes 为空数组时不触发 onStage
    const emptyStages: string[] = [];
    await execGraph(server.url, {
      "3": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl.safetensors" } },
    }, {
      deadline: 5000,
      outputNode: "9",
      outputType: "temp",
      stageNodes: [],
      onSubmitted: () => {},
      onStage: (s) => emptyStages.push(s),
    });
    assert.deepEqual(emptyStages, []);
  } finally {
    await server.close();
  }
});

test("execGraph stageMap：多阶段顺序触发 sketch/refine/detail 且同阶段去重", async () => {
  const { execGraph } = await import("../src/tools/draw/engine.ts");
  let lastId = "";
  let pushWs: ((payload: unknown) => void) | undefined;
  let polls = 0;

  const server = await withMockComfy((req, res, body) => {
    const url = req.url ?? "";
    if (url === "/queue") { sendJson(res, { queue_running: [], queue_pending: [] }); return; }
    if (url === "/object_info/CheckpointLoaderSimple") {
      sendJson(res, { CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sdxl.safetensors"], {}] } } } });
      return;
    }
    if (url === "/prompt") {
      const parsed = JSON.parse(body) as { prompt_id: string };
      lastId = parsed.prompt_id;
      polls = 0;
      sendJson(res, { prompt_id: lastId });
      setTimeout(() => {
        for (const node of ["14", "22", "196", "199", "213", "96"]) {
          pushWs?.({ type: "executing", data: { prompt_id: lastId, node } });
        }
      }, 15);
      return;
    }
    if (url.startsWith("/history/")) {
      polls += 1;
      if (polls < 3) { sendJson(res, {}); return; }
      sendJson(res, {
        [lastId]: {
          status: { status_str: "success", completed: true },
          outputs: { "9": { images: [{ filename: "ok.png", type: "temp", subfolder: "" }] } },
        },
      });
      return;
    }
    if (url.startsWith("/view?")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PNG);
      return;
    }
    res.writeHead(404);
    res.end();
  }, (send) => { pushWs = send; });

  try {
    const fired: string[] = [];
    await execGraph(server.url, {
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl.safetensors" } },
    }, {
      deadline: 5000,
      pollIntervalMs: 25,
      outputNode: "9",
      outputType: "temp",
      stageMap: { sketch: ["14", "22"], refine: ["196", "199"], detail: ["213", "96"] },
      onSubmitted: () => {},
      onStage: (s) => fired.push(s),
    });
    assert.deepEqual(fired, ["sketch", "refine", "detail"]);
  } finally {
    await server.close();
  }
});

test("execGraph WS 完成事件即时唤醒：pollIntervalMs=5000 时 execution_success 到达即查 /history 返回，不等间隔", async () => {
  const { execGraph } = await import("../src/tools/draw/engine.ts");
  let lastId = "";
  let pushWs: ((payload: unknown) => void) | undefined;
  let historyPolls = 0;
  let submittedAt = 0;
  let wsDone = false;

  const server = await withMockComfy((req, res, body) => {
    const url = req.url ?? "";
    if (url === "/queue") { sendJson(res, { queue_running: [], queue_pending: [] }); return; }
    if (url === "/prompt") {
      lastId = (JSON.parse(body) as { prompt_id: string }).prompt_id;
      historyPolls = 0;
      submittedAt = Date.now();
      sendJson(res, { prompt_id: lastId });
      // 模拟 ComfyUI：提交后 40ms 经 WS 推完成事件，/history 此时才可查到（之前一律空）
      setTimeout(() => { wsDone = true; pushWs?.({ type: "execution_success", data: { prompt_id: lastId } }); }, 40);
      return;
    }
    if (url.startsWith("/history/")) {
      historyPolls += 1;
      if (!wsDone) { sendJson(res, {}); return; }
      sendJson(res, {
        [lastId]: {
          status: { status_str: "success", completed: true },
          outputs: { "9": { images: [{ filename: "ok.png", type: "temp", subfolder: "" }] } },
        },
      });
      return;
    }
    if (url.startsWith("/view?")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PNG);
      return;
    }
    res.writeHead(404);
    res.end();
  }, (send) => { pushWs = send; });

  try {
    const t0 = Date.now();
    const out = await execGraph(server.url, {}, {
      deadline: 10_000,
      pollIntervalMs: 5000,
      outputNode: "9",
      outputType: "temp",
      onSubmitted: () => {},
    });
    const elapsed = Date.now() - t0;
    assert.ok(out.equals(PNG));
    assert.ok(elapsed < 2_000, `WS 唤醒应在远小于 5000ms 轮询间隔内完成，实际 ${elapsed}ms`);
    assert.equal(historyPolls, 2, "提交后立刻查一次为空，WS 唤醒后再查一次命中");
    assert.ok(submittedAt > 0);
  } finally {
    await server.close();
  }
});

test("execGraph WS 输出节点 executed 事件同样即时唤醒；其它 promptId 的事件不唤醒", async () => {
  const { execGraph } = await import("../src/tools/draw/engine.ts");
  let lastId = "";
  let pushWs: ((payload: unknown) => void) | undefined;
  let historyPolls = 0;
  let wsDone = false;

  const server = await withMockComfy((req, res, body) => {
    const url = req.url ?? "";
    if (url === "/queue") { sendJson(res, { queue_running: [], queue_pending: [] }); return; }
    if (url === "/prompt") {
      lastId = (JSON.parse(body) as { prompt_id: string }).prompt_id;
      historyPolls = 0;
      sendJson(res, { prompt_id: lastId });
      setTimeout(() => {
        // 别的作业的终止事件：不得唤醒
        pushWs?.({ type: "execution_success", data: { prompt_id: "someone-else" } });
        pushWs?.({ type: "executed", data: { node: "5", prompt_id: lastId } });
        // 本作业输出节点 executed：唤醒
        pushWs?.({ type: "executed", data: { node: "9", prompt_id: lastId } });
        wsDone = true;
      }, 40);
      return;
    }
    if (url.startsWith("/history/")) {
      historyPolls += 1;
      if (!wsDone) { sendJson(res, {}); return; }
      sendJson(res, {
        [lastId]: {
          status: { status_str: "success", completed: true },
          outputs: { "9": { images: [{ filename: "ok.png", type: "temp", subfolder: "" }] } },
        },
      });
      return;
    }
    if (url.startsWith("/view?")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PNG);
      return;
    }
    res.writeHead(404);
    res.end();
  }, (send) => { pushWs = send; });

  try {
    const t0 = Date.now();
    const out = await execGraph(server.url, {}, {
      deadline: 10_000,
      pollIntervalMs: 5000,
      outputNode: "9",
      outputType: "temp",
      onSubmitted: () => {},
    });
    assert.ok(out.equals(PNG));
    assert.ok(Date.now() - t0 < 2_000);
    assert.equal(historyPolls, 2);
  } finally {
    await server.close();
  }
});

test("execGraph WS 不可用时退化为纯轮询；noWsWake 不建连；取消时立即结束等待", async () => {
  const { execGraph, ComfyExecutionFailed } = await import("../src/tools/draw/engine.ts");
  let lastId = "";
  let historyPolls = 0;

  // 不注册 upgrade 处理：WS 握手失败（连接被服务端挂断），只能靠 /history 轮询
  const server = await withMockComfy((req, res, body) => {
    const url = req.url ?? "";
    if (url === "/queue") { sendJson(res, { queue_running: [], queue_pending: [] }); return; }
    if (url === "/prompt") {
      lastId = (JSON.parse(body) as { prompt_id: string }).prompt_id;
      historyPolls = 0;
      sendJson(res, { prompt_id: lastId });
      return;
    }
    if (url.startsWith("/history/")) {
      historyPolls += 1;
      if (historyPolls < 3) { sendJson(res, {}); return; }
      sendJson(res, {
        [lastId]: {
          status: { status_str: "success", completed: true },
          outputs: { "9": { images: [{ filename: "ok.png", type: "temp", subfolder: "" }] } },
        },
      });
      return;
    }
    if (url.startsWith("/view?")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PNG);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const out = await execGraph(server.url, {}, {
      deadline: 10_000,
      pollIntervalMs: 20,
      outputNode: "9",
      outputType: "temp",
      onSubmitted: () => {},
    });
    assert.ok(out.equals(PNG));
    assert.ok(historyPolls >= 3, "WS 不可用时靠轮询多次查 /history 才拿到结果");

    // noWsWake：同样能纯轮询完成
    historyPolls = 0;
    const out2 = await execGraph(server.url, {}, {
      deadline: 10_000,
      pollIntervalMs: 20,
      noWsWake: true,
      outputNode: "9",
      outputType: "temp",
      onSubmitted: () => {},
    });
    assert.ok(out2.equals(PNG));

    // 取消：等待中 abort 立刻 reject（不等 pollIntervalMs 5000）
    const ac = new AbortController();
    const t0 = Date.now();
    await assert.rejects(
      () => execGraph(server.url, {}, {
        deadline: 10_000,
        pollIntervalMs: 5000,
        noWsWake: true,
        outputNode: "9",
        outputType: "temp",
        onSubmitted: () => { setTimeout(() => ac.abort(new Error("timeout")), 20); },
        signal: ac.signal,
      }),
      (err: unknown) => err instanceof Error && /timeout/.test(err.message) && !(err instanceof ComfyExecutionFailed),
    );
    assert.ok(Date.now() - t0 < 1_000, "取消应立刻结束轮询等待");
  } finally {
    await server.close();
  }
});

test("qwen_draw：9:19.5（手机竖屏壁纸）1024 / 2048 档尺寸 32 倍数、约 1.08MP / 4.33MP，宽高比贴 9:19.5", async () => {
  const { RATIO_SIZES, makeQwenGraph } = await import("../src/tools/qwen_draw/comfy.ts");
  assert.deepEqual(RATIO_SIZES["9:19.5"], [704, 1536, 1408, 3072]);
  for (const n of RATIO_SIZES["9:19.5"]!) assert.equal(n % 32, 0);
  // 32 倍数对齐下 9:19.5（= 6:13）无精确解（需 192j×416j）：取面积档内宽高比最接近的规整尺寸
  assert.ok(Math.abs(704 / 1536 - 9 / 19.5) < 0.004);
  assert.ok(Math.abs(1408 / 3072 - 9 / 19.5) < 0.004);
  assert.ok(Math.abs((704 * 1536) / 1e6 - 1.081) < 0.01);
  assert.ok(Math.abs((1408 * 3072) / 1e6 - 4.325) < 0.01);
  for (const [resolution, [w, h]] of [[1024, [704, 1536]], [2048, [1408, 3072]]] as const) {
    const g = makeQwenGraph({ prompt: "手机壁纸", ratio: "9:19.5", resolution, fast: true });
    assert.equal(g["10"]?.inputs.width, w);
    assert.equal(g["10"]?.inputs.height, h);
  }
});

const NO_QUALITY = /masterpiece|best quality|absurdres|score_\d|chiaroscuro|ultra detailed|sharp focus|intricate details/i;

test("V8 single / fast / ref / multi（Stage 1 与 Stage 2）默认头部统一前置二次元锚点与质量词、正文不含质量词", async () => {
  const { anima38bBackend } = await import("../src/tools/draw/backends/anima3.8b/index.ts");
  const common = { width: 912, height: 1216, hd: false, seed: 7 } as const;
  const refInputName = `yugang-ref-${"c".repeat(36)}.png`;
  const multiExtra = {
    layout: "left_right" as const,
    parts: [
      { text: "on left, smiling", role: { inject: "claude_girl, orange hair", lora: undefined } },
      { text: "on right, waving", role: { inject: "aigirls, blue hair", lora: undefined } },
    ],
  };
  const cases: Array<{ name: string; mode: "single" | "fast" | "ref" | "multi"; extra: object; nodes: string[] }> = [
    { name: "single", mode: "single", extra: { fast: false, pos: "bp1", neg: "bn1" }, nodes: ["7", "25"] },
    { name: "fast", mode: "fast", extra: { fast: true, pos: "bp_fast" }, nodes: ["4", "71"] },
    { name: "ref", mode: "ref", extra: { fast: false, refInputName, refStrength: 0.45 }, nodes: ["4", "71"] },
    { name: "multi", mode: "multi", extra: { ...multiExtra, fast: false, pos: "bp_scene" }, nodes: ["25"] },
  ];
  const DEFAULT_HEAD = "anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, ";
  for (const c of cases) {
    const prompt = c.mode === "multi" ? "2girls, talking in cafe" : "1girl, solo, standing outdoors";
    const dflt = anima38bBackend.buildGraph({ ...common, mode: c.mode, prompt, ...c.extra } as never);
    for (const n of c.nodes) {
      const t = String(dflt.graph[n]?.inputs.text);
      assert.ok(t, `${c.name} 节点 ${n} 应有正向词`);
      assert.ok(t.startsWith(DEFAULT_HEAD), `${c.name} 节点 ${n} 默认以头部二次元锚点与质量词开头：${t}`);
      assert.ok(!NO_QUALITY.test(t.slice(DEFAULT_HEAD.length)), `${c.name} 节点 ${n} 正文不含质量词：${t}`);
      const noPrefix = anima38bBackend.buildGraph({ ...common, mode: c.mode, prompt, ...c.extra, promptProfile: { qualityPrefix: "" } } as never);
      assert.ok(!String(noPrefix.graph[n]?.inputs.text).startsWith(DEFAULT_HEAD), `${c.name} 节点 ${n} promptProfile.qualityPrefix 显式传 \"\" 可关闭头部预设词`);
    }
    if (c.mode === "multi") {
      const s1 = String(dflt.graph["11"]?.inputs.prompt);
      assert.ok(s1.startsWith(DEFAULT_HEAD), `multi Stage 1 默认以头部锚点与质量词开头：${s1}`);
    }
  }

  // FaceDetailer 局部正向无头部锚点且无尾部质量词
  const single = anima38bBackend.buildGraph({ ...common, mode: "single", prompt: "1girl, solo", fast: false, hd: true } as never);
  assert.equal(single.graph["212"]?.inputs.text, "detailed eyes, detailed face");
});
