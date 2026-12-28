/**
 * 记忆运维内核单测（Task 3）：人物画像清理、纯画像脱敏修复、私有→公有原子晋升。
 *
 * 覆盖 Review Focus #3：纯画像晋升必过 AI 脱敏 + 原子迁移零重复 + 保留原始 at。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { assertPromotionSourceUnchanged, createPublicizeCompleter, parseMemoryCliArgs, selectWarmVectorDocs } from "../scripts/memory.ts";
import { privateMemoryKeyOf } from "../src/memory/scope.ts";
import { openFishDbReadOnly } from "../src/records/fish-db-readonly.ts";
import { MemoryDoc, MemoryPendingDoc, MemoryPrivateDoc } from "../src/store.ts";
import {
  aggregatePendingItems,
  applyPatch,
  clearPersonProfileField,
  deletePersonProfile,
  extractPrivatePromotionPatch,
  fingerprintPatch,
  mergeMemoryStates,
  publicizePatch,
  removePromotedSource,
  splitPendingPatch,
  type MemoryPatch,
  type MemoryState,
} from "../src/memory/index.ts";

function stateOf(partial: Partial<MemoryState>): MemoryState {
  return { version: 1, people: {}, lore: [], cards: [], ...partial };
}

const FACT_AT = 1_700_000_000_000;
const LORE_AT = 1_700_000_100_000;
const CARD_AT = 1_700_000_200_000;

function privateFixture(): MemoryState {
  return stateOf({
    people: {
      "qq:1": {
        subject: "qq:1",
        names: ["群昵称甲"],
        style: "爱在群里发语音",
        catchphrases: ["确实", "绷不住"],
        updatedAt: FACT_AT,
        facts: [
          { id: "f-1", subject: "qq:1", text: "在测试群说过自己养猫", at: FACT_AT, source: "stated", hits: 0 },
          { id: "f-2", subject: "qq:1", text: "已失效的旧事实", at: FACT_AT - 1000, source: "stated", hits: 0, invalidAt: FACT_AT },
        ],
      },
      "qq:2": {
        subject: "qq:2",
        names: ["乙"],
        style: undefined,
        catchphrases: [],
        updatedAt: FACT_AT,
        facts: [],
      },
    },
    lore: [{ id: "l-1", keys: ["猫"], text: "群里的猫叫咪咪", kind: "word", at: LORE_AT, hits: 0 }],
    cards: [
      {
        id: "c-1",
        at: CARD_AT,
        text: "测试群每周五发车",
        importance: 3,
        keys: ["发车"],
        subjects: ["qq:1"],
      },
    ],
  });
}

// ---------------------------------------------------------------- 人物画像清理

test("deletePersonProfile：删整人画像只影响目标，不动他人与 lore/cards", () => {
  const state = privateFixture();
  assert.equal(deletePersonProfile(state, "qq:1"), true);
  assert.equal(state.people["qq:1"], undefined);
  assert.ok(state.people["qq:2"], "他人画像必须保留");
  assert.equal(state.lore.length, 1);
  assert.equal(state.cards.length, 1);
  assert.equal(deletePersonProfile(state, "qq:404"), false, "不存在返回 false");
});

test("clearPersonProfileField：清 style / 按值删与全清 catchphrases 与 names，未命中返回 false", () => {
  const state = privateFixture();
  assert.equal(clearPersonProfileField(state, "qq:1", "style"), true);
  assert.equal(state.people["qq:1"]?.style, undefined);
  assert.equal(clearPersonProfileField(state, "qq:1", "style"), false, "已无 style 再清返回 false");

  assert.equal(clearPersonProfileField(state, "qq:1", "catchphrases", "确实"), true);
  assert.deepEqual(state.people["qq:1"]?.catchphrases, ["绷不住"]);
  assert.equal(clearPersonProfileField(state, "qq:1", "catchphrases", "不存在"), false);

  assert.equal(clearPersonProfileField(state, "qq:1", "names"), true, "不给值 = 全清");
  assert.deepEqual(state.people["qq:1"]?.names, []);

  assert.equal(clearPersonProfileField(state, "qq:404", "style"), false, "画像不存在返回 false");
});

test("clearPersonProfileField：清空后画像为空则整人移除（防占 people 上限）", () => {
  const state = stateOf({
    people: {
      "qq:9": { subject: "qq:9", names: ["丙"], facts: [], catchphrases: [], updatedAt: FACT_AT },
    },
  });
  assert.equal(clearPersonProfileField(state, "qq:9", "names"), true);
  assert.equal(state.people["qq:9"], undefined, "空画像应被清理");
});

// ---------------------------------------------------------------- 纯画像脱敏修复

test("publicizePatch：仅含 names/style/catchphrases 的纯画像 patch 必须走 AI 脱敏（Review Focus #3）", async () => {
  const patch: MemoryPatch = {
    people: [{ subject: "qq:1", names: ["测试群小甲"], style: "在测试群爱发语音", catchphrases: ["测试群专属口癖"] }],
  };
  let called = 0;
  const result = await publicizePatch(patch, {
    template: "{{patch}}",
    complete: async () => {
      called += 1;
      return JSON.stringify({
        people: [{ subject: "qq:1", names: ["小甲"], style: "爱发语音", catchphrases: [], facts: [] }],
        lore: [],
        cards: [],
      });
    },
  });
  assert.equal(called, 1, "纯画像必须调模型脱敏，不得走 cleanProfileOnly 旁路");
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.patch.people?.[0]?.names, ["小甲"]);
  assert.equal(result.patch.people?.[0]?.style, "爱发语音");
  assert.deepEqual(result.patch.people?.[0]?.catchphrases, undefined, "模型清空的字段整项剔除");
});

test("publicizePatch：纯画像脱敏失败 fail-closed 返回 failed", async () => {
  const patch: MemoryPatch = {
    people: [{ subject: "qq:1", names: ["测试群小甲"], style: "在测试群爱发语音", catchphrases: [] }],
  };
  const failed = await publicizePatch(patch, {
    template: "{{patch}}",
    complete: async () => {
      throw new Error("model down");
    },
  });
  assert.equal(failed.status, "failed");
  if (failed.status === "failed") assert.equal(failed.reason, "model_error");
});

// ---------------------------------------------------------------- 提取晋升 patch

test("extractPrivatePromotionPatch：按 id 提取 f-*/l-*/c-* 并保留原始 at；已失效 fact 返回 undefined", () => {
  const priv = privateFixture();

  const fact = extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-1" });
  assert.ok(fact);
  assert.equal(fact.patch.people?.[0]?.subject, "qq:1");
  assert.equal(fact.patch.people?.[0]?.facts?.[0]?.text, "在测试群说过自己养猫");
  assert.equal(fact.patch.people?.[0]?.facts?.[0]?.at, FACT_AT, "必须保留原始 at");
  assert.equal(fact.patch.people?.[0]?.names, undefined, "单条 fact 晋升不带资料字段");

  const lore = extractPrivatePromotionPatch(priv, { kind: "entry", id: "l-1" });
  assert.equal(lore?.patch.lore?.[0]?.at, LORE_AT);

  const card = extractPrivatePromotionPatch(priv, { kind: "entry", id: "c-1" });
  assert.equal(card?.patch.cards?.[0]?.at, CARD_AT);

  assert.equal(extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-2" }), undefined, "已失效 fact 不晋升");
  assert.equal(extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-404" }), undefined);
});

