/**
 * 抽取前「已知记忆（known）」视野渲染：
 *   - 在场主体优先：本页出场过的 subjects 排最前，其余按 updatedAt 降序，防止正在聊天的群友被截断；
 *   - 按人成组截断：主体行 + 至少首条有效事实一起校验预算，溢出即 break，绝不跨人串挂事实；
 *   - 补入 lore 与 cards 段（无内部 l-/c- ID），避免模型反复抽取已记梗或卡片，也不诱导对 lore/card 产出无效 SUPERSEDE；
 *   - 三段分预算（people 5000 + lore 1500 + cards 1500 = MEMORY_CAPS.knownChars 8000）。
 */
import { requireMessage } from "../prompt/index.ts";
import { MEMORY_CAPS, type MemoryState } from "./model.ts";
import { byAgeHits } from "./patch.ts";
import { monthAnchor } from "./render.ts";

/** 已知记忆分节头：唯一来源 prompt/messages/context-memory.jsonc（抽取器按同一头截断，见 memory/extract.ts）。 */
export function knownLoreHeader(): string {
  return requireMessage(undefined, "memory_known_lore_header");
}
export function knownCardsHeader(): string {
  return requireMessage(undefined, "memory_known_cards_header");
}

export const KNOWN_BUDGETS = {
  people: 5000,
  lore: 1500,
  cards: 1500,
} as const;

export function renderKnownMemoryForExtract(
  state: MemoryState,
  activeSubjects?: readonly string[],
): { text: string; subjects: { subject: string; name: string }[] } {
  const activeSet = new Set(activeSubjects ?? []);
  const allPeople = Object.values(state.people);
  const subjects = allPeople.map((person) => ({
    subject: person.subject,
    name: person.names[0] ?? person.subject,
  }));

  // 1. 人物段：在场优先 → updatedAt 降序；无有效事实跳过；按人成组校验预算
  const sortedPeople = [...allPeople].sort((a, b) => {
    const aActive = activeSet.has(a.subject) ? 0 : 1;
    const bActive = activeSet.has(b.subject) ? 0 : 1;
    return aActive - bActive || b.updatedAt - a.updatedAt;
  });

  const peopleLines: string[] = [];
  let peopleChars = 0;
  const appendPeopleLine = (line: string): boolean => {
    const cost = peopleChars === 0 ? line.length : line.length + 1;
    if (peopleChars + cost > KNOWN_BUDGETS.people) return false;
    peopleLines.push(line);
    peopleChars += cost;
    return true;
  };

  for (const person of sortedPeople) {
    const validFacts = person.facts.filter((fact) => fact.invalidAt === undefined);
    if (validFacts.length === 0) continue;
    const header = `${person.subject} ${person.names.join("/")}`.trimEnd();
    const firstFact = `${validFacts[0]!.id} ${monthAnchor(validFacts[0]!.at)} ${validFacts[0]!.text}`;
    const groupMinCost = (peopleChars === 0 ? 0 : 1) + header.length + 1 + firstFact.length;
    if (peopleChars + groupMinCost > KNOWN_BUDGETS.people) break;
    appendPeopleLine(header);
    appendPeopleLine(firstFact);
    let overflowed = false;
    for (let i = 1; i < validFacts.length; i++) {
      const fact = validFacts[i]!;
      if (!appendPeopleLine(`${fact.id} ${monthAnchor(fact.at)} ${fact.text}`)) {
        overflowed = true;
        break;
      }
    }
    if (overflowed) break;
  }

  // 2. 已记说法段（不暴露内部 l-id）
  const loreLines: string[] = [];
  if (state.lore.length > 0) {
    const sortedLore = [...state.lore].sort((a, b) => byAgeHits(b, a));
    const loreHeader = knownLoreHeader();
    let loreChars = loreHeader.length;
    for (const item of sortedLore) {
      const line = `- [${item.keys.join("/")}] ${item.text}`;
      if (loreChars + 1 + line.length > KNOWN_BUDGETS.lore) break;
      if (loreLines.length === 0) loreLines.push(loreHeader);
      loreLines.push(line);
      loreChars += 1 + line.length;
    }
  }

  // 3. 已记卡片段（不暴露内部 c-id）
  const cardLines: string[] = [];
  if (state.cards.length > 0) {
    const sortedCards = [...state.cards].sort((a, b) => b.importance - a.importance || b.at - a.at);
    const cardHeader = knownCardsHeader();
    let cardChars = cardHeader.length;
    for (const card of sortedCards) {
      const line = `- [${card.keys.join("/")}] ${card.text}`;
      if (cardChars + 1 + line.length > KNOWN_BUDGETS.cards) break;
      if (cardLines.length === 0) cardLines.push(cardHeader);
      cardLines.push(line);
      cardChars += 1 + line.length;
    }
  }

  const sections = [peopleLines.join("\n"), loreLines.join("\n"), cardLines.join("\n")].filter(Boolean);
  let text = sections.join("\n");
  if (text.length > MEMORY_CAPS.knownChars) {
    // 兜底按完整行裁剪，不截断行尾
    const out: string[] = [];
    let total = 0;
    for (const line of text.split("\n")) {
      const cost = total === 0 ? line.length : line.length + 1;
      if (total + cost > MEMORY_CAPS.knownChars) break;
      out.push(line);
      total += cost;
    }
    text = out.join("\n");
  }
  return { text, subjects };
}
