import test from "node:test";
import assert from "node:assert/strict";
import { createRuntimeRegistry, type RuntimeModule } from "../src/app/module.ts";
import type { FishOptions } from "../src/harness.ts";

test("register 拒绝重名模块，get 按名查询", () => {
  const registry = createRuntimeRegistry();
  const modA: RuntimeModule = { name: "slang" };
  registry.register(modA);
  assert.equal(registry.get("slang"), modA);
  assert.equal(registry.get("missing"), undefined);
  assert.throws(() => registry.register({ name: "slang" }), /slang/);
});

test("collectFishOptions 合并多模块字段，并在 key 冲突时抛错", () => {
  const registry = createRuntimeRegistry();
  registry.register({
    name: "m1",
    fishOptions: () => ({ slangEnabled: () => true }),
  });
  registry.register({
    name: "m2",
    fishOptions: () => ({
      newsPrepare: async () => ({ status: "prepared" as const }),
    }),
  });

  const base = { dbPath: ":memory:" } as unknown as FishOptions;
  const merged = registry.collectFishOptions(base);
  assert.equal(merged.dbPath, ":memory:");
  assert.equal(typeof merged.slangEnabled, "function");
  assert.equal(typeof merged.newsPrepare, "function");

  // 与 base 冲突抛错
  const conflictWithBase = createRuntimeRegistry();
  conflictWithBase.register({
    name: "dup-base",
    fishOptions: () => ({ dbPath: "/tmp/other.db" }),
  });
  assert.throws(() => conflictWithBase.collectFishOptions(base), /dbPath/);

  // 模块之间冲突抛错
  const conflictBetweenMods = createRuntimeRegistry();
  conflictBetweenMods.register({
    name: "a",
    fishOptions: () => ({ slangEnabled: () => true }),
  });
  conflictBetweenMods.register({
    name: "b",
    fishOptions: () => ({ slangEnabled: () => false }),
  });
  assert.throws(() => conflictBetweenMods.collectFishOptions(base), /slangEnabled/);
});

test("runEnrichRound 按注册顺序收集非空提示，单模块异常打告警并跳过不中断", async () => {
  const warnings: string[] = [];
  const registry = createRuntimeRegistry((msg) => warnings.push(msg));
  registry.register({
    name: "first",
    enrichRound: () => "hint-1",
  });
  registry.register({
    name: "broken",
    enrichRound: () => {
      throw new Error("db corrupted");
    },
  });
  registry.register({
    name: "empty",
    enrichRound: () => undefined,
  });
  registry.register({
    name: "last",
    enrichRound: async () => "hint-2",
  });

  const hints = await registry.runEnrichRound({
    kind: "burst",
    chatKey: "qq:group:1",
    texts: ["hello"],
  });
  assert.deepEqual(hints, ["hint-1", "hint-2"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /broken/);
  assert.match(warnings[0]!, /db corrupted/);
});

test("startAll 正序、stopAll 逆序，且单模块 stop 抛错不短路其余模块", async () => {
  const order: string[] = [];
  const warnings: string[] = [];
  const registry = createRuntimeRegistry((msg) => warnings.push(msg));

  registry.register({
    name: "first",
    beforeOpenFish: () => { order.push("before:first"); },
    afterOpenFish: () => { order.push("after:first"); },
    onStart: () => { order.push("start:first"); },
    onStop: () => { order.push("stop:first"); },
  });
  registry.register({
    name: "second",
    beforeOpenFish: () => { order.push("before:second"); },
    afterOpenFish: () => { order.push("after:second"); },
    onStart: () => { order.push("start:second"); },
    onStop: () => {
      order.push("stop:second:throw");
      throw new Error("boom");
    },
  });
  registry.register({
    name: "third",
    onStart: () => { order.push("start:third"); },
    onStop: () => { order.push("stop:third"); },
  });

  await registry.runBeforeOpenFish();
  await registry.runAfterOpenFish();
  await registry.startAll();
  await registry.stopAll();

  assert.deepEqual(order, [
    "before:first",
    "before:second",
    "after:first",
    "after:second",
    "start:first",
    "start:second",
    "start:third",
    "stop:third",
    "stop:second:throw",
    "stop:first",
  ]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /second/);
});