test("extractPrivatePromotionPatch：按 subject 提取完整画像（资料字段 + 有效 facts，保留 at）", () => {
  const priv = privateFixture();
  const person = extractPrivatePromotionPatch(priv, { kind: "person", subject: "qq:1" });
  assert.ok(person);
  const entry = person.patch.people?.[0];
  assert.equal(entry?.subject, "qq:1");
  assert.deepEqual(entry?.names, ["群昵称甲"]);
  assert.equal(entry?.style, "爱在群里发语音");
  assert.deepEqual(entry?.catchphrases, ["确实", "绷不住"]);
  assert.equal(entry?.facts?.length, 1, "只带有效 fact");
  assert.equal(entry?.facts?.[0]?.at, FACT_AT);

  assert.equal(extractPrivatePromotionPatch(priv, { kind: "person", subject: "qq:404" }), undefined);
});

// ---------------------------------------------------------------- 原子迁移

test("原子晋升：脱敏写入公有 + 移除私有源，零重复渲染且保留原 at，重复晋升幂等", async () => {
  const priv = privateFixture();
  const pub = stateOf({});

  const extracted = extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-1" });
  assert.ok(extracted);
  const publicized = await publicizePatch(extracted.patch, {
    template: "{{patch}}",
    complete: async () =>
      JSON.stringify({
        people: [{ subject: "qq:1", facts: ["有个群友说过自己养猫"] }],
        lore: [],
        cards: [],
      }),
  });
  assert.equal(publicized.status, "ok");
  if (publicized.status !== "ok") return;

  const now = 1_800_000_000_000;
  const nextPub = applyPatch(pub, publicized.patch, now);
  assert.equal(removePromotedSource(priv, { kind: "entry", id: "f-1" }), true);

  const pubFact = nextPub.people["qq:1"]?.facts[0];
  assert.equal(pubFact?.text, "有个群友说过自己养猫", "公有层是脱敏后的文本");
  assert.equal(pubFact?.at, FACT_AT, "保留原始入库时间戳");
  assert.equal(pubFact?.fromChat, undefined, "晋升不得把来源会话写进公共层");
  assert.equal(priv.people["qq:1"]?.facts.length, 1, "私有源条目已移除（只剩失效那条）");

  const merged = mergeMemoryStates(nextPub, priv);
  const rendered = merged.people["qq:1"]?.facts.filter((fact) => fact.invalidAt === undefined) ?? [];
  assert.equal(rendered.length, 1, "mergeMemoryStates 只渲染 1 条（零重复）");

  assert.equal(
    extractPrivatePromotionPatch(priv, { kind: "entry", id: "f-1" }),
    undefined,
    "源已移除 → 再次晋升返回 undefined（幂等）",
  );
});

