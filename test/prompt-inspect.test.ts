import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Message } from "@earendil-works/pi-ai/types";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openFish } from "../src/harness.ts";
import { PROMPT_ROOT } from "../src/paths.ts";
import { privateMemoryKeyOf } from "../src/memory/scope.ts";
import { MemoryDoc, MemoryPrivateDoc, WatchDoc } from "../src/store.ts";
import {
  defaultGroupProfileFixture,
  defaultMemoryFixture,
  defaultWatchedFixture,
  inspectInitialSessionPrompt,
  readDbInspectFixtures,
} from "../src/fish/prompt-inspect.ts";

const ctx = BACKGROUND_CONTEXT;

test("同源性：inspectInitialSessionPrompt 与直接拦截真实 openFish 逐字节一致", async () => {
  const chatKey = "qq:group:10001";
  const master = "2928390812";
  const profile = defaultGroupProfileFixture(chatKey, master);

  const report = await inspectInitialSessionPrompt({
    chatKey,
    kind: "group",
    engageMode: "free",
    providerKind: "cloud",
    stage: "fresh",
    round: "custom",
    customUserText: "你好",
    master,
    includeRemind: false,
    includeNewsPrepare: false,
    groupProfile: profile,
  });

  // 独立构造真实 openFish + MemoryStorage 直接拦截 streamSimple
  const faux = fauxProvider({ id: "direct-cloud", name: "Direct Cloud" });
  faux.setResponses([fauxAssistantMessage("")]);
  const baseModels = createModels();
  baseModels.setProvider(faux.provider);
  let directMessages: readonly Message[] | undefined;
  const models = new Proxy(baseModels, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") {
        return (model: Parameters<typeof target.streamSimple>[0], context: Parameters<typeof target.streamSimple>[1], options?: Parameters<typeof target.streamSimple>[2]) => {
          if (directMessages === undefined) directMessages = context.messages.slice();
          return target.streamSimple(model, context, options);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

  const tempRoot = mkdtempSync(join(tmpdir(), "yg-direct-inspect-"));
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPT_ROOT,
    mediaRoot: join(tempRoot, "media"),
    workspaceRoot: join(tempRoot, "ws"),
    master,
    engagementOf: () => "free",
    emit: () => {},
    react: () => {},
  });
  try {
    const conv = await fish.group(chatKey, profile);
    await (await conv.submit({ type: "input", content: "你好" }, ctx)).wait(ctx);
  } finally {
    await fish.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }

  assert.ok(directMessages, "直接拦截应捕获到消息");
  assert.equal(report.collapsed.systemPrompt, getCurrentSystemPrompt(directMessages));
  assert.deepEqual(
    report.tools.eager.map((t) => t.name),
    getCurrentTools(directMessages).map((t) => t.name),
  );
});

test("冷启动群聊检出两条 P0 诊断，换页后（compacted）GroupProfile 消失且 P0 清零", async () => {
  const fresh = await inspectInitialSessionPrompt({
    kind: "group",
    engageMode: "free",
    providerKind: "cloud",
    stage: "fresh",
  });
  const freshCodes = new Set(fresh.diagnostics.map((d) => d.code));
  assert.ok(fresh.collapsed.leadingContent.chars > 0, "fresh 群聊应有前导 GroupProfile content");
  assert.ok(freshCodes.has("baseline_displaced_by_prior_system"), "fresh 群聊应检出 baseline_displaced_by_prior_system");
  assert.ok(freshCodes.has("system_content_precedes_sections"), "fresh 群聊应检出 system_content_precedes_sections");

  const compacted = await inspectInitialSessionPrompt({
    kind: "group",
    engageMode: "free",
    providerKind: "cloud",
    stage: "compacted",
  });
  const compactedCodes = new Set(compacted.diagnostics.map((d) => d.code));
  assert.equal(compacted.collapsed.leadingContent.chars, 0, "compacted 换页后 GroupProfile 应消失");
  assert.equal(compacted.rawMessages[0]?.entryKind, "pi.system", "compacted 重排后首条 system 应准确标注为 pi.system");
  assert.equal(compacted.rawMessages[1]?.entryKind, "pi.reset", "compacted 第二条应准确标注为 pi.reset");
  assert.equal(compactedCodes.has("baseline_displaced_by_prior_system"), false);
  assert.equal(compactedCodes.has("system_content_precedes_sections"), false);
});

