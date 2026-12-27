/**
 * 特别关注名单的内存镜像。
 *
 * 文档（fish.watch）是权威值，这里只维护一份「宿主侧视图」：随机门的概率、上下文里的
 * 「特别关注」标注、主动 @ 的身份闸都读它。所以写入必须是**整份替换**——
 * 以前按 id 增量合并，`watch remove` 之后旧条目还留在内存里：名单上已经没人了，
 * 那个人照样能让鱼主动 @ 别人（撤销要等重启才生效）。
 *
 * 纯函数，不碰存储：装载、watch 工具变更通知、测试都用同一套规则。
 */
import { baseChatKey } from "../channel/address.ts";
import { requireMessage } from "../prompt/index.ts";
import { DEFAULT_PERSONA_NAME } from "./voice-route.ts";
import type { WatchedPerson } from "../store.ts";

/**
 * 渲染 `<watched>` 稳定块正文（Brain 的 `section("watched")` 与 Speaker 直连共用同一格式，防止漂移）。
 * 空名单返回 undefined（不占位）。
 */
export function formatWatchedSection(
  people: readonly WatchedPerson[] | undefined,
  messages: Readonly<Record<string, string>>,
): string | undefined {
  if (!people || people.length === 0) return undefined;
  const header = requireMessage(messages, "watch_section_header");
  const lines = people.map((p) => `${p.name ? `${p.name}(${p.userId})` : p.userId}：${p.note}`);
  const rendered = [header, ...lines].filter((line) => line.length > 0).join("\n");
  return rendered.length > 0 ? rendered : undefined;
}

export interface WatchedEntry {
  name?: string;
  note: string;
}

/** 一个群的镜像：QQ 号 → 备注。 */
export type WatchedMap = Map<string, WatchedEntry>;

/** 文档里的人数太多了会挤占上下文（watch 侧写入时也截过 20）。 */
const MAX_PEOPLE = 20;

/**
 * 名单 → 镜像。空名单返回 undefined（调用方据此删掉这个群的 key，
 * 留着空 Map 会让「这个群有特别关注」的判断永远为真）。
 */
export function watchedMapFor(people: readonly WatchedPerson[]): WatchedMap | undefined {
  const map: WatchedMap = new Map();
  for (const person of people.slice(-MAX_PEOPLE)) {
    const userId = String(person.userId ?? "").trim();
    if (!userId) continue;
    map.set(userId, { ...(person.name ? { name: person.name } : {}), note: person.note });
  }
  return map.size > 0 ? map : undefined;
}

/**
 * 用文档里的新名单整体替换内存镜像（撤销立即生效）。
 * `store` 的 key 是剥离人格后缀的 base chatKey。
 */
export function replaceWatched(
  store: Map<string, WatchedMap>,
  chatKey: string,
  people: readonly WatchedPerson[],
): void {
  const next = watchedMapFor(people);
  if (next) store.set(chatKey, next);
  else store.delete(chatKey);
}

/**
 * 按各会话当前活跃人格装载特别关注名单：
 * 同一群若同时存在默认与多个 `#人格` 历史会话，只装载活跃人格对应的 WatchDoc，
 * 避免旧历史人格把当前名单覆盖掉；活跃人格尚无会话时显式清空。
 */
export async function loadActiveWatches(
  chats: { chats?: Record<string, number>; personas?: Record<string, string> } | undefined,
  knownPersonas: readonly string[],
  snapshotWatch: (conversationId: number) => Promise<{ people?: WatchedPerson[] } | undefined>,
  apply: (chatKey: string, people: readonly WatchedPerson[]) => void,
): Promise<void> {
  const entries = chats?.chats ?? {};
  const bases = new Set<string>();
  for (const rawKey of Object.keys(entries)) {
    const base = baseChatKey(rawKey);
    if (base.startsWith("worker:")) continue;
    bases.add(base);
  }
  const personaSet = new Set(knownPersonas);
  for (const base of bases) {
    const configured = chats?.personas?.[base] ?? DEFAULT_PERSONA_NAME;
    const effective =
      configured !== DEFAULT_PERSONA_NAME && !personaSet.has(configured)
        ? DEFAULT_PERSONA_NAME
        : configured;
    const activeMapKey = effective === DEFAULT_PERSONA_NAME ? base : `${base}#${effective}`;
    const activeConvId = entries[activeMapKey];
    if (typeof activeConvId === "number" && Number.isFinite(activeConvId)) {
      const watch = await snapshotWatch(activeConvId);
      apply(base, watch?.people ?? []);
    } else {
      apply(base, []);
    }
  }
}

export interface PersonaSwitchWatchRefresherDeps {
  getPersonas: () => readonly string[];
  snapshotChats: () => Promise<{ chats?: Record<string, number> } | undefined>;
  snapshotWatch: (conversationId: number) => Promise<{ people?: WatchedPerson[] } | undefined>;
  apply: (chatKey: string, people: readonly WatchedPerson[]) => void;
}

/**
 * 构造带 per-baseChatKey 代次守卫的 `/切换人格` 特别关注刷新回调：
 * 快速连续 A→B 乱序完成时，慢返回的旧回调（含异常）直接跳过，绝不覆盖或清空新活跃人格的名单。
 */
export function createPersonaSwitchWatchRefresher(
  deps: PersonaSwitchWatchRefresherDeps,
): (chatKey: string, persona: string) => Promise<void> {
  const generations = new Map<string, number>();
  return async (chatKey: string, persona: string): Promise<void> => {
    const base = baseChatKey(chatKey);
    const gen = (generations.get(base) ?? 0) + 1;
    generations.set(base, gen);
    const isCurrent = () => generations.get(base) === gen;
    try {
      const chats = await deps.snapshotChats();
      if (!isCurrent()) return;
      const effective =
        persona !== DEFAULT_PERSONA_NAME && !deps.getPersonas().includes(persona)
          ? DEFAULT_PERSONA_NAME
          : persona;
      const activeMapKey = effective === DEFAULT_PERSONA_NAME ? base : `${base}#${effective}`;
      const convId = chats?.chats?.[activeMapKey];
      if (typeof convId === "number" && Number.isFinite(convId)) {
        const watch = await deps.snapshotWatch(convId);
        if (!isCurrent()) return;
        deps.apply(base, watch?.people ?? []);
      } else {
        deps.apply(base, []);
      }
    } catch (err) {
      if (!isCurrent()) return;
      deps.apply(base, []);
      throw err;
    }
  };
}