test("原子晋升：画像晋升后私有画像整体移除，合并渲染零重复", async () => {
  const priv = privateFixture();
  const pub = stateOf({});

  const extracted = extractPrivatePromotionPatch(priv, { kind: "person", subject: "qq:1" });
  assert.ok(extracted);
  const publicized = await publicizePatch(extracted.patch, {
    template: "{{patch}}",
    complete: async () =>
      JSON.stringify({
        people: [
          {
            subject: "qq:1",
            names: ["小甲"],
            style: "爱发语音",
            catchphrases: ["确实"],
            facts: ["有个群友说过自己养猫"],
          },
        ],
        lore: [],
        cards: [],
      }),
  });
  assert.equal(publicized.status, "ok");
  if (publicized.status !== "ok") return;

  const nextPub = applyPatch(pub, publicized.patch, 1_800_000_000_000);
  assert.equal(removePromotedSource(priv, { kind: "person", subject: "qq:1" }), true);
  assert.equal(priv.people["qq:1"], undefined);

  const merged = mergeMemoryStates(nextPub, priv);
  const facts = merged.people["qq:1"]?.facts.filter((fact) => fact.invalidAt === undefined) ?? [];
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.at, FACT_AT);
  assert.deepEqual(merged.people["qq:1"]?.names, ["小甲"]);
});

// ---------------------------------------------------------------- Task 4：CLI 参数矩阵

const exec = promisify(execFile);
const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MEMORY_SCRIPT = join(ROOT, "scripts", "memory.ts");

