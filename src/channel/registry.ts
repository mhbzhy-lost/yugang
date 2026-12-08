/**
 * 多适配器注册表（多平台 Spec §3.3）。
 *
 * 按 platform 注册任意数量地位平等的 ChannelAdapter；入站事件统一汇流给宿主，
 * 宿主只面对一组回调而不是各平台各接一份。生命周期：
 * - startAll()：Promise.allSettled 并行启动，单平台异常只留痕、不阻塞另一平台、不抛出；
 * - stopAll()：按注册逆序停机（与 app.onStop 逆序语义一致）。
 * forChatKey() 先经 baseChatKey() 剥离人格后缀再路由，`qq:group:123#鲸鱼娘` 不会变成 NaN。
 */
import { baseChatKey, parseChatAddress, type PlatformId } from "./address.ts";
import type { ChannelAdapter, PokeEvent } from "./adapter.ts";
import type { ChannelMessage } from "./types.ts";

export class AdapterRegistry {
  readonly #adapters = new Map<PlatformId, ChannelAdapter>();
  readonly #messageHandlers = new Set<(message: ChannelMessage) => void>();
  readonly #sentHandlers = new Set<(chatKey: string) => void>();
  readonly #pokeHandlers = new Set<(event: PokeEvent) => void | Promise<void>>();
  readonly #unsubscribers: (() => void)[] = [];

  /** 注册适配器：同平台重复注册直接抛错（一个平台只有一条协议连接）；既有订阅者立即接上。 */
  register(adapter: ChannelAdapter): void {
    if (this.#adapters.has(adapter.platform)) {
      throw new Error(`平台 ${adapter.platform} 已注册适配器，不能重复注册`);
    }
    this.#adapters.set(adapter.platform, adapter);
    this.#unsubscribers.push(
      adapter.onMessage((message) => {
        for (const handler of this.#messageHandlers) handler(message);
      }),
      adapter.onSent((chatKey) => {
        for (const handler of this.#sentHandlers) handler(chatKey);
      }),
    );
    if (adapter.onPoke !== undefined) {
      this.#unsubscribers.push(
        adapter.onPoke((event) => {
          for (const handler of this.#pokeHandlers) {
            void Promise.resolve(handler(event)).catch((error: unknown) => {
              console.error("[鱼缸] 戳一戳回调失败", error instanceof Error ? error.message : error);
            });
          }
        }),
      );
    }
  }

  get(platform: PlatformId): ChannelAdapter | undefined {
    return this.#adapters.get(platform);
  }

  /** 按会话键路由：先剥人格后缀，再按平台取适配器；非法键返回 undefined。 */
  forChatKey(chatKey: string): ChannelAdapter | undefined {
    const address = parseChatAddress(baseChatKey(chatKey));
    return address === undefined ? undefined : this.#adapters.get(address.platform);
  }

  list(): readonly ChannelAdapter[] {
    return [...this.#adapters.values()];
  }

  onMessage(handler: (message: ChannelMessage) => void): () => void {
    this.#messageHandlers.add(handler);
    return () => {
      this.#messageHandlers.delete(handler);
    };
  }

  onSent(handler: (chatKey: string) => void): () => void {
    this.#sentHandlers.add(handler);
    return () => {
      this.#sentHandlers.delete(handler);
    };
  }

  onPoke(handler: (event: PokeEvent) => void | Promise<void>): () => void {
    this.#pokeHandlers.add(handler);
    return () => {
      this.#pokeHandlers.delete(handler);
    };
  }

  /** 并行启动全部适配器：单平台失败只留痕，不阻塞其它平台，也不抛出（宿主按 isConnected 判断各平台状态）。 */
  async startAll(): Promise<void> {
    const adapters = this.list();
    const results = await Promise.allSettled(adapters.map((adapter) => adapter.start()));
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
        console.error(`[鱼缸] ${adapters[index]!.platform} 适配器启动失败：${reason}`);
      }
    }
  }

  /** 逆序停机：按注册的相反顺序逐个停（后起的先停，前一个停完再停下一个）；单平台停机异常只留痕。 */
  async stopAll(): Promise<void> {
    for (const adapter of [...this.list()].reverse()) {
      try {
        await adapter.stop();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`[鱼缸] ${adapter.platform} 适配器停机失败：${reason}`);
      }
    }
    for (const unsubscribe of this.#unsubscribers) unsubscribe();
    this.#unsubscribers.length = 0;
  }
}
