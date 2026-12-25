import type { NewsConfig, NewsTopicConfig } from "../domain/fish_config_ext.ts";
import {
  NEWS_DEFAULT_CLOSING,
  NEWS_SECTION_SPACING_MS,
  type NewsDraftSection,
  assembleNewsSections,
  formatNewsCandidates,
  formatShanghaiDate,
  parseSmokeNewsArgs,
} from "../domain/news_policy.ts";
import type { Clock, Logger } from "../domain/ports.ts";
import type { HotlistClientPort, HotlistItem } from "../domain/ports_ext.ts";
import type { OutboxDispatcher } from "./outbox_dispatcher.ts";

export interface NewsDraftWriter {
  writeSections(req: {
    broadcastDate: string;
    topics: readonly {
      topic: string;
      maxOutput: number;
      candidatesText: string;
      items: readonly HotlistItem[];
    }[];
    signal?: AbortSignal;
  }): Promise<readonly NewsDraftSection[]>;
}

export interface NewsRunnerDeps {
  readonly hotlist: HotlistClientPort;
  readonly writer: NewsDraftWriter;
  readonly outbox: OutboxDispatcher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly getConfig: () => NewsConfig;
  readonly getAllowedGroups?: () => ReadonlySet<string> | undefined;
  readonly closing?: string;
}

export interface NewsRunResult {
  ok: boolean;
  skipped?: "no_target_group" | "group_forbidden" | "no_candidates" | "empty_digest";
  sessionKey?: string;
  broadcastDate: string;
  enqueuedCount: number;
  spacingMs: number;
  links: readonly string[];
  messages: readonly string[];
}

function matchesFilters(item: HotlistItem, topic: NewsTopicConfig): boolean {
  const haystack = `${item.title} ${item.summary ?? ""}`.toLowerCase();
  if (topic.exclude?.some((kw) => kw && haystack.includes(kw.toLowerCase()))) {
    return false;
  }
  if (topic.keywords && topic.keywords.length > 0) {
    return topic.keywords.some((kw) => kw && haystack.includes(kw.toLowerCase()));
  }
  return true;
}

export class NewsRunner {
  constructor(private readonly deps: NewsRunnerDeps) {}

  async runDailyBroadcast(signal?: AbortSignal): Promise<NewsRunResult> {
    const config = this.deps.getConfig();
    const nowMs = this.deps.clock.nowMs();
    const broadcastDate = formatShanghaiDate(nowMs);
    const targetGroup = config.targetGroup.trim();
    if (!targetGroup) {
      return {
        ok: true,
        skipped: "no_target_group",
        broadcastDate,
        enqueuedCount: 0,
        spacingMs: NEWS_SECTION_SPACING_MS,
        links: [],
        messages: [],
      };
    }

    const allowedGroups = this.deps.getAllowedGroups?.();
    if (allowedGroups && allowedGroups.size > 0 && !allowedGroups.has(targetGroup)) {
      return {
        ok: false,
        skipped: "group_forbidden",
        broadcastDate,
        enqueuedCount: 0,
        spacingMs: NEWS_SECTION_SPACING_MS,
        links: [],
        messages: [],
      };
    }

    const sourceMap = new Map<string, HotlistItem>();
    const preparedTopics: {
      topic: string;
      maxOutput: number;
      candidatesText: string;
      items: readonly HotlistItem[];
    }[] = [];

    for (const topic of config.topics) {
      const items = await this.collectTopicItems(topic, config.perTopicInput, signal);
      if (items.length === 0) continue;
      for (const item of items) {
        if (!sourceMap.has(item.ref)) sourceMap.set(item.ref, item);
      }
      preparedTopics.push({
        topic: topic.name,
        maxOutput: topic.maxOutput ?? config.perTopicOutput,
        candidatesText: formatNewsCandidates(items, broadcastDate),
        items,
      });
    }

    if (preparedTopics.length === 0) {
      return {
        ok: true,
        skipped: "no_candidates",
        broadcastDate,
        enqueuedCount: 0,
        spacingMs: NEWS_SECTION_SPACING_MS,
        links: [],
        messages: [],
      };
    }

    const maxOutputByTopic = new Map(preparedTopics.map((t) => [t.topic, t.maxOutput]));
    const draftSections = await this.deps.writer.writeSections({
      broadcastDate,
      topics: preparedTopics,
      ...(signal ? { signal } : {}),
    });
    const digest = assembleNewsSections(
      draftSections,
      sourceMap,
      broadcastDate,
      this.deps.closing ?? NEWS_DEFAULT_CLOSING,
      maxOutputByTopic,
    );

    if (digest.messages.length === 0) {
      return {
        ok: true,
        skipped: "empty_digest",
        broadcastDate,
        enqueuedCount: 0,
        spacingMs: digest.spacingMs,
        links: [],
        messages: [],
      };
    }

    const sessionKey = `qq:group:${targetGroup}`;
    const baseId = `news-${broadcastDate}-${nowMs}`;
    const payloads = digest.messages.map((text, idx) => ({
      kind: "news_section",
      topic: digest.sections[idx]?.topic ?? "",
      text,
      links: digest.sections[idx]?.links ?? [],
    }));
    const enqueuedCount = await this.deps.outbox.enqueueSections(
      sessionKey,
      baseId,
      payloads,
      digest.spacingMs / 1000,
      NEWS_SECTION_SPACING_MS,
    );
    await this.deps.outbox.flushSession(sessionKey);

    return {
      ok: true,
      sessionKey,
      broadcastDate,
      enqueuedCount,
      spacingMs: digest.spacingMs,
      links: digest.links,
      messages: digest.messages,
    };
  }