test("parseMemoryCliArgs：只读视图与写库模式合法组合（Review Focus #4）", () => {
  const profiles = parseMemoryCliArgs(["--profiles", "--persona", "gemini", "--chat", "qq:group:1"]);
  assert.equal(profiles.mode, "profiles");
  assert.equal(profiles.persona, "gemini");
  assert.equal(profiles.chat, "qq:group:1");

  const memories = parseMemoryCliArgs(["--memories", "--json"]);
  assert.equal(memories.mode, "memories");
  assert.equal(memories.json, true);

  assert.equal(parseMemoryCliArgs(["--pending"]).mode, "pending");

  const report = parseMemoryCliArgs(["--report", "--days", "3"]);
  assert.equal(report.mode, "report");
  assert.equal(report.days, 3);

  assert.equal(parseMemoryCliArgs(["--warm-vectors"]).mode, "warm-vectors");

  const delPriv = parseMemoryCliArgs(["--delete-person", "qq:1", "--persona", "gemini", "--chat", "qq:group:1"]);
  assert.equal(delPriv.mode, "delete-person");
  assert.equal(delPriv.subject, "qq:1");
  assert.equal(delPriv.chat, "qq:group:1");
  assert.equal(delPriv.public, false);

  const delPub = parseMemoryCliArgs(["--delete-person", "qq:1", "--persona", "gemini", "--public"]);
  assert.equal(delPub.mode, "delete-person");
  assert.equal(delPub.public, true);

  const clear = parseMemoryCliArgs(["--clear-profile", "qq:1", "style", "--persona", "gemini", "--chat", "qq:group:1"]);
  assert.equal(clear.mode, "clear-profile");
  assert.equal(clear.field, "style");
  assert.equal(clear.value, undefined);

  const clearValue = parseMemoryCliArgs([
    "--clear-profile",
    "qq:1",
    "catchphrases",
    "确实",
    "--persona",
    "gemini",
    "--public",
  ]);
  assert.equal(clearValue.field, "catchphrases");
  assert.equal(clearValue.value, "确实");

  const promote = parseMemoryCliArgs(["--promote", "f-1"]);
  assert.equal(promote.mode, "promote");
  assert.equal(promote.id, "f-1");

  const promotePerson = parseMemoryCliArgs(["--promote-person", "qq:1", "--persona", "gemini", "--chat", "qq:group:1"]);
  assert.equal(promotePerson.mode, "promote-person");
  assert.equal(promotePerson.subject, "qq:1");

  assert.equal(parseMemoryCliArgs(["--delete", "l-1"]).mode, "delete");
  const approve = parseMemoryCliArgs(["--approve", "p-1", "公共"]);
  assert.equal(approve.mode, "approve");
  assert.equal(approve.track, "公共");
  assert.equal(parseMemoryCliArgs(["--reject", "全部"]).mode, "reject");
});

test("parseMemoryCliArgs：非法组合 fail-closed 抛错（Review Focus #4）", () => {
  assert.throws(() => parseMemoryCliArgs(["--delete-person", "qq:1", "--chat", "qq:group:1"]), /--persona/);
  assert.throws(() => parseMemoryCliArgs(["--delete-person", "qq:1", "--persona", "gemini"]), /--chat/);
  assert.throws(
    () => parseMemoryCliArgs(["--delete-person", "qq:1", "--persona", "gemini", "--chat", "qq:group:1", "--public"]),
    /--public/,
  );
  assert.throws(
    () => parseMemoryCliArgs(["--clear-profile", "qq:1", "nickname", "--persona", "gemini", "--public"]),
    /style/,
  );
  assert.throws(() => parseMemoryCliArgs(["--promote-person", "qq:1", "--persona", "gemini"]), /--chat/);
  assert.throws(() => parseMemoryCliArgs(["--promote-person", "qq:1", "--persona", "gemini", "--public"]), /--chat/);
  assert.throws(() => parseMemoryCliArgs(["--delete", "f-1", "--profiles"]), /--profiles/);
  assert.throws(() => parseMemoryCliArgs(["--promote", "f-1", "--memories"]), /--memories/);
  assert.throws(() => parseMemoryCliArgs(["--delete", "f-1", "--report"]), /--report/);
  assert.throws(() => parseMemoryCliArgs(["--profiles", "--memories"]), /一次只能/);
  assert.throws(() => parseMemoryCliArgs(["--days", "3"]), /--report/);
  assert.throws(() => parseMemoryCliArgs(["--profiles", "--force"]), /--force/);
  assert.throws(() => parseMemoryCliArgs(["--delete"]), /--delete/);
  assert.throws(() => parseMemoryCliArgs(["--nope"]), /--nope/);
});

// ---------------------------------------------------------------- Task 4：临时 fish.db 端到端

