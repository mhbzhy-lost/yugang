import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { planLocalChatDraw } from "../src/tools/draw/local-llm.ts";
import { execGraph } from "../src/tools/draw/engine.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") return rej(new Error("no addr"));
      s.close(() => res(addr.port));
    });
    s.on("error", rej);
  });
}

async function waitHealth(url: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timeout waiting for ${url}`);
}

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise((res) => {
    if (child.exitCode !== null) return res();
    child.once("exit", () => res());
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 1000).unref();
  });
}

describe("faux sidecars", () => {
  it("faux/napcat.ts supports legacy userId hash, eventAt, senderRole/Title, seedQuoted, dynamic roster, and set_msg_emoji_like outbound", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-faux-napcat-"));
    const outPath = join(dir, "outbound.jsonl");
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [join(REPO_ROOT, "scripts/itbed/faux/napcat.ts"), "--port", String(port), "--out", outPath, "--groups", "424242", "--master", "1000002"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await waitHealth(`http://127.0.0.1:${port}/health`);

      // Connect a WebSocket client using global WebSocket
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
      await new Promise<void>((res, rej) => {
        ws.addEventListener("open", () => res());
        ws.addEventListener("error", (e) => rej(e));
      });

      const rpc = (action: string, params: Record<string, unknown>, echo: string) =>
        new Promise<{ retcode: number; data: Record<string, unknown> }>((res, rej) => {
          const onMsg = (ev: MessageEvent) => {
            const frame = JSON.parse(String(ev.data)) as { echo?: string; retcode?: number; data?: Record<string, unknown> };
            if (frame.echo === echo) {
              ws.removeEventListener("message", onMsg);
              res({ retcode: frame.retcode ?? -1, data: frame.data ?? {} });
            }
          };
          ws.addEventListener("message", onMsg);
          ws.send(JSON.stringify({ action, params, echo }));
          setTimeout(() => {
            ws.removeEventListener("message", onMsg);
            rej(new Error(`WS RPC timeout: ${action}`));
          }, 3000).unref();
        });

      const injectRes = await fetch(`http://127.0.0.1:${port}/inject`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "group",
          groupId: 424242,
          userId: "legacy_nick",
          nickname: "老友",
          text: "接上一句",
          eventAt: 1700000000000,
          senderRole: "admin",
          senderTitle: "摸鱼王",
          seedQuoted: { id: "q-99", nickname: "甲", text: "前文" },
          quote: "q-99",
        }),
      });
      assert.equal(injectRes.status, 200);
      const injected = (await injectRes.json()) as {
        ok: boolean;
        messageId: number;
        event: { user_id: number; time: number; sender: { role: string; title: string } };
      };
      assert.equal(injected.ok, true);
      assert.ok(Number.isInteger(injected.messageId) && injected.messageId >= 900_000_000);
      assert.ok(Number.isInteger(injected.event.user_id) && injected.event.user_id > 0);
      assert.equal(injected.event.time, 1700000000);
      assert.equal(injected.event.sender.role, "admin");
      assert.equal(injected.event.sender.title, "摸鱼王");

      const quotedMsg = await rpc("get_msg", { message_id: "q-99" }, "e1");
      assert.equal(quotedMsg.retcode, 0);
      assert.equal((quotedMsg.data.sender as { nickname?: string }).nickname, "甲");

      const selfInjectRes = await fetch(`http://127.0.0.1:${port}/inject`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "group",
          groupId: 424242,
          userId: "20001",
          nickname: "乙",
          text: "回复你",
          seedQuoted: { id: "q-self", userId: "bot", fromSelf: true, nickname: "fish", text: "我刚说的" },
          quote: "q-self",
        }),
      });
      assert.equal(selfInjectRes.status, 200);
      const selfQuotedMsg = await rpc("get_msg", { message_id: "q-self" }, "e1b");
      assert.equal(selfQuotedMsg.retcode, 0);
      assert.equal((selfQuotedMsg.data.sender as { user_id?: number }).user_id, 1000001);

      const memberInfo = await rpc("get_group_member_info", { group_id: 424242, user_id: injected.event.user_id }, "e2");
      assert.equal(memberInfo.retcode, 0);
      assert.equal(memberInfo.data.nickname, "老友");

      const likeRes = await rpc("set_msg_emoji_like", { message_id: injected.messageId, emoji_id: "128077" }, "e3");
      assert.equal(likeRes.retcode, 0);

      ws.close();

      const outbound = readFileSync(outPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string });
      assert.ok(outbound.some((e) => e.action === "set_msg_emoji_like"));
    } finally {
      await stopChild(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("faux/local-draw-llm.ts and faux/comfyui.ts work end-to-end with REAL planLocalChatDraw and execGraph", async () => {
    const llmPort = await freePort();
    const comfyPort = await freePort();
    const llmChild = spawn(process.execPath, [join(REPO_ROOT, "scripts/itbed/faux/local-draw-llm.ts"), "--port", String(llmPort)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const comfyChild = spawn(process.execPath, [join(REPO_ROOT, "scripts/itbed/faux/comfyui.ts"), "--port", String(comfyPort)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await Promise.all([
        waitHealth(`http://127.0.0.1:${llmPort}/health`),
        waitHealth(`http://127.0.0.1:${comfyPort}/health`),
      ]);

      const prompts = loadPrompts(PROMPT_ROOT);
      const plan = await planLocalChatDraw({
        prompt: "在工位上摸鱼喝咖啡",
        scene: "group",
        persona: "鲸鱼娘",
        llmUrl: `http://127.0.0.1:${llmPort}`,
        prompts,
      });
      assert.ok(plan.built.graph);
      assert.match(plan.prompt, /^[A-Za-z0-9 ,._:()\-/'"]+$/);

      const png = await execGraph(`http://127.0.0.1:${comfyPort}`, plan.built.graph, {
        deadline: Date.now() + 10_000,
        outputNode: plan.built.outputNode,
        outputType: plan.built.outputType,
        onSubmitted: () => {},
        pollIntervalMs: 30,
        useWebSocket: false,
      });
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    } finally {
      await Promise.all([stopChild(llmChild), stopChild(comfyChild)]);
    }
  });
});
