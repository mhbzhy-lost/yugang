import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { PROMPT_ROOT } from "../src/paths.ts";
import { openFish } from "../src/harness.ts";
import {
  assertNoLiveFishRunning,
  compactAllConversations,
  countPendingCompactEntries,
  parseCompactAllArgs,
} from "../scripts/compact-all.ts";

const ctx = BACKGROUND_CONTEXT;

function makeFauxModels(responses: ReturnType<typeof fauxAssistantMessage>[]) {
  const faux = fauxProvider();
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: faux.provider.id, modelId: faux.models[0]!.id };
  return { faux, models, model };
}

function validProfileJson(summaryLine: string): string {
  return JSON.stringify({
    topics: [],
    open_threads: [],
    unfulfilled: [],
    facts: [summaryLine],
  });
}

test("parseCompactAllArgs: 解析 --dry-run / --force / --best-effort / --only", () => {
  const parsed = parseCompactAllArgs([
    "--dry-run",
    "--force",
    "--best-effort",
    "--only",
    "qq:group:100, qq:private:200",
    "--only=qq:group:300#爱莉",
  ]);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.force, true);
  assert.equal(parsed.bestEffort, true);
  assert.deepEqual(
    [...(parsed.only ?? [])].sort(),
    ["qq:group:100", "qq:group:300#爱莉", "qq:private:200"],
  );
  assert.throws(() => parseCompactAllArgs(["--only"]), /--only/);
});

test("assertNoLiveFishRunning: 活鱼拦截、--force 放行、--dry-run 提示放行", () => {
  // 无活鱼直接通过
  assert.doesNotThrow(() =>
    assertNoLiveFishRunning({
      isContainer: false,
      detectHost: () => [],
      detectContainer: () => [],
    }),
  );

  // 检测到宿主活鱼：默认抛错，提示先停鱼
  assert.throws(
    () =>
      assertNoLiveFishRunning({
        isContainer: false,
        detectHost: () => ["12345 node src/index.ts"],
        detectContainer: () => [],
      }),
    /docker compose stop fish/,
  );

  // 检测到容器活鱼：默认抛错
  assert.throws(
    () =>
      assertNoLiveFishRunning({
        isContainer: false,
        detectHost: () => [],
        detectContainer: () => ["docker: yugang-fish（容器鱼）"],
      }),
    /yugang-fish/,
  );

  // 容器态不调用 detectContainer，但仍查同 PID 命名空间内宿主活鱼
  let containerChecked = false;
  assert.throws(
    () =>
      assertNoLiveFishRunning({
        isContainer: true,
        detectHost: () => ["99 node src/index.ts"],
        detectContainer: () => {
          containerChecked = true;
          return [];
        },
      }),
    /正在运行的鱼进程/,
  );
  assert.equal(containerChecked, false);

  // --force 放行并打印警告
  const warnings: string[] = [];
  assert.doesNotThrow(() =>
    assertNoLiveFishRunning({
      force: true,
      isContainer: false,
      detectHost: () => ["12345 node src/index.ts"],
      detectContainer: () => [],
      warn: (m) => warnings.push(m),
    }),
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /--force/);

  // --dry-run 只读预演放行
  const dryWarnings: string[] = [];
  assert.doesNotThrow(() =>
    assertNoLiveFishRunning({
      dryRun: true,
      isContainer: false,
      detectHost: () => [],
      detectContainer: () => ["docker: yugang-fish（容器鱼）"],
      warn: (m) => dryWarnings.push(m),
    }),
  );
  assert.equal(dryWarnings.length, 1);
  assert.match(dryWarnings[0]!, /--dry-run/);
});