test("CLI 端到端：只读巡检 + 精准删除画像/字段 + 待审清理（Review Focus #5）", async () => {
  const home = mkdtempSync(join(tmpdir(), "yg-memops-"));
  const dbPath = join(home, "fish.db");
  const persona = "gemini";
  const chatA = "qq:group:1";
  const chatB = "qq:group:2";
  const privA = privateMemoryKeyOf(persona, chatA);
  const privB = privateMemoryKeyOf(persona, chatB);
  const personA = {
    subject: "qq:1",
    names: ["群昵称甲"],
    style: "爱发语音",
    catchphrases: ["确实"],
    updatedAt: FACT_AT,
    facts: [{ id: "f-1", subject: "qq:1", text: "在测试群说过自己养猫", at: FACT_AT, source: "stated" as const, hits: 0 }],
  };
  const personB = {
    subject: "qq:1",
    names: ["另一个群的甲"],
    catchphrases: [],
    updatedAt: FACT_AT,
    facts: [],
  };
  const pubPerson = {
    subject: "qq:2",
    names: ["乙"],
    style: "话多",
    catchphrases: ["确实"],
    updatedAt: FACT_AT,
    facts: [],
  };

  const seed = createSession(await openNodeSqliteStorage(dbPath));
  await seed.commit(async (tx) => {
    const pub = await tx.doc(MemoryDoc, persona, persona);
    pub.people = { "qq:2": { ...pubPerson } };
    const a = await tx.doc(MemoryPrivateDoc, privA, privA);
    a.people = { "qq:1": { ...personA, facts: [...personA.facts] } };
    a.lore = [{ id: "l-1", keys: ["猫"], text: "群里的猫叫咪咪", kind: "word", at: LORE_AT, hits: 0 }];
    const b = await tx.doc(MemoryPrivateDoc, privB, privB);
    b.people = { "qq:1": { ...personB } };
    const pending = await tx.doc(MemoryPendingDoc, persona, persona);
    const patch: MemoryPatch = { people: [{ subject: "qq:1", facts: [{ text: "待审事实", source: "stated" }] }] };
    const items = splitPendingPatch("p-1", patch);
    pending.entries.push({ id: "p-1", patch: aggregatePendingItems(items), items, originChatKey: chatA, at: 1 });
  }, ctx);
  await seed.close(ctx);

  const env = { ...process.env, YUGANG_HOME: home };

  const profiles = await exec(process.execPath, [MEMORY_SCRIPT, "--profiles", "--persona", persona, "--chat", chatA, "--json"], { cwd: ROOT, env });
  const profileDocs = JSON.parse(profiles.stdout) as { layer: string; key: string; people: { subject: string }[] }[];
  assert.deepEqual(profileDocs.map((doc) => doc.key).sort(), [persona, privA].sort());
  assert.ok(profileDocs.some((doc) => doc.people.some((person) => person.subject === "qq:1")));

  const memories = await exec(process.execPath, [MEMORY_SCRIPT, "--memories", "--persona", persona, "--json"], { cwd: ROOT, env });
  const memoryDocs = JSON.parse(memories.stdout) as { key: string; lore: { id: string }[] }[];
  assert.deepEqual(memoryDocs.map((doc) => doc.key).sort(), [persona, privA, privB].sort());
  assert.ok(memoryDocs.some((doc) => doc.lore.some((item) => item.id === "l-1")));

  const pending = await exec(process.execPath, [MEMORY_SCRIPT, "--pending", "--json"], { cwd: ROOT, env });
  assert.match(pending.stdout, /p-1/);

  // 写库：临时库与宿主活鱼物理隔离，显式 --force 跳过宿主进程护栏
  const deleted = await exec(process.execPath, [MEMORY_SCRIPT, "--delete-person", "qq:1", "--persona", persona, "--chat", chatA, "--force"], { cwd: ROOT, env });
  assert.match(deleted.stdout, /qq:1/);
  assert.match(deleted.stdout, new RegExp(privA));

  const cleared = await exec(process.execPath, [MEMORY_SCRIPT, "--clear-profile", "qq:2", "style", "--persona", persona, "--public", "--force"], { cwd: ROOT, env });
  assert.match(cleared.stdout, /qq:2/);

  const rejected = await exec(process.execPath, [MEMORY_SCRIPT, "--reject", "全部", "--force"], { cwd: ROOT, env });
  assert.match(rejected.stdout, /已拒绝/);

  const verify = createSession(await openNodeSqliteStorage(dbPath));
  try {
    const a = await verify.snapshot(MemoryPrivateDoc, privA, ctx);
    assert.equal(a?.people["qq:1"], undefined, "目标私有 doc 的画像已删除");
    assert.equal(a?.lore.length, 1, "同 doc 的 lore 不得误伤");
    const b = await verify.snapshot(MemoryPrivateDoc, privB, ctx);
    assert.ok(b?.people["qq:1"], "其他私有 doc 零误伤");
    const pub = await verify.snapshot(MemoryDoc, persona, ctx);
    assert.equal(pub?.people["qq:2"]?.style, undefined, "公有层 style 已清");
    assert.deepEqual(pub?.people["qq:2"]?.names, ["乙"], "公有层其他字段零误伤");
    const pend = await verify.snapshot(MemoryPendingDoc, persona, ctx);
    assert.equal(pend?.entries.length, 0, "待审已清空");
  } finally {
    await verify.close(ctx);
  }
});

