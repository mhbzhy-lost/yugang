/**
 * 入口壳子停机语义与出站记账隔离：
 *  - app.stop()（F-75ba7d459af4）：任一退出钩子抛错不得短路后续钩子——drainOnStop / closeAdapters /
 *    closeFish 都必须跑到；全部执行完再聚合抛出 AggregateError，started 状态照常复位；
 *  - emit（F-3b338c4764fb）：消息真的发出去之后 sentStore.mark 落盘抛错绝不能向 drain 抛出——
 *    否则 drain 会把这条已送达的消息当成「发送状态不确定」，队首堵满 30s 后被误记为丢弃中断发送。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app/app.ts";
import { createEmit } from "../src/app/emit.ts";
import { runGracefulShutdown } from "../src/app/shutdown.ts";

test("SIGTERM 停机（F-9606eb455300）：stop() 抛 AggregateError 时逐条落错误日志并以退出码 1 退出；正常 stop() 退出码 0 且无错误日志", async () => {
  const exitCodes: number[] = [];
  const logs: string[] = [];
  const hooks = {
    exit: (code: number) => {
      exitCodes.push(code);
    },
    logError: (...args: unknown[]) => {
      logs.push(args.map((item) => (item instanceof Error ? item.message : String(item))).join(" | "));
    },
  };
  const boom = new Error("closeFish 失败");

  // app.stop() 聚合抛出的 AggregateError：绝不能像旧实现那样空 catch 后仍 exit(0)
  const failed = await runGracefulShutdown(async () => {
    throw new AggregateError([boom, "plain-string"], "全部停机钩子已执行");
  }, hooks);
  assert.equal(failed, 1, "停机钩子失败必须以非零码退出");
  assert.deepEqual(exitCodes, [1]);
  assert.equal(logs.length, 1, "必须落一条错误日志，而不是静默吞掉");
  assert.match(logs[0]!, /\[鱼缸\] 停机钩子失败/);
  assert.match(logs[0]!, /closeFish 失败/, "聚合里的每个错误都要出现在日志里");
  assert.match(logs[0]!, /plain-string/, "非 Error 值同样要落日志");

  // 单个非聚合错误也走同一条出口：退出码 1 + 落日志
  const single = await runGracefulShutdown(async () => {
    throw boom;
  }, hooks);
  assert.equal(single, 1);
  assert.equal(logs.length, 2);
  assert.match(logs[1]!, /closeFish 失败/);

  // 正常停机：退出码 0、不落错误日志
  let stopped = 0;
  const ok = await runGracefulShutdown(async () => {
    stopped += 1;
  }, hooks);
  assert.equal(ok, 0);
  assert.equal(stopped, 1, "stop() 必须真的被调用");
  assert.deepEqual(exitCodes, [1, 1, 0]);
  assert.equal(logs.length, 2, "正常停机不得落错误日志");
});

test("app.stop()：首个执行的退出钩子抛错时后续钩子仍全部执行，全部跑完后聚合抛出 AggregateError", async () => {
  const app = createApp<void, void>();
  const order: string[] = [];
  const boom = new Error("closeFish 失败");
  app.onStart(() => {
    order.push("start");
  });
  app.onStop(async () => {
    order.push("A");
  });
  app.onStop(async () => {
    order.push("B");
  });
  app.onStop(async () => {
    order.push("C");
    throw boom;
  });
  await app.start();

  await assert.rejects(
    () => app.stop(),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError, "必须聚合抛出，而不是首个错误直接短路");
      assert.deepEqual(error.errors, [boom], "聚合错误包含全部失败钩子的原始错误");
      assert.match(error.message, /closeFish 失败/, "消息里带失败原因，便于停机日志定位");
      return true;
    },
  );
  // 逆序执行：C 先跑并抛错，B、A 仍必须执行（一个钩子失败不能连坐后面的冲刷 / 关库）
  assert.deepEqual(order, ["start", "C", "B", "A"]);

  // 停机已完成：再次 stop() 是空操作，钩子不重复执行
  await app.stop();
  assert.deepEqual(order, ["start", "C", "B", "A"]);
});

test("app.stop()：多个钩子抛错时全部收集（含非 Error 值）；没有钩子失败时静默完成", async () => {
  const app = createApp<void, void>();
  app.onStop(() => {
    throw new Error("e1");
  });
  app.onStop(() => Promise.reject("plain-string"));
  app.onStop(() => {
    throw new Error("e3");
  });
  await app.start();
  await assert.rejects(
    () => app.stop(),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 3, "三个失败钩子一个不漏");
      assert.equal((error.errors[2] as Error).message, "e1", "按执行顺序（逆序）收集");
      assert.equal(error.errors[1], "plain-string");
      assert.equal((error.errors[0] as Error).message, "e3");
      return true;
    },
  );

  const clean = createApp<void, void>();
  let ran = 0;
  clean.onStop(() => {
    ran += 1;
  });
  await clean.start();
  await clean.stop();
  assert.equal(ran, 1);
  await assert.doesNotReject(() => clean.stop(), "未 start 时 stop 为空操作");
  assert.equal(ran, 1);
});

test("emit：发送成功后 sentStore.mark 抛错只告警，不向 drain 抛出、不影响 sentIds 与 chatlog 落盘", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-emit-"));
  const sentTexts: string[][] = [];
  const appended: unknown[] = [];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const emit = createEmit({
      sentStore: {
        has: () => false,
        mark: () => {
          throw new Error("EACCES: permission denied");
        },
        get size() {
          return 0;
        },
      },
      chatKeys: new Map([["1", "qq:group:9"]]),
      registry: {
        forChatKey: () => ({
          platform: "qq",
          capabilities: { voice: false },
          sendText: async (_chatKey: string, items: string[]) => {
            sentTexts.push(items);
            return ["id-1"];
          },
          sendImage: async () => "img-1",
        }),
      } as never,
      mediaRoot,
      chatlog: {
        append: (entry: unknown) => {
          appended.push(entry);
        },
      } as never,
    });

    const ids = await emit("1" as never, { items: ["已送达"], at: 1, key: "k1", quote: false } as never);
    assert.deepEqual(ids, ["id-1"], "发送成功的 sentIds 必须原样返回给 drain");
    assert.deepEqual(sentTexts, [["已送达"]]);
    assert.equal(appended.length, 1, "chatlog 原话簿照常落盘");
    assert.equal(warnings.length, 1, "记账失败必须告警（而不是静默吞掉）");
    assert.match(warnings[0]!, /k1/);
    assert.match(warnings[0]!, /EACCES/);
  } finally {
    console.warn = originalWarn;
  }
});