  private async collectTopicItems(
    topic: NewsTopicConfig,
    perTopicInput: number,
    signal?: AbortSignal,
  ): Promise<HotlistItem[]> {
    const prioritySet = new Set(topic.prioritySources ?? []);
    const priorityCap = prioritySet.size > 0 ? Math.max(1, Math.floor(perTopicInput / 2)) : 0;
    const priorityItems: HotlistItem[] = [];
    const regularItems: HotlistItem[] = [];
    const seenUrls = new Set<string>();

    for (const source of topic.sources) {
      let fetched: readonly HotlistItem[] = [];
      try {
        fetched = await this.deps.hotlist.fetchSource(source, perTopicInput, signal);
      } catch (err) {
        this.deps.logger.warn(
          `news fetch failed source=${source}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      for (const item of fetched) {
        if (!matchesFilters(item, topic)) continue;
        if (seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);
        if (prioritySet.has(source)) {
          if (priorityItems.length < priorityCap) priorityItems.push(item);
        } else {
          regularItems.push(item);
        }
      }
    }

    return [...priorityItems, ...regularItems].slice(0, perTopicInput);
  }
}

export interface SmokeNewsCase {
  id: string;
  run: () => Promise<{ ok: boolean; detail?: string; evidence?: Record<string, unknown> }>;
}

export interface SmokeNewsCliDeps {
  readonly cases: readonly SmokeNewsCase[];
  readonly writeJsonl: (line: string) => void;
  readonly writeStderr: (line: string) => void;
}

export async function runSmokeNewsCli(
  argv: readonly string[],
  deps: SmokeNewsCliDeps,
): Promise<number> {
  const parsed = parseSmokeNewsArgs(argv);
  if (!parsed.ok) {
    deps.writeStderr(parsed.error);
    return 1;
  }
  const selected = parsed.cases
    ? deps.cases.filter((c) => parsed.cases?.includes(c.id.toUpperCase()))
    : deps.cases;
  if (selected.length === 0) {
    deps.writeStderr("未匹配到任何 smoke:news 用例");
    return 1;
  }

  let failed = 0;
  for (const testCase of selected) {
    try {
      const res = await testCase.run();
      deps.writeJsonl(
        JSON.stringify({
          id: testCase.id,
          ok: res.ok,
          ...(res.detail !== undefined ? { detail: res.detail } : {}),
          ...(res.evidence !== undefined ? { evidence: res.evidence } : {}),
        }),
      );
      if (!res.ok) failed += 1;
    } catch (err) {
      failed += 1;
      deps.writeJsonl(
        JSON.stringify({
          id: testCase.id,
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
  return failed === 0 ? 0 : 1;
}