// ---------------------------------------------------------------- 阶段③审查回归

/** 事务 doc / 快照的窄封装：pi-durable 的 JSON 宽类型在 strict 下噪声大，这里统一收敛成 MemoryState。 */
interface NarrowTx {
  doc: (token: unknown, key: string, init: string) => Promise<unknown>;
}
interface NarrowSession {
  snapshot: (token: unknown, key: string, context: unknown) => Promise<unknown>;
}
async function docStateOf(tx: unknown, token: unknown, key: string): Promise<MemoryState> {
  return (await (tx as NarrowTx).doc(token, key, key)) as MemoryState;
}
async function snapshotStateOf(session: unknown, token: unknown, key: string): Promise<MemoryState | undefined> {
  return (await (session as NarrowSession).snapshot(token, key, ctx)) as MemoryState | undefined;
}

test("extractPrivatePromotionPatch：全部 fact 已失效且无资料字段的人物不晋升为空壳公有画像", () => {
  const priv = stateOf({
    people: {
      "qq:7": {
        subject: "qq:7",
        names: [],
        style: undefined,
        catchphrases: [],
        updatedAt: FACT_AT,
        facts: [
          { id: "f-7", subject: "qq:7", text: "已失效的旧事实", at: FACT_AT, source: "stated", hits: 0, invalidAt: FACT_AT },
        ],
      },
    },
  });
  assert.equal(extractPrivatePromotionPatch(priv, { kind: "person", subject: "qq:7" }), undefined);
  assert.ok(priv.people["qq:7"], "私有历史不得被删除");
});

test("createPublicizeCompleter：把总超时 signal 透传给 streamSimple 第三参数", async () => {
  const seen: unknown[] = [];
  const completer = createPublicizeCompleter({
    load: () => ({ providerId: "p", modelId: "m" }) as never,
    create: () =>
      ({
        getModel: () => ({ id: "m", provider: "p" }),
        streamSimple: (_model: unknown, _context: unknown, opts?: { signal?: AbortSignal }) => {
          seen.push(opts);
          return { result: async () => ({ content: [{ type: "text", text: "ok" }] }) };
        },
      }) as never,
  });
  const controller = new AbortController();
  assert.equal(await completer("prompt", controller.signal), "ok");
  assert.equal((seen[0] as { signal?: AbortSignal }).signal, controller.signal, "signal 必须透传");
  assert.equal(await completer("prompt"), "ok");
  assert.equal(seen[1], undefined, "无信号时不传第三参数");
});

