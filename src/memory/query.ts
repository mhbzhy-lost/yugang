import type { MemoryState } from "./model.ts";

export function hasFact(state: MemoryState, id: string): boolean {
  return Object.values(state.people).some((person) => person.facts.some((fact) => fact.id === id));
}

/**
 * 真删除一条 `f-*` fact（只看人物事实；`l-*` lore / `c-*` card 走 deleteMemoryEntryById）。
 * 从数组移除，区别于 supersede 的 invalidAt 失效——那条审计链保留历史，这里是彻底清除。
 * 删除通道只有主人的私聊 /记忆 删除 与 scripts/memory.ts 的 --delete；命中返回 true。
 * 调用方负责打日志（只带 id 与所在 doc，不打印内容）。
 */
export function deleteFactById(state: MemoryState, id: string): boolean {
  for (const person of Object.values(state.people)) {
    const index = person.facts.findIndex((fact) => fact.id === id);
    if (index >= 0) {
      person.facts.splice(index, 1);
      return true;
    }
  }
  return false;
}

/**
 * 按 id 检查一条已入库记忆是否存在，三类都认：`f-*` 人物事实（state.people[*].facts）、
 * `l-*` 说法（state.lore）、`c-*` 卡片（state.cards）。不看 fact 是否已失效——删除通道
 * 也要能清掉 invalidAt 残留。只查 fact 的旧调用继续用 hasFact。
 */
export function hasMemoryEntry(state: MemoryState, id: string): boolean {
  return hasFact(state, id) || state.lore.some((entry) => entry.id === id) || state.cards.some((entry) => entry.id === id);
}

/**
 * 按 id 真删除一条已入库记忆（`f-*` fact / `l-*` lore / `c-*` card，从数组 splice 移除，
 * 区别于 supersede 的 invalidAt 失效——那条审计链保留历史，这里是彻底清除）。命中返回
 * true；未命中返回 false 且不改任何字段。删除通道只有主人的私聊 /记忆 删除 与
 * scripts/memory.ts 的 --delete；调用方负责打日志（只带 id 与所在 doc，不打印内容）。
 */
export function deleteMemoryEntryById(state: MemoryState, id: string): boolean {
  if (deleteFactById(state, id)) return true;
  const loreIndex = state.lore.findIndex((entry) => entry.id === id);
  if (loreIndex >= 0) {
    state.lore.splice(loreIndex, 1);
    return true;
  }
  const cardIndex = state.cards.findIndex((entry) => entry.id === id);
  if (cardIndex >= 0) {
    state.cards.splice(cardIndex, 1);
    return true;
  }
  return false;
}

export type MemoryCommand =
  | { kind: "list" }
  | { kind: "view"; id: string }
  | { kind: "approve"; id: string; track: "公共" | "私有" }
  | { kind: "reject"; id: string; all: boolean }
  | { kind: "delete"; id: string }
  | { kind: "usage" };

/**
 * 解析 /记忆 指令（闸前机械通道，不进模型）：
 * `/记忆` 列表；`/记忆 查看 <父id>` 展开子项；`/记忆 同意 <父id|子项id> [公共|私有]`
 * （缺省私有——默认最小可见面，公开是主动决定）；
 * `/记忆 拒绝 <父id|全部>`；`/记忆 删除 <id>`（真删除已入库的 `f-*` fact / `l-*` lore / `c-*` card，
 * 仅主人私聊通道生效）；
 * 其它 /记忆 开头的一律回用法。不是 /记忆 指令返回 undefined。
 */
export function parseMemoryCommand(text: string): MemoryCommand | undefined {
  if (text === "/记忆") return { kind: "list" };
  if (!text.startsWith("/记忆 ")) return undefined;
  const rest = text.slice("/记忆 ".length).trim();
  const view = /^查看\s+(\S+)$/.exec(rest);
  if (view) return { kind: "view", id: view[1] };
  const approve = /^同意\s+(\S+)(?:\s+(公共|私有))?$/.exec(rest);
  if (approve) return { kind: "approve", id: approve[1], track: approve[2] === "公共" ? "公共" : "私有" };
  if (rest === "拒绝 全部") return { kind: "reject", id: "all", all: true };
  const reject = /^拒绝\s+(\S+)$/.exec(rest);
  if (reject) return { kind: "reject", id: reject[1], all: false };
  const del = /^删除\s+(\S+)$/.exec(rest);
  if (del) return { kind: "delete", id: del[1] };
  return { kind: "usage" };
}

/** 人物画像是否已空（无名字、无有效或失效 fact、无 style、无口癖）；空画像不应继续占用 people 上限。 */
export function personProfileIsEmpty(state: MemoryState, subject: string): boolean {
  const person = state.people[subject];
  if (!person) return true;
  return (
    person.names.length === 0 &&
    person.facts.length === 0 &&
    person.catchphrases.length === 0 &&
    (person.style === undefined || person.style.length === 0)
  );
}

/**
 * 真删除一个人物的完整画像（names / style / catchphrases / facts 一并移除）。命中返回 true，
 * 未命中返回 false 且不改任何字段。删除通道只有 scripts/memory.ts 的 --delete-person；
 * 调用方负责打日志（只带 subject 与所在 doc，不打印内容）。
 */
export function deletePersonProfile(state: MemoryState, subject: string): boolean {
  if (state.people[subject] === undefined) return false;
  delete state.people[subject];
  return true;
}

/** 可单独清理的人物资料字段。 */
export type PersonProfileField = "names" | "style" | "catchphrases";

/**
 * 精准清理某个人物画像的一个资料字段：style 只能整体清；names / catchphrases 可按值删一条
 * （value 给定）或全清（value 省略）。命中返回 true，未命中返回 false 且不改任何字段。
 * 清理后若画像整体变空则连人一起删（personProfileIsEmpty），避免空画像占上限。
 */
export function clearPersonProfileField(
  state: MemoryState,
  subject: string,
  field: PersonProfileField,
  value?: string,
): boolean {
  const person = state.people[subject];
  if (!person) return false;
  let hit = false;
  if (field === "style") {
    if (person.style === undefined) return false;
    if (value !== undefined && person.style !== value) return false;
    delete person.style;
    hit = true;
  } else {
    const list = person[field];
    if (value === undefined) {
      if (list.length === 0) return false;
      list.length = 0;
      hit = true;
    } else {
      const index = list.indexOf(value);
      if (index < 0) return false;
      list.splice(index, 1);
      hit = true;
    }
  }
  if (hit && personProfileIsEmpty(state, subject)) delete state.people[subject];
  return hit;
}

/**
 * 渲染用两层合并（只读，不改任何 doc）：公共 doc + 本会话私有 doc 合成一个 MemoryState。
 * 同主体事实/说法/卡片按归一化身份去重，重复时保留 hits/importance 更高（平手取更新）的
 * 那条；style 私有层优先（更贴当前会话）。合并只服务 memory section 渲染，写路径仍是
 * 两个 doc 各自 applyPatch、各自上限淘汰。
 */
