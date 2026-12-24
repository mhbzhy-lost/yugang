/**
 * 轻量运行时模块注册器：统一管理各业务子系统的生命周期钩子、Fish 装配片段与轮前增强。
 *
 * 设计约束：
 *  - 零加载期副作用、不引入具体业务模块；
 *  - fishOptions 合并检测重名 key（防止两模块静默覆盖彼此工具或回调）；
 *  - enrichRound 单模块异常隔离（打告警并跳过，不打断聊天主链）；
 *  - stopAll 逆序执行且单模块抛错不短路其余模块。
 */
import type { FishOptions } from "../harness.ts";

export interface RoundEnrichInput {
  kind: "burst" | "shard";
  chatKey: string;
  conversationId?: string;
  texts: readonly (string | undefined)[];
}

export interface RuntimeModule {
  readonly name: string;
  beforeOpenFish?: () => Promise<void> | void;
  fishOptions?: () => Partial<FishOptions>;
  afterOpenFish?: () => Promise<void> | void;
  enrichRound?: (input: RoundEnrichInput) => Promise<string | undefined> | string | undefined;
  onStart?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
}

export interface RuntimeRegistry {
  register(mod: RuntimeModule): RuntimeRegistry;
  get<T extends RuntimeModule = RuntimeModule>(name: string): T | undefined;
  collectFishOptions(base: FishOptions): FishOptions;
  runBeforeOpenFish(): Promise<void>;
  runAfterOpenFish(): Promise<void>;
  runEnrichRound(input: RoundEnrichInput): Promise<string[]>;
  startAll(): Promise<void>;
  stopAll(): Promise<void>;
}

export function createRuntimeRegistry(
  warn: (msg: string) => void = (msg) => console.warn(msg),
): RuntimeRegistry {
  const modules: RuntimeModule[] = [];
  const byName = new Map<string, RuntimeModule>();

  const registry: RuntimeRegistry = {
    register(mod) {
      if (byName.has(mod.name)) {
        throw new Error(`RuntimeModule "${mod.name}" 已注册`);
      }
      modules.push(mod);
      byName.set(mod.name, mod);
      return registry;
    },

    get<T extends RuntimeModule = RuntimeModule>(name: string): T | undefined {
      return byName.get(name) as T | undefined;
    },

    collectFishOptions(base) {
      const merged: Record<string, unknown> = { ...(base as unknown as Record<string, unknown>) };
      const ownerOf = new Map<string, string>();
      for (const key of Object.keys(merged)) {
        if (merged[key] !== undefined) ownerOf.set(key, "base");
      }

      for (const mod of modules) {
        if (!mod.fishOptions) continue;
        const partial = mod.fishOptions();
        for (const [key, value] of Object.entries(partial)) {
          if (value === undefined) continue;
          const prev = ownerOf.get(key);
          if (prev !== undefined) {
            throw new Error(`FishOptions 字段 "${key}" 冲突：已由 "${prev}" 提供，模块 "${mod.name}" 重复贡献`);
          }
          merged[key] = value;
          ownerOf.set(key, mod.name);
        }
      }
      return merged as unknown as FishOptions;
    },

    async runBeforeOpenFish() {
      for (const mod of modules) {
        if (mod.beforeOpenFish) await mod.beforeOpenFish();
      }
    },

    async runAfterOpenFish() {
      for (const mod of modules) {
        if (mod.afterOpenFish) await mod.afterOpenFish();
      }
    },

    async runEnrichRound(input) {
      const active = modules.filter((mod) => mod.enrichRound !== undefined);
      if (active.length === 0) return [];
      const results = await Promise.all(
        active.map(async (mod) => {
          try {
            return await mod.enrichRound!(input);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            warn(`[runtime] enrichRound(${mod.name}) 失败，已跳过: ${msg}`);
            return undefined;
          }
        }),
      );
      return results.filter((hint): hint is string => Boolean(hint));
    },

    async startAll() {
      for (const mod of modules) {
        if (mod.onStart) await mod.onStart();
      }
    },

    async stopAll() {
      for (const mod of [...modules].reverse()) {
        if (!mod.onStop) continue;
        try {
          await mod.onStop();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warn(`[runtime] stop(${mod.name}) 失败: ${msg}`);
        }
      }
    },
  };

  return registry;
}