test("路由差异：free vs legacy、cloud vs local、私聊隔离、watched+memory 顺序诊断", async () => {
  const [freeCloud, legacyCloud, freeLocal, priv, withMemAndWatch] = await Promise.all([
    inspectInitialSessionPrompt({ kind: "group", engageMode: "free", providerKind: "cloud" }),
    inspectInitialSessionPrompt({ kind: "group", engageMode: "legacy", providerKind: "cloud" }),
    inspectInitialSessionPrompt({ kind: "group", engageMode: "free", providerKind: "local" }),
    inspectInitialSessionPrompt({ kind: "private", memoryPublic: defaultMemoryFixture() }),
    inspectInitialSessionPrompt({
      kind: "group",
      watched: defaultWatchedFixture(),
      memoryPublic: defaultMemoryFixture(),
      withMemoryRecall: true,
    }),
  ]);

  const sceneOf = (r: typeof freeCloud) => r.collapsed.sections.find((s) => s.key === "scene")?.text ?? "";
  assert.ok(sceneOf(freeCloud).includes("自由活动群"), "free 群聊 scene 应包含自由活动群段");
  assert.equal(sceneOf(legacyCloud).includes("自由活动群"), false, "legacy 群聊 scene 应裁掉自由活动群段");
  assert.ok(sceneOf(freeLocal).length > sceneOf(freeCloud).length, "local 群聊应拼入 group-nscw.md");

  assert.equal(priv.collapsed.leadingContent.chars, 0, "私聊不应有 GroupProfile");
  assert.equal(priv.rawMessages[0]?.entryKind, "pi.system", "私聊 leadWithSystem 重排后首条应标注为 pi.system");
  assert.equal(priv.rawMessages[1]?.entryKind, "pi.user", "私聊第二条应标注为 pi.user");
  assert.equal(
    priv.collapsed.sections.some((s) => s.key === "memory"),
    false,
    "私聊严禁出现 memory section",
  );
  assert.equal(
    priv.diagnostics.some((d) => d.code === "private_chat_has_memory_section"),
    false,
  );

  const memSections = withMemAndWatch.collapsed.sections.map((s) => s.key);
  assert.ok(memSections.includes("watched"), "应包含 watched section");
  assert.ok(memSections.includes("memory"), "应包含 memory section");
  assert.ok(
    withMemAndWatch.diagnostics.some((d) => d.code === "dynamic_section_before_frozen_memory"),
    "watched 在 memory 之前应触发 dynamic_section_before_frozen_memory",
  );
  assert.ok(
    withMemAndWatch.userMessage.text.includes("[记忆参考]"),
    "开启 withMemoryRecall 且有匹配记忆时 userMessage 应含 [记忆参考]",
  );
});

test("readDbInspectFixtures 只读水合 SQLite 临时库且不写库", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "yg-db-inspect-"));
  const dbPath = join(tempDir, "fish.db");
  const chatKey = "qq:group:55555";
  const persona = "默认";

  try {
    const storage = await openNodeSqliteStorage(dbPath);
    const faux = fauxProvider({ id: "db-test-cloud", name: "DB Test Cloud" });
    faux.setResponses([fauxAssistantMessage("")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const fish = await openFish({
      storage,
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
      promptRoot: PROMPT_ROOT,
      mediaRoot: join(tempDir, "media"),
      workspaceRoot: join(tempDir, "ws"),
      emit: () => {},
      react: () => {},
    });
    const conv = await fish.group(chatKey, undefined, persona);

    await fish.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, persona, persona);
      pub.people["100001"] = {
        subject: "100001",
        names: ["张三"],
        facts: [{ id: "f1", subject: "100001", text: "喜欢喝美式", at: 1, source: "stated", hits: 1 }],
        catchphrases: [],
        updatedAt: 1,
      };

      const privKey = privateMemoryKeyOf(persona, chatKey);
      const priv = await tx.doc(MemoryPrivateDoc, privKey, privKey);
      priv.lore = [{ id: "l1", keys: ["暗号", "加班"], text: "群里管加班叫修行", kind: "word", at: 1, hits: 1 }];

      const watch = await tx.doc(WatchDoc, conv.id);
      watch.people = [{ userId: "100001", name: "张三", note: "老熟人", at: 1 }];
    }, ctx);
    await fish.close();

    const beforeMtime = statSync(dbPath).mtimeMs;
    const fixtures = readDbInspectFixtures(dbPath, chatKey);
    const afterMtime = statSync(dbPath).mtimeMs;

    assert.equal(fixtures.found, true);
    assert.equal(fixtures.persona, persona);
    assert.equal(fixtures.conversationId, conv.id);
    assert.equal(Object.keys(fixtures.memoryPublic?.people ?? {}).length, 1);
    assert.equal(fixtures.memoryPrivate?.lore.length, 1);
    assert.equal(fixtures.watched.length, 1);
    assert.equal(fixtures.watched[0]?.userId, "100001");
    assert.equal(afterMtime, beforeMtime, "只读水合不得修改数据库文件");

    const missing = readDbInspectFixtures(join(tempDir, "nope.db"), chatKey);
    assert.equal(missing.found, false);
    assert.ok(missing.warnings.length > 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("CLI scripts/inspect-prompt.ts --json 与 --matrix --json 可正常输出合法 JSON", () => {
  const singleOut = execFileSync(process.execPath, ["scripts/inspect-prompt.ts", "--json"], {
    encoding: "utf8",
  });
  const singleJson = JSON.parse(singleOut) as { route: { kind: string }; collapsed: { totalChars: number } };
  assert.equal(singleJson.route.kind, "group");
  assert.ok(singleJson.collapsed.totalChars > 0);

  const matrixOut = execFileSync(process.execPath, ["scripts/inspect-prompt.ts", "--matrix", "--json"], {
    encoding: "utf8",
  });
  const matrixJson = JSON.parse(matrixOut) as { label: string; totalChars: number }[];
  assert.ok(Array.isArray(matrixJson) && matrixJson.length >= 5);
  assert.ok(matrixJson.every((r) => typeof r.label === "string" && r.totalChars > 0));
});
