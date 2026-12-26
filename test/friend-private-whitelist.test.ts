import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage, type ToolRegistration } from "@earendil-works/pi-durable";
import { checkPrivateWhitelist, loadFishConfig } from "../src/fish-config.ts";
import { createGate } from "../src/channel/gate.ts";
import { FRIEND_PRIVATE_ALLOWED_TOOL_NAMES, sessionToolChangeFor } from "../src/tools/catalog.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT } from "../src/paths.ts";
import { openFish } from "../src/harness.ts";
import { createCommandHandler } from "../src/commands/index.ts";
import { isHelpCommand } from "../src/commands/help.ts";
import { inspectInitialSessionPrompt } from "../src/fish/prompt-inspect/inspect.ts";
import type { ChannelMessage } from "../src/channel/types.ts";

describe("privateWhitelist 热配置校验", () => {
  it("支持纯数字 QQ 号数组去重，忽略单条非法项，全非法拒绝", () => {
    assert.deepEqual(checkPrivateWhitelist([]), { ok: true, value: [] });
    assert.deepEqual(checkPrivateWhitelist(["994273476", " 965303982 ", "994273476"]), {
      ok: true,
      value: ["994273476", "965303982"],
    });
    const partial = checkPrivateWhitelist(["994273476", "abc", "0123"]);
    assert.equal(partial.ok, true);
    if (partial.ok) {
      assert.deepEqual(partial.value, ["994273476"]);
      assert.equal((partial.problems ?? []).length, 2);
    }
    const bad = checkPrivateWhitelist(["abc", ""]);
    assert.equal(bad.ok, false);
    assert.equal(checkPrivateWhitelist("994273476").ok, false);
  });

  it("loadFishConfig 默认空数组，可热读合法配置", () => {
    const dir = mkdtempSync(join(tmpdir(), "yg-pwl-"));
    try {
      const cfgPath = join(dir, "fish.config.json");
      writeFileSync(cfgPath, JSON.stringify({ privateWhitelist: ["994273476", "965303982"] }), "utf8");
      const loaded = loadFishConfig({ path: cfgPath });
      assert.deepEqual(loaded.problems, []);
      assert.deepEqual(loaded.config.privateWhitelist, ["994273476", "965303982"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gate 动态好友私聊白名单", () => {
  it("动态增删白名单即时生效，绝不提权为主人", async () => {
    const whitelist = new Set<string>(["994273476"]);
    const gate = createGate({
      masters: { qq: "10001" },
      groupsByPlatform: { qq: ["659976571"] },
      isWhitelistedPrivate: (platform, userId) => platform === "qq" && whitelist.has(userId),
    });

    assert.deepEqual(
      await gate.decide({ msg: { chatKey: "qq:private:10001", mentionsBot: false } }),
      { enter: true, reason: "private" },
    );
    assert.deepEqual(
      await gate.decide({ msg: { chatKey: "qq:private:994273476", mentionsBot: false } }),
      { enter: true, reason: "friend_private" },
    );
    assert.deepEqual(
      await gate.decide({ msg: { chatKey: "qq:private:965303982", mentionsBot: false } }),
      { enter: false, reason: "stranger_private" },
    );

    // 运行时热更新：移除 994273476，加入 965303982
    whitelist.delete("994273476");
    whitelist.add("965303982");
    assert.deepEqual(
      await gate.decide({ msg: { chatKey: "qq:private:994273476", mentionsBot: false } }),
      { enter: false, reason: "stranger_private" },
    );
    assert.deepEqual(
      await gate.decide({ msg: { chatKey: "qq:private:965303982", mentionsBot: false } }),
      { enter: true, reason: "friend_private" },
    );
  });
});

describe("sessionToolChangeFor 三态静态隔离", () => {
  it("好友私聊严格只留 9 个基础/理解与聊图工具，静态剔除 config/其它 dispatch_*/job_control/群聊专属", () => {
    const allNames = [
      "say_words", "say_meme", "say_voice", "say_media", "react",
      "look", "video", "recall_messages",
      "dispatch_draw", "dispatch_coding", "dispatch_meme_ingest", "dispatch_research",
      "job_control", "config", "remind", "screenshot_messages",
    ];
    const registered = new Map<string, ToolRegistration>(
      allNames.map((name) => [name, { name } as unknown as ToolRegistration]),
    );

    const friendChange = sessionToolChangeFor(registered, "qq:private:994273476", { isMasterPrivate: false });
    assert.ok(friendChange && !Array.isArray(friendChange) && "remove" in friendChange);
    const removed = new Set(friendChange.remove.map((t) => t.name));
    const kept = allNames.filter((n) => !removed.has(n));
    assert.deepEqual(new Set(kept), FRIEND_PRIVATE_ALLOWED_TOOL_NAMES);
    assert.equal(kept.length, 9);
    assert.equal(removed.has("config"), true);
    assert.equal(removed.has("dispatch_draw"), false);
    assert.equal(removed.has("dispatch_coding"), true);
    assert.equal(removed.has("dispatch_meme_ingest"), true);
    assert.equal(removed.has("job_control"), true);

    const masterChange = sessionToolChangeFor(registered, "qq:private:10001", { isMasterPrivate: true });
    assert.ok(masterChange && !Array.isArray(masterChange) && "remove" in masterChange);
    const masterRemoved = new Set(masterChange.remove.map((t) => t.name));
    assert.equal(masterRemoved.has("config"), false);
    assert.equal(masterRemoved.has("dispatch_draw"), false);
    assert.equal(masterRemoved.has("remind"), true);
  });
});

describe("好友私聊模板与 ops 隔离", () => {
  it("prompt/scenes/private-friend.md 正常加载且不含主人私聊运维措辞", () => {
    const prompts = loadPrompts(PROMPT_ROOT);
    assert.ok(prompts.privateFriendScene && prompts.privateFriendScene.length > 0);
    assert.equal(prompts.privateFriendScene.includes("只有你和主人两个人"), false);
    assert.equal(prompts.privateFriendScene.includes("dispatch_meme_ingest"), false);
    assert.equal(prompts.privateFriendScene.includes("fromInbox"), false);
  });
  it("好友私聊切爱莉希雅/grok 跳过含主人的私聊补丁，且绝不注入 ops", async () => {
    for (const persona of ["爱莉希雅", "grok"] as const) {
      const report = await inspectInitialSessionPrompt({
        kind: "private",
        chatKey: "qq:private:994273476",
        master: "10001",
        persona,
      });
      const sceneText = report.collapsed.sections.find((s) => s.key === "scene")?.text ?? "";
      assert.equal(sceneText.includes("只有你和主人两个人"), false, `${persona} 好友私聊不应出现主人私聊开头`);
      assert.equal(sceneText.includes("和主人独处时"), false, `${persona} 好友私聊不应拼入主人专属补丁`);
      assert.equal(sceneText.includes("主人说啥先怼半句"), false, `${persona} 好友私聊不应拼入 grok 主人补丁`);
      assert.equal(report.collapsed.sections.some((s) => s.key === "ops"), false, `${persona} 好友私聊不应注入 ops`);
    }
  });

  it("无主人部署下（fail-closed）：私聊会话仍严格按好友 8 工具 + private-friend.md 隔离", async () => {
    const report = await inspectInitialSessionPrompt({
      kind: "private",
      chatKey: "qq:private:994273476",
      master: "",
      persona: "gemini",
    });
    const sceneText = report.collapsed.sections.find((s) => s.key === "scene")?.text ?? "";
    assert.equal(sceneText.includes("只有你和主人两个人"), false);
    assert.equal(sceneText.includes("熟人朋友"), true);
    assert.equal(report.collapsed.sections.some((s) => s.key === "ops"), false);
    const toolNames = new Set(report.tools.eager.map((t) => t.name));
    assert.deepEqual(toolNames, FRIEND_PRIVATE_ALLOWED_TOOL_NAMES);
  });
});

describe("/help 与好友私聊 /new /人格 机械命令", () => {
  it("isHelpCommand 识别 /help 与 /帮助", () => {
    assert.equal(isHelpCommand("/help"), true);
    assert.equal(isHelpCommand("/HELP"), true);
    assert.equal(isHelpCommand(" /帮助 "), true);
    assert.equal(isHelpCommand("/help me"), false);
  });

  it("三场景 /help 正确分档，陌生人静默；好友私聊放行 /new 与 /人格，拦截主人运维命令", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yg-friend-cmd-"));
    try {
      const models = createModels({ providers: [fauxProvider({ id: "mock", models: [{ id: "mock" }] })] });
      const fish = await openFish({
        storage: new MemoryStorage(),
        models,
        model: { provider: "mock", modelId: "mock" },
        promptRoot: PROMPT_ROOT,
        mediaRoot: join(dir, "media"),
        workspaceRoot: join(dir, "ws"),
        master: "10001",
      });
      const enqueued: Array<{ convId: unknown; items: string[] }> = [];
      const origEnqueue = fish.enqueue.bind(fish);
      fish.enqueue = async (convId, entry) => {
        enqueued.push({ convId, items: [...entry.items] });
        return origEnqueue(convId, entry);
      };

      const whitelist = new Set(["994273476"]);
      let nowMs = 1_700_000_000_000;
      const helpCooldown = new Map<string, number>();
      const handler = createCommandHandler({
        getFish: () => fish,
        ctx: BACKGROUND_CONTEXT,
        master: "10001",
        drawGroups: new Set(["659976571"]),
        screenshotGroups: new Set(["659976571"]),
        ehGroups: new Set(),
        avscanGroups: new Set(["659976571"]),
        codingGroups: new Set(["659976571"]),
        helpGroups: new Set(["659976571"]),
        helpCooldown,
        helpCooldownSeconds: 30,
        helpNow: () => nowMs,
        isFriendPrivate: (chatKey) => {
          const id = chatKey.startsWith("qq:private:") ? chatKey.slice("qq:private:".length) : "";
          return whitelist.has(id);
        },
        homeDir: dir,
        mediaRoot: join(dir, "media"),
        conversationFor: (chatKey) => fish.group(chatKey),
        drainLoop: async () => {},
        scrubRecentMessage: () => {},
        getLocalDrawStore: () => ({} as never),
        drawEnabled: () => true,
        drawBackend: () => "anima3.8b",
        comfyUrl: () => undefined,
        localDrawLlmUrl: () => undefined,
        drawRemoteAbort: () => new AbortController(),
        workingTextOf: () => "",
        drawStageTextOf: () => "",
        publicizePendingForApproval: async () => ({ ok: false, reason: "skip" }) as never,
        setLookDisabled: () => {},
        conversationBusy: () => false,
        compactWithGuard: async () => ({ compacted: false, entries: 0, chars: 0 }),
      });

      const mkMsg = (chatKey: string, userId: string, text: string, groupId?: string): ChannelMessage => ({
        platform: "qq",
        chatKey,
        userId,
        nickname: "tester",
        text,
        mentionsBot: Boolean(groupId),
        messageId: String(Math.random()),
        ...(groupId ? { groupId } : {}),
      });

      // 1. 陌生人私聊：/help、/new、/人格 全部静默 null
      assert.equal(await handler(mkMsg("qq:private:888888", "888888", "/help")), null);
      assert.equal(await handler(mkMsg("qq:private:888888", "888888", "/new")), null);
      assert.equal(await handler(mkMsg("qq:private:888888", "888888", "/人格")), null);

      // 2. 非白名单群聊：/help 静默 null
      assert.equal(await handler(mkMsg("qq:group:999999", "994273476", "/help", "999999")), null);

      // 3. 好友白名单私聊：/help 显示好友私聊能力，不含 config / /记忆
      const friendHelp = await handler(mkMsg("qq:private:994273476", "994273476", "/help"));
      assert.ok(friendHelp && friendHelp.includes("好友私聊"));
      assert.equal(friendHelp.includes("/new"), true);
      assert.equal(friendHelp.includes("/人格"), true);
      assert.equal(friendHelp.includes("config"), false);
      assert.equal(friendHelp.includes("/记忆"), false);

      // 4. 好友白名单私聊：/人格 查询、/人格 gemini 切换、/new 重置均放行
      const personasReply = await handler(mkMsg("qq:private:994273476", "994273476", "/人格"));
      assert.ok(personasReply && personasReply.includes("gemini"));
      const switchReply = await handler(mkMsg("qq:private:994273476", "994273476", "/人格 gemini"));
      assert.ok(switchReply && switchReply.includes("gemini"));
      const newReply = await handler(mkMsg("qq:private:994273476", "994273476", "/new"));
      assert.ok(newReply && newReply.includes("清空"));

      // 5. 好友白名单私聊：主人运维命令仍静默 null
      assert.equal(await handler(mkMsg("qq:private:994273476", "994273476", "/压缩")), null);
      assert.equal(await handler(mkMsg("qq:private:994273476", "994273476", "/关看图")), null);
      assert.equal(await handler(mkMsg("qq:private:994273476", "994273476", "/记忆")), null);
      assert.equal(await handler(mkMsg("qq:private:994273476", "994273476", "/coding hi")), null);

      // 6. 主人私聊 /help 含运维能力
      const masterHelp = await handler(mkMsg("qq:private:10001", "10001", "/help"));
      assert.ok(masterHelp && masterHelp.includes("主人私聊") && masterHelp.includes("config"));

      // 7. 白名单群聊 /help：群友不含主人专属，主人附主人专属行；非主人 30 秒冷却内静默，主人豁免
      const groupFriendHelp = await handler(mkMsg("qq:group:659976571", "994273476", "/帮助", "659976571"));
      assert.ok(groupFriendHelp && groupFriendHelp.includes("群聊") && groupFriendHelp.includes("/draw"));
      assert.equal(groupFriendHelp.includes("主人专属"), false);
      // 10 秒后非主人再发 /help 被冷却静默
      nowMs += 10_000;
      assert.equal(await handler(mkMsg("qq:group:659976571", "994273476", "/help", "659976571")), null);
      // 主人不受冷却限制，连发两次均放行
      const groupMasterHelp = await handler(mkMsg("qq:group:659976571", "10001", "/help", "659976571"));
      assert.ok(groupMasterHelp && groupMasterHelp.includes("主人专属"));
      const groupMasterHelp2 = await handler(mkMsg("qq:group:659976571", "10001", "/help", "659976571"));
      assert.ok(groupMasterHelp2 && groupMasterHelp2.includes("主人专属"));
      // 过满 30 秒后非主人恢复可用
      nowMs += 21_000;
      const groupFriendHelpAfter = await handler(mkMsg("qq:group:659976571", "994273476", "/help", "659976571"));
      assert.ok(groupFriendHelpAfter && groupFriendHelpAfter.includes("群聊"));

      assert.ok(enqueued.length >= 6);
      await fish.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