test("compactAllConversations: 活跃群聊/私聊强制换页、空会话/已 reset 跳过、worker:* 跳过、--only 与 --dry-run", async () => {
  const root = mkdtempSync(join(tmpdir(), "yg-compact-all-"));
  const dbPath = join(root, "fish.db");
  const mediaRoot = join(root, "media");
  const workspaceRoot = join(root, "ws");

  try {
    // 1. 预置数据：活跃群聊、活跃私聊、空会话、已 reset 无新内容会话、worker:* 会话
    const seed = makeFauxModels([
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["群里晚上好"] }] })]),
      fauxAssistantMessage("done"),
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["私聊收到"] }] })]),
      fauxAssistantMessage("done"),
      fauxAssistantMessage("worker ok"),
    ]);
    const fish = await openFish({
      storage: await openNodeSqliteStorage(dbPath),
      models: seed.models,
      model: seed.model,
      promptRoot: PROMPT_ROOT,
      mediaRoot,
      workspaceRoot,
      master: "999999",
      emit: () => {},
      react: () => {},
    });

    const activeGroup = await fish.group("qq:group:1001");
    const sub1 = await activeGroup.submit({ type: "input", content: "今天吃火锅吧" }, ctx);
    await sub1.wait(ctx);

    const activePrivate = await fish.group("qq:private:999999");
    const sub2 = await activePrivate.submit({ type: "input", content: "记一下明天开会" }, ctx);
    await sub2.wait(ctx);

    // 空会话（建了映射但从未发消息）
    await fish.group("qq:group:1002");

    // 已 pi.reset 且无新内容会话
    const resetGroup = await fish.group("qq:group:1003");
    await resetGroup.reset("上一页摘要", ctx);

    // worker:* 会话（应被跳过不枚举）
    const workerConv = await fish.group("worker:news:1001");
    await workerConv.submit({ type: "input", content: "worker 消息不应被换页" }, ctx);

    await fish.close();

    // 2. --dry-run 只读预演：不调模型、不写库
    const dryFaux = makeFauxModels([]);
    const drySummary = await compactAllConversations({
      storage: await openNodeSqliteStorage(dbPath),
      models: dryFaux.models,
      model: dryFaux.model,
      promptRoot: PROMPT_ROOT,
      mediaRoot,
      workspaceRoot,
      dryRun: true,
      log: () => {},
    });
    assert.equal(drySummary.total, 4); // worker:* 已跳过
    assert.equal(drySummary.dryRunCount, 2); // 1001 + private
    assert.equal(drySummary.skipped, 2); // 1002(empty) + 1003(已 reset)
    assert.equal(drySummary.compacted, 0);
    assert.equal(drySummary.failed, 0);
    assert.equal(dryFaux.faux.state.callCount, 0);

    // 3. --only 过滤：仅换页 qq:private:999999
    const onlyFaux = makeFauxModels([
      fauxAssistantMessage(validProfileJson("记一下明天开会")),
    ]);
    const onlySummary = await compactAllConversations({
      storage: await openNodeSqliteStorage(dbPath),
      models: onlyFaux.models,
      model: onlyFaux.model,
      promptRoot: PROMPT_ROOT,
      mediaRoot,
      workspaceRoot,
      only: new Set(["qq:private:999999"]),
      log: () => {},
    });
    assert.equal(onlySummary.total, 1);
    assert.equal(onlySummary.compacted, 1);
    assert.equal(onlySummary.results[0]?.key, "qq:private:999999");

    // 4. 全量换页：此时 qq:private:999999 已换页应被跳过，仅 qq:group:1001 被换页
    const fullFaux = makeFauxModels([
      fauxAssistantMessage(validProfileJson("今天吃火锅吧")),
      fauxAssistantMessage(JSON.stringify({ people: [], lore: [], cards: [], expire: [] })),
    ]);
    const fullSummary = await compactAllConversations({
      storage: await openNodeSqliteStorage(dbPath),
      models: fullFaux.models,
      model: fullFaux.model,
      promptRoot: PROMPT_ROOT,
      mediaRoot,
      workspaceRoot,
      log: () => {},
    });
    assert.equal(fullSummary.total, 4);
    assert.equal(fullSummary.compacted, 1);
    assert.equal(fullSummary.skipped, 3);
    assert.equal(fullSummary.failed, 0);
    assert.equal(
      fullSummary.results.find((r) => r.key === "qq:group:1001")?.status,
      "compacted",
    );
    assert.equal(
      fullSummary.results.find((r) => r.key === "qq:private:999999")?.status,
      "skipped",
    );

    // 5. 再次检查所有会话的 pending 条目均为 0
    const verifyFish = await openFish({
      storage: await openNodeSqliteStorage(dbPath),
      models: fullFaux.models,
      model: fullFaux.model,
      promptRoot: PROMPT_ROOT,
      mediaRoot,
      workspaceRoot,
      emit: () => {},
      react: () => {},
    });
    try {
      const conv1001 = await verifyFish.group("qq:group:1001");
      const view1001 = await conv1001.context(ctx);
      assert.equal(countPendingCompactEntries(view1001), 0);
    } finally {
      await verifyFish.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
