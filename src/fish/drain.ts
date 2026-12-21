/**
 * installDrain：outbox 两阶段发送（2026-11-05 从 harness.ts 拆出）。
 *
 * 发送语义不变：队首卡在 sending 就不动、过期条丢弃、绝不重试/跳过队首。
 */
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { ChatsDoc, OutboxDoc, type OutboxRecord } from "../store.ts";
import type { FishBase } from "./base.ts";

export interface DrainParts {
  drainConversation(conversationId: ConversationId): Promise<number>;
  drain(extra?: readonly ConversationId[]): Promise<number>;
}

export function installDrain(state: FishBase & { harness: Harness }): DrainParts {
  const { harness, options, ctx, now } = state;

  /** 队首停在 sending 多久算「发送已中断」的基础窗口：超过 30 秒就丢弃，避免单次协议端超时把整个会话堵住 10 分钟。
 *  带出站配速 / 多板块固定间隔的队首按 stuckMsOf 放宽。 */
  const STUCK_SENDING_MS = 30_000;
  /** 新鲜 sending 队首的补冲定时器（按会话去重）：到期后再冲一次，让卡在队首后面的消息不至于等到 600s 过期。 */
  const stuckTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; delayMs: number }>();

  /** sending 队首的中断判定窗口：多板块播报的等待窗口随之下挪进发送段（标 sending 之后才开始等首条全局配速 + 板块间跨度），
 *  固定 30 秒会把一条本该慢发的播报在正常发送途中误当中断丢弃（丢的是队首，后面的消息也会跟着提前）。
 *  取「基础窗口」与「首条全局配速 + 板块间跨度 + 15s 余量」的较大者。 */
  function stuckMsOf(head: Pick<OutboxRecord, "items" | "itemIntervalMs">): number {
    const rawPacing = options.sendPacingSeconds?.() ?? 0;
    const firstPacingMs = Number.isFinite(rawPacing) && rawPacing > 0 ? rawPacing * 1000 : 0;
    const interval = head.itemIntervalMs;
    const extraSpanMs =
      typeof interval === "number" && Number.isFinite(interval) && interval > 0 && head.items.length > 1 ? interval * (head.items.length - 1) : 0;
    return Math.max(STUCK_SENDING_MS, firstPacingMs + extraSpanMs + 15_000);
  }

  /** 调度一次去重补冲（2026-12-17 全仓审查 F-574c046aa063）：部署重启撞上「刚标 sending」的消息时，
   *  队首在 STUCK_SENDING_MS 内一直被当作发送中而原地返回，安静群再没有任何 drain 来复查，排在后面的
   *  queued 消息就只能等 600s 过期被丢。到期后 drain 会把该队首按「中断的发送」丢弃（仍不重发）并继续冲后面的。 */
  function scheduleStuckRedrain(conversationId: ConversationId, delayMs: number): void {
    const key = String(conversationId);
    const delay = Math.max(0, delayMs);
    const existing = stuckTimers.get(key);
    // 去重：同一会话只留一个补冲定时器，且保留最早到期的那个（队首可能比上次判定时更接近 STUCK_SENDING_MS）
    if (existing && existing.delayMs <= delay) return;
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      stuckTimers.delete(key);
      drainOne(conversationId).catch((error: unknown) => {
        console.error(`[鱼缸] 补冲刷 ${key} 异常:`, error instanceof Error ? error.message : error);
      });
    }, delay);
    timer.unref?.();
    stuckTimers.set(key, { timer, delayMs: delay });
  }

  async function drainConversation(conversationId: ConversationId): Promise<number> {
    let sent = 0;
    for (;;) {
      const box = await harness.snapshot(OutboxDoc, conversationId, ctx);
      const head = box?.queue[0];
      if (!head) return sent;
      // 中断的发送自愈（2026-11-05 线上事故）：标 sending 之后进程被杀（部署重启）会把这条
      // 永远留在队首——原语义「不重发、也绝不跳过」等于把这个会话永久静音（搬史群从 17:12
      // 起再没发出任何消息，连 /压缩 的回执都卡在队里 40 分钟）。超过 STUCK_SENDING_MS 就
      // 当作已失效丢弃：仍不重发（不赌重复），只是不再堵住后面的消息。
      if (head.status === "sending") {
        const age = now() - head.at;
        const stuckMs = stuckMsOf(head);
        if (age <= stuckMs) {
          scheduleStuckRedrain(conversationId, stuckMs - age + 100);
          return sent;
        }
        await harness.commit(async (tx) => {
          const doc = await tx.doc(OutboxDoc, conversationId);
          const index = doc.queue.findIndex((item) => item.key === head.key);
          if (index >= 0) doc.queue.splice(index, 1);
        }, ctx);
        console.log(`[鱼缸] 丢弃中断的发送 ${Math.round(age / 1000)}s`);
        continue;
      }

      // 陈年消息不补：超过 10 分钟的排队消息直接丢弃。原先设 2 分钟，
      // 但模型慢时（比如走订阅的 codex 一轮 30–90 秒）消息会在队列里等到过期，
      // 表现就是「鱼想回了，但回复被当成过期丢了」。10 分钟足够覆盖正常慢轮。
      if (now() - head.at > 600_000) {
        await harness.commit(async (tx) => {
          const doc = await tx.doc(OutboxDoc, conversationId);
          const index = doc.queue.findIndex((item) => item.key === head.key);
          if (index >= 0) doc.queue.splice(index, 1);
        }, ctx);
        console.log(`[鱼缸] 丢弃过期消息（${Math.round((now() - head.at) / 1000)}s 前）`);
        continue;
      }

      // 出站配速已下沉到 onebot 实际发送层（每条物理消息发送前按会话等待，见 src/qq/onebot.ts
      // 的 #pacedSend）：条目级等待只隔开 outbox 条目，挡不住一条 payload 拆出的多条物理消息。
      // 等待窗口随之下挪进发送段（标 sending 之后）：等待中进程退出，这条消息停在 sending
      // 不重发（宁少勿答）——两阶段语义不变，崩溃窗口从「等待中」变成「等待+发送中」。

      // 先标 sending 再发：崩在这中间的消息状态是"不确定"，重启时不重发（宁可少发不重复）
      await harness.commit(async (tx) => {
        const doc = await tx.doc(OutboxDoc, conversationId);
        const record = doc.queue.find((item) => item.key === head.key);
        if (record) record.status = "sending";
      }, ctx);

      try {
        await options.emit(conversationId, {
          items: head.items,
          ...(head.media === undefined ? {} : { media: head.media }),
          // voice 也要透传：和 quoteId 一样，漏一个字段就等于整条消息丢一半
          ...(head.voice === undefined ? {} : { voice: head.voice }),
          // 文件成品（zip 等）同理：file 与展示名 fileName 漏传一个，群友收到的就是裸路径名或整条丢掉
          ...(head.file === undefined ? {} : { file: head.file }),
          ...(head.fileName === undefined ? {} : { fileName: head.fileName }),
          // 主动 @ 跟 outbox 一起持久化：重启后补发必须还是同一条 @，不能静默降级成裸消息
          ...(head.mentions === undefined ? {} : { mentions: head.mentions }),
          quote: head.quote,
          // 引用绑定全链路贯通：早期漏传这两个字段，靠 lastMessageId 回退掩盖（会错位）；
          // 回退删除后 @ 场景全部裸发——不传，引用的真实修复在这里
          ...(head.quoteId !== undefined ? { quoteId: head.quoteId } : {}),
          ...(head.quoteForce !== undefined ? { quoteForce: head.quoteForce } : {}),
          // 多板块固定间隔随队首透传：漏了就退回逐条配速 + 抖动，3 秒一板块的播报会被拖成十几秒一板块
          ...(head.itemIntervalMs !== undefined ? { itemIntervalMs: head.itemIntervalMs } : {}),
          at: head.at,
          key: head.key,
        });
      } catch (error) {
        // 确定尚未送出（如 OneBot 未连接）：直接丢弃队首，避免重连后卡死 sending 600s
        if ((error as { notSent?: unknown } | null | undefined)?.notSent === true) {
          await harness.commit(async (tx) => {
            const doc = await tx.doc(OutboxDoc, conversationId);
            const index = doc.queue.findIndex((item) => item.key === head.key);
            if (index >= 0) doc.queue.splice(index, 1);
          }, ctx);
          console.error(
            `[鱼缸] ${String(conversationId)} 发送未发出，丢弃队首：` +
              `${error instanceof Error ? error.message : error}`,
          );
          continue;
        }
        // 发送异常 = 不确定状态（sendGroup 可能已发出第一条文本和第一条 @）：保留 sending
        // 供诊断，绝不翻回 queued 重试——重试会把可能已送达的内容再发一遍。停止本会话的
        // 后续 drain（不能跳过队首发后面的记录），其余会话不受影响。
        console.error(
          `[鱼缸] ${String(conversationId)} 发送失败，保留 sending 不重试：` +
            `${error instanceof Error ? error.message : error}`,
        );
        // 同一个坑：队首留在 sending，后面的 queued 消息没人再冲——到期后由补冲定时器丢队首、续发后面的
        scheduleStuckRedrain(conversationId, stuckMsOf(head) - (now() - head.at) + 100);
        return sent;
      }

      // 实际发送成功的记账收尾：配速时钟与末条自言标记都已在 onebot 层逐条处理
      // （#pacedSend 记钟 + onSent 逐条回调），drain 只负责摘除队列条目。
      await harness.commit(async (tx) => {
        const doc = await tx.doc(OutboxDoc, conversationId);
        const index = doc.queue.findIndex((item) => item.key === head.key);
        if (index >= 0) doc.queue.splice(index, 1);
      }, ctx);
      sent++;
    }
  }

  const redrain = new Set<string>();

  async function drainOne(conversationId: ConversationId): Promise<number> {
    const key = String(conversationId);
    if (state.sending.has(key)) {
      // 正在发送中时收到新 drain 请求（例如异步生图刚入队）：记下补冲标记，当前循环收尾时复查
      redrain.add(key);
      return 0;
    }
    state.sending.add(key);
    let sentCount = 0;
    try {
      for (;;) {
        redrain.delete(key);
        sentCount += await drainConversation(conversationId);
        if (!redrain.has(key)) break;
        // 在 snapshot 挂起前先清除标记，避免期间新到的 redrain 在旧快照返回时被误擦除
        redrain.delete(key);
        const box = await harness.snapshot(OutboxDoc, conversationId, ctx);
        // 队首停在 sending（发送异常未解除）时不再重复空转
        if (box?.queue[0]?.status === "sending") break;
        if (!box?.queue[0] && !redrain.has(key)) break;
      }
    } finally {
      state.sending.delete(key);
    }
    return sentCount;
  }

  /** 补发全部有排队的会话（ChatsDoc.chats ∪ extra）；drainableOf 返回 false 的会话跳过、队列原地留着。
   *  宿主用它做平台故障隔离：掉线平台的会话不在它重连前冲刷（否则 emit 的 notSent:true 会把队首丢掉）。 */
  async function drain(extra: readonly ConversationId[] = []): Promise<number> {
    const drainableOf = options.drainableOf;
    const snapshot = await harness.snapshot(ChatsDoc, ctx);
    const ids = [...new Set<ConversationId>([...Object.values(snapshot?.chats ?? {}), ...extra])]
      .filter((id) => drainableOf === undefined || drainableOf(id));
    if (ids.length === 0) return 0;
    const results = await Promise.allSettled(ids.map((id) => drainOne(id)));
    let total = 0;
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") {
        total += result.value;
      } else {
        console.error(
          `[鱼缸] drain(${String(ids[index])}) 异常:`,
          result.reason instanceof Error ? result.reason.message : result.reason,
        );
      }
    }
    return total;
  }

  return { drainConversation, drain };
}