test("晋升 TOCTOU：脱敏期间私有源变化 → 事务内指纹校验失败整笔回滚（公有零写入、私有新内容完整保留）", async () => {
  const home = mkdtempSync(join(tmpdir(), "yg-memops-toctou-"));
  const dbPath = join(home, "fish.db");
  const persona = "gemini";
  const chat = "qq:group:1";
  const privKey = privateMemoryKeyOf(persona, chat);
  const selector = { kind: "person" as const, subject: "qq:1" };

  const before = privateFixture();
  const promotion = extractPrivatePromotionPatch(before, selector);
  assert.ok(promotion);
  const expectedFingerprint = fingerprintPatch(promotion.patch);

  const seed = createSession(await openNodeSqliteStorage(dbPath));
  await seed.commit(async (tx) => {
    const priv = await docStateOf(tx, MemoryPrivateDoc, privKey);
    priv.people = JSON.parse(JSON.stringify(before.people)) as MemoryState["people"];
    const pub = await docStateOf(tx, MemoryDoc, persona);
    pub.people = {};
  }, ctx);
  await seed.close(ctx);

  const publicized = await publicizePatch(promotion.patch, {
    template: "{{patch}}",
    complete: async () =>
      JSON.stringify({
        people: [
          {
            subject: "qq:1",
            names: ["小甲"],
            style: "爱发语音",
            catchphrases: ["确实"],
            facts: ["有个群友说过自己养猫"],
          },
        ],
        lore: [],
        cards: [],
      }),
  });
  assert.equal(publicized.status, "ok");
  if (publicized.status !== "ok") return;

  // 脱敏期间另一进程改了同一人物：names / style 改写 + 新增一条 fact
  const writer = createSession(await openNodeSqliteStorage(dbPath));
  await writer.commit(async (tx) => {
    const priv = await docStateOf(tx, MemoryPrivateDoc, privKey);
    const person = priv.people["qq:1"];
    assert.ok(person);
    person.names = ["脱敏期间新昵称"];
    person.style = "脱敏期间新风格";
    person.facts.push({
      id: "f-3",
      subject: "qq:1",
      text: "脱敏期间新增的事实",
      at: FACT_AT + 1,
      source: "stated",
      hits: 0,
    });
  }, ctx);
  await writer.close(ctx);

  const session = createSession(await openNodeSqliteStorage(dbPath));
  try {
    await assert.rejects(
      session.commit(async (tx) => {
        const privDoc = await docStateOf(tx, MemoryPrivateDoc, privKey);
        assertPromotionSourceUnchanged(privDoc, selector, expectedFingerprint);
        const pubDoc = await docStateOf(tx, MemoryDoc, persona);
        const next = applyPatch(pubDoc, publicized.patch, 1_800_000_000_000);
        pubDoc.people = next.people;
        pubDoc.lore = next.lore;
        pubDoc.cards = next.cards;
        removePromotedSource(privDoc, selector);
      }, ctx),
      /source_changed/,
    );
  } finally {
    await session.close(ctx);
  }

  const verify = createSession(await openNodeSqliteStorage(dbPath));
  try {
    const pubAfter = await snapshotStateOf(verify, MemoryDoc, persona);
    assert.deepEqual(pubAfter?.people ?? {}, {}, "公有层零写入（不得写过期脱敏文本）");
    const privAfter = await snapshotStateOf(verify, MemoryPrivateDoc, privKey);
    assert.deepEqual(privAfter?.people["qq:1"]?.names, ["脱敏期间新昵称"], "脱敏期间的私有更新完整保留");
    assert.equal(privAfter?.people["qq:1"]?.style, "脱敏期间新风格");
    assert.equal(privAfter?.people["qq:1"]?.facts.length, 3, "脱敏期间新增的 fact 不得被删");
  } finally {
    await verify.close(ctx);
  }
});

test("--warm-vectors 尊重 --chat 作用域：只预热该群的私有库", async () => {
  const home = mkdtempSync(join(tmpdir(), "yg-memops-warm-"));
  const dbPath = join(home, "fish.db");
  const persona = "gemini";
  const chatA = "qq:group:1";
  const chatB = "qq:group:2";
  const privA = privateMemoryKeyOf(persona, chatA);
  const privB = privateMemoryKeyOf(persona, chatB);

  const seed = createSession(await openNodeSqliteStorage(dbPath));
  await seed.commit(async (tx) => {
    const pub = await docStateOf(tx, MemoryDoc, persona);
    pub.people = {};
    const a = await docStateOf(tx, MemoryPrivateDoc, privA);
    a.people = {};
    const b = await docStateOf(tx, MemoryPrivateDoc, privB);
    b.people = {};
  }, ctx);
  await seed.close(ctx);

  const db = openFishDbReadOnly(dbPath);
  try {
    const scoped = selectWarmVectorDocs(db, parseMemoryCliArgs(["--warm-vectors", "--persona", persona, "--chat", chatA]));
    assert.deepEqual(scoped.map((doc) => doc.key).sort(), [persona, privA].sort(), "带 --chat 不得预热其他群私有库");
    const all = selectWarmVectorDocs(db, parseMemoryCliArgs(["--warm-vectors", "--persona", persona]));
    assert.deepEqual(all.map((doc) => doc.key).sort(), [persona, privA, privB].sort(), "不带 --chat 时保持全量");
  } finally {
    db.close();
  }
});
