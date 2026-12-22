/**
 * Task 2: 鱼八股四特征纯检测器、例句照抄检测、风格软门禁包络与 say_words 1-Strike Fail-Open。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";
import {
  detectFishEightLegged,
  FISH_RHETORIC_KINDS,
  isParrotingExample,
} from "../src/egress/rhetoric.ts";
import {
  renderStyleGateRejection,
  validateStyleEnvelope,
  type BeatEgressEnvelope,
  type StyleGateCode,
} from "../src/egress/style-envelope.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { REPO_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import { wrapSurfaceTool } from "../src/fish/tool-surface.ts";
import { openFish } from "../src/harness.ts";
import { OutboxDoc } from "../src/store.ts";
import type { RoundTrigger, ToolPackageDeps } from "../src/tools/types.ts";

const PROMPTS = join(REPO_ROOT, "prompt");
const TOOL_ROOT = join(REPO_ROOT, "src", "tools");
const ctx = BACKGROUND_CONTEXT;

test("detectFishEightLegged：四子项正反例与 +1 复读队形豁免", () => {
  assert.deepEqual(FISH_RHETORIC_KINDS, [
    "quoted_echo",
    "demonstrative_judge",
    "forced_simile",
    "prefix_parrot",
  ]);

  // quoted_echo：有上下文精确命中群友原词
  assert.equal(
    detectFishEightLegged("“三季”都出来了，这张嘴该收着点", ["他们竟然出三季了"]),
    "quoted_echo",
  );
  // 书名号不误报；引号内词不在本拍 peerTexts 时不误报
  assert.equal(detectFishEightLegged("《三体》挺好看", ["他们竟然出三季了"]), null);
  assert.equal(detectFishEightLegged("他说“明天见”", ["他们竟然出三季了"]), null);
  // 无上下文离线扫描降级规则
  assert.equal(detectFishEightLegged("“三季”都出来了，这张嘴该收着点"), "quoted_echo");
  assert.equal(detectFishEightLegged("“三季”挺好"), null);

  // demonstrative_judge
  assert.equal(detectFishEightLegged("这职业焦虑倒挺实在"), "demonstrative_judge");
  assert.equal(detectFishEightLegged("看来这张嘴确实该收着点"), "demonstrative_judge");
  assert.equal(detectFishEightLegged("这自我安慰属实到位"), "demonstrative_judge");
  assert.equal(detectFishEightLegged("这个多少钱"), null);
  assert.equal(detectFishEightLegged("今天这天气真冷"), null);
  // F-e66b2764c58d：跨无关分句不得误拼指示词与评委词
  assert.equal(detectFishEightLegged("这个给我，看来今天运气不错"), null);

  // forced_simile：收窄为明确喻体/夸张结构，绝不误杀日常比较
  assert.equal(detectFishEightLegged("密码记备忘录 这胆子比养龟还大"), "forced_simile");
  assert.equal(detectFishEightLegged("这胆子比养龟还大"), "forced_simile");
  assert.equal(detectFishEightLegged("这兔耳朵都要被揉熟了"), "forced_simile");
  assert.equal(detectFishEightLegged("存证存成个寂寞"), "forced_simile");
  assert.equal(detectFishEightLegged("今天比昨天还冷"), null);
  assert.equal(detectFishEightLegged("这件衣服比那件还便宜"), null);
  assert.equal(detectFishEightLegged("这天气比昨天还冷"), null);
  assert.equal(detectFishEightLegged("比昨天暖和一点"), null);
  assert.equal(detectFishEightLegged("比他高一点"), null);

  // prefix_parrot：>=2 段且首段连续复读 >=4 汉字才命中；单段 +1 复读队形绝不误杀
  assert.equal(
    detectFishEightLegged("被问住的时候当薯片，意思是被压得说不出话", ["被问住的时候我也想当薯片"]),
    "prefix_parrot",
  );
  assert.equal(detectFishEightLegged("疯狂锐评", ["疯狂锐评"]), null);
});

test("isParrotingExample：归一化全等与连续 >=6 汉字重合判定", () => {
  const forbid = ["诶，真的假的", "换我大概也会先存个档再试"];
  assert.equal(isParrotingExample("诶真的假的！", forbid), true);
  assert.equal(isParrotingExample("如果是换我大概也会先存个档", forbid), true);
  assert.equal(isParrotingExample("诶，这事靠谱吗", forbid), false);
});

test("validateStyleEnvelope：micro / burst / single / rhetoric / example_parrot 与零数字回执", () => {
  const prompts = loadPrompts(PROMPTS);
  const codes: StyleGateCode[] = [
    "style_gate_example_parrot",
    "style_gate_micro",
    "style_gate_split_burst",
    "style_gate_tight_length",
    "style_gate_rhetoric",
  ];
  for (const code of codes) {
    const rendered = renderStyleGateRejection(code, prompts.messages);
    assert.ok(rendered.length > 0 && rendered !== code, `messages.md 缺少 ${code}`);
    assert.doesNotMatch(rendered, /[0-9%]/, `${code} 文案不得含阿拉伯数字或百分比`);
  }

  const microEnv: BeatEgressEnvelope = { tier: "micro", maxSegments: 1, maxChars: 10 };
  assert.equal(
    validateStyleEnvelope("行，这句我存证了", microEnv, { alreadySpokeInRound: false }),
    "style_gate_micro",
  );
  assert.equal(
    validateStyleEnvelope("今天天气看起来真的非常不错呀", microEnv, { alreadySpokeInRound: false }),
    "style_gate_micro",
  );
  assert.equal(
    validateStyleEnvelope("……倒也是", microEnv, { alreadySpokeInRound: false }),
    null,
  );

  const burstEnv: BeatEgressEnvelope = { tier: "burst", splitBurstMinChars: 12 };
  assert.equal(
    validateStyleEnvelope("行，这句截图我替鱼姐存证了", burstEnv, { alreadySpokeInRound: false }),
    "style_gate_split_burst",
  );
  // 首条短气泡自带轻语气逗号不得误触拆条拦截
  assert.equal(
    validateStyleEnvelope("诶，真的假的", burstEnv, { alreadySpokeInRound: false }),
    null,
  );
  assert.equal(
    validateStyleEnvelope("看这个，https://b23.tv/abc", burstEnv, { alreadySpokeInRound: false }),
    null,
  );
  assert.equal(
    validateStyleEnvelope("行，这句截图我替鱼姐存证了", burstEnv, { alreadySpokeInRound: true }),
    null,
  );

  const singleEnv: BeatEgressEnvelope = { tier: "single", maxSegments: 2, maxChars: 22 };
  assert.equal(
    validateStyleEnvelope("一，二，三", singleEnv, { alreadySpokeInRound: false }),
    "style_gate_tight_length",
  );
  assert.equal(
    validateStyleEnvelope("这是一句刚好超过二十二个字的稍微有点长的回复测试句子", singleEnv, { alreadySpokeInRound: false }),
    "style_gate_tight_length",
  );

  const rhetoricEnv: BeatEgressEnvelope = { tier: "single", blockRhetoric: true };
  assert.equal(
    validateStyleEnvelope("这职业焦虑倒挺实在", rhetoricEnv, { alreadySpokeInRound: false }),
    "style_gate_rhetoric",
  );

  const parrotEnv: BeatEgressEnvelope = {
    tier: "warm",
    forbidBubbles: ["换我大概也会先存个档再试"],
  };
  assert.equal(
    validateStyleEnvelope("如果是换我大概也会先存个档", parrotEnv, { alreadySpokeInRound: false }),
    "style_gate_example_parrot",
  );
});

function createFakeSayApi(initialRound: unknown, conversationId = "conv-style-1") {
  const queue: unknown[] = [];
  let seq = 0;
  let currentRound = initialRound;
  const api = {
    conversationId,
    get callId() {
      return `call-${++seq}`;
    },
    snapshot: async (doc: unknown) => {
      if (doc === LiveDoc) return { run: { inputs: [currentRound] } };
      return undefined;
    },
    commit: async (change: (tx: {
      appendEntry: (...args: unknown[]) => Promise<void>;
      doc: (d: unknown) => Promise<{ queue: unknown[] }>;
    }) => Promise<void>) => {
      await change({
        appendEntry: async () => {},
        doc: async (d: unknown) => {
          assert.equal(d, OutboxDoc);
          return { queue };
        },
      });
    },
  };
  return {
    api,
    queue,
    setRound(next: unknown) {
      currentRound = next;
    },
  };
}

test("createSayWordsTool：1-Strike Fail-Open、不扣 SAY_ROUND_LIMIT、硬校验照拦、并发只耗 1 次、跨轮重置与 @ 豁免", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-style-gate-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-style-gate-ws-"));
  try {
    const prompts = loadPrompts(PROMPTS);
    const manifest = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags }).get("say_words")!;
    const rejectedEvents: { round: unknown; code: StyleGateCode; text: string }[] = [];
    const saySummaries: string[] = [];
    let currentTrigger: RoundTrigger = {
      mentionsBot: false,
      kind: "ambient",
      styleEnvelope: { tier: "micro", maxSegments: 1, maxChars: 10 },
    };

    const deps: ToolPackageDeps = {
      prompts,
      mediaRoot,
      limits: { ...DEFAULT_LIMITS, mediaRoot },
      chatKeyOf: () => "qq:group:900001",
      triggerOf: () => currentTrigger,
      onSayCall: (_round, summary) => {
        if (summary !== undefined) saySummaries.push(summary);
      },
      onStyleGateRejected: (event) => {
        rejectedEvents.push(event);
      },
    };
    const rawTool = createSayWordsTool(manifest, deps)!;
    assert.ok(rawTool);
    const tool = wrapSurfaceTool(rawTool, 10_000, "timeout");
    const fake = createFakeSayApi("round-1", "conv-gate-a");

    // 1. 第 1 次撞软门禁抛出 style_gate_micro，不入队
    await assert.rejects(
      () => tool.execute({ text: "行，这句截图我替鱼姐存证了" }, fake.api as never, ctx),
      new RegExp(prompts.messages["style_gate_micro"]!),
    );
    assert.equal(fake.queue.length, 0);
    assert.equal(saySummaries.length, 0);
    assert.equal(rejectedEvents.length, 1);
    assert.equal(rejectedEvents[0]!.code, "style_gate_micro");

    // 2. 同轮第 2 次即便仍超标也 Fail-Open 入队，且只占 1 次开口计数
    await tool.execute({ text: "行，这句截图我替鱼姐存证了" }, fake.api as never, ctx);
    assert.equal(fake.queue.length, 1);
    assert.equal(saySummaries.length, 1);

    // 3. 第 1 次被拒未扣 SAY_ROUND_LIMIT：还能再发 5 次（合计 6 次），第 7 次才撞 say_once
    for (let i = 0; i < 5; i++) {
      await tool.execute({ text: `短${i}` }, fake.api as never, ctx);
    }
    assert.equal(fake.queue.length, 6);
    await assert.rejects(
      () => tool.execute({ text: "多一句" }, fake.api as never, ctx),
      new RegExp(prompts.messages["say_once"]!),
    );

    // 4. 新 round（round-2）自动重置 strike：硬校验照拦 + 软门禁重新触发 1 次
    fake.setRound("round-2");
    await assert.rejects(
      () => tool.execute({ text: "行吧，这第二轮也还是超过十个字的长句" }, fake.api as never, ctx),
      new RegExp(prompts.messages["style_gate_micro"]!),
    );
    // 第 2 次夹带 markdown 硬校验仍拦截，绝不放水
    await assert.rejects(
      () => tool.execute({ text: "**加粗违禁**" }, fake.api as never, ctx),
      /不要用 加粗/,
    );

    // 5. 同 round 并发两次违规调用仅消费 1 次 strike（1 拒 1 放行）
    fake.setRound("round-3");
    const outcomes = await Promise.allSettled([
      tool.execute({ text: "嗯，并发第一条也明显超过了十个字的上限" }, fake.api as never, ctx),
      tool.execute({ text: "嗯，并发第二条同样明显超过了十个字上限" }, fake.api as never, ctx),
    ]);
    assert.equal(outcomes.filter((r) => r.status === "rejected").length, 1);
    assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);

    // 6. 被 @ 必答轮即使挂了 styleEnvelope 也完全不受软门禁限制
    fake.setRound("round-4");
    currentTrigger = {
      mentionsBot: true,
      kind: "answer",
      styleEnvelope: { tier: "micro", maxSegments: 1, maxChars: 10 },
    };
    const beforeLen = fake.queue.length;
    await tool.execute({ text: "好的，被点名必答轮可以直接发长句子不受限" }, fake.api as never, ctx);
    assert.equal(fake.queue.length, beforeLen + 1);

    // 7. 确认 openFish 装配下 say_words 存在
    const models = createModels();
    models.setProvider(fauxProvider().provider);
    const fish = await openFish({
      storage: new MemoryStorage(),
      models,
      model: { provider: "faux", modelId: "faux-1" },
      promptRoot: PROMPTS,
      mediaRoot,
      workspaceRoot,
      emit: () => {},
      react: () => {},
    });
    try {
      const root = await fish.harness.root(ctx);
      const agent = await root.agent(ctx);
      assert.ok(agent.tools.some((t) => t.name === "say_words"));
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});
