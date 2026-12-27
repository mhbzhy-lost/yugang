/**
 * 表情包库概况与召回漏斗报表（严格只读）。
 *
 *   npm run memes status
 *   node scripts/memes.ts --report [--days 7] [--json]
 *
 * 入库有两条路：群里来动图时，鱼在静默轮里自己判断要不要收；主人批量导入本地图时，走
 * meme_import（固定扫 <mediaRoot>/meme-inbox/，逐批登记本轮清单）→ 逐张 look → 逐张 meme_add。
 * 本脚本严格只读索引与 fish.db（DatabaseSync readOnly），绝不写入任何数据文件。
 */
import { DATA_HOME as HOME, MEDIA_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MEDIA = MEDIA_ROOT;
const MEMES = join(MEDIA, "memes");
const INDEX = join(MEMES, "index.json");
const VECTORS = join(MEMES, "vectors.json");

interface Entry {
  file: string;
  md5?: string;
  caption: string;
  tags: string[];
  at: number;
}

interface VectorCache {
  version?: number;
  modelId?: string;
  dimensions?: number;
  items?: Record<string, { hash?: string; vec?: number[] }>;
}

function loadIndex(): Entry[] {
  if (!existsSync(INDEX)) return [];
  try {
    return JSON.parse(readFileSync(INDEX, "utf8")) as Entry[];
  } catch {
    return [];
  }
}

function loadVectors(): VectorCache | undefined {
  if (!existsSync(VECTORS)) return undefined;
  try {
    return JSON.parse(readFileSync(VECTORS, "utf8")) as VectorCache;
  } catch {
    return undefined;
  }
}

function localDay(ts: number): string {
  return new Date(ts).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
}

function localTime(ts: number): string {
  return new Date(ts).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" });
}

function parseReportArgs(args: string[]): { days: number; json: boolean } {
  let days = 7;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--days") {
      const next = Number(args[i + 1]);
      if (Number.isFinite(next) && next >= 1 && next <= 30) {
        days = Math.floor(next);
        i++;
      } else {
        console.error("--days 需要 1–30 之间的整数");
        process.exit(1);
      }
    }
  }
  return { days, json };
}

function runReport(days: number, asJson: boolean): void {
  const index = loadIndex();
  const vecCache = loadVectors();
  const moods = loadPrompts(PROMPT_ROOT).memeTags;

  const moodDist: Record<string, number> = {};
  for (const m of moods) moodDist[m] = 0;
  let dupTagEntries = 0;
  for (const e of index) {
    const tags = e.tags ?? [];
    const seen = new Set<string>();
    let hasDup = false;
    for (const t of tags) {
      const tl = t.trim().toLowerCase();
      if (!tl) continue;
      if (seen.has(tl)) hasDup = true;
      seen.add(tl);
    }
    if (hasDup) dupTagEntries++;
    for (const m of moods) {
      if (tags.some((t) => t.trim().toLowerCase() === m.toLowerCase())) {
        moodDist[m] = (moodDist[m] ?? 0) + 1;
      }
    }
  }

  const vecItems = vecCache?.items ?? {};
  const vecCovered = index.filter((e) => Array.isArray(vecItems[e.file]?.vec)).length;

  const nowMs = Date.now();
  const todayStr = localDay(nowMs);
  const startDayMs = new Date(`${todayStr}T00:00:00+08:00`).getTime() - (days - 1) * 86_400_000;
  const startStr = localDay(startDayMs);

  const dbPath = join(HOME, "fish.db");
  interface DayBucket {
    rounds: number;
    sayWordsOk: number;
    reactOk: number;
    sayMemeTotal: number;
    sayMemeOk: number;
    sayMemeNomatch: number;
    sayMemeCooldown: number;
    sayMemeOtherErr: number;
    sayMediaMeme: number;
    memeSearchTotal: number;
    memeSearchHit: number;
    memeSearchFallback: number;
    memeSearchEmpty: number;
  }
  const emptyDay = (): DayBucket => ({
    rounds: 0,
    sayWordsOk: 0,
    reactOk: 0,
    sayMemeTotal: 0,
    sayMemeOk: 0,
    sayMemeNomatch: 0,
    sayMemeCooldown: 0,
    sayMemeOtherErr: 0,
    sayMediaMeme: 0,
    memeSearchTotal: 0,
    memeSearchHit: 0,
    memeSearchFallback: 0,
    memeSearchEmpty: 0,
  });

  const byDay = new Map<string, DayBucket>();
  const dayOf = (d: string) => {
    let b = byDay.get(d);
    if (!b) {
      b = emptyDay();
      byDay.set(d, b);
    }
    return b;
  };
  for (let i = 0; i < days; i++) {
    dayOf(localDay(startDayMs + i * 86_400_000));
  }

  const sayMemeFails: { at: string; kw: string; err: string }[] = [];
  const memeEmpties: { at: string; args: unknown }[] = [];
  const topKeywords = new Map<string, number>();
  let toolSearchTotal = 0;
  let toolSearchMeme = 0;

  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const calls: { ts: number; name: string; id: string; args: Record<string, unknown> }[] = [];
      const results = new Map<string, { isError: boolean; text: string }>();
      const stmt = db.prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind') IN ('pi.assistant','pi.tool-result','pi.user','fish.outbound','fish.speaker_trace')",
      );
      for (const row of stmt.iterate() as Iterable<{ record: string }>) {
        const r = JSON.parse(row.record) as {
          kind: string;
          model?: { timestamp?: number; content?: { type?: string; name?: string; id?: string; arguments?: Record<string, unknown>; text?: string }[]; toolCallId?: string; isError?: boolean }[];
          data?: {
            at?: number;
            media?: string;
            key?: string;
            actions?: { kind?: string; ok?: boolean; memeToken?: string; memeCaption?: string }[];
            rejected?: { code?: string }[];
          };
        };
        if (r.kind === "pi.user") {
          const ts = r.model?.[0]?.timestamp;
          if (!ts || ts < startDayMs) continue;
          dayOf(localDay(ts)).rounds++;
        } else if (r.kind === "fish.speaker_trace") {
          const ts = r.data?.at;
          if (!ts || ts < startDayMs) continue;
          const d = dayOf(localDay(ts));
          for (const a of r.data?.actions ?? []) {
            if (a.kind === "text" && a.ok) d.sayWordsOk++;
            else if (a.kind === "react" && a.ok) d.reactOk++;
            else if (a.kind === "meme") {
              d.sayMemeTotal++;
              if (a.ok) {
                d.sayMemeOk++;
                const kw = a.memeToken || a.memeCaption || "";
                if (kw) topKeywords.set(kw, (topKeywords.get(kw) ?? 0) + 1);
              }
            }
          }
          for (const rej of r.data?.rejected ?? []) {
            if (rej.code === "say_meme_nomatch") {
              d.sayMemeTotal++;
              d.sayMemeNomatch++;
            } else if (rej.code === "say_meme_cooldown") {
              d.sayMemeTotal++;
              d.sayMemeCooldown++;
            }
          }
        } else if (r.kind === "pi.assistant") {
          const m = r.model?.[0];
          const ts = m?.timestamp;
          if (!ts || ts < startDayMs) continue;
          for (const c of m.content ?? []) {
            if (c.type === "toolCall" && c.name && c.id) {
              calls.push({ ts, name: c.name, id: c.id, args: c.arguments ?? {} });
            }
          }
        } else if (r.kind === "pi.tool-result") {
          const m = r.model?.[0];
          const ts = m?.timestamp;
          if (!ts || ts < startDayMs || !m.toolCallId) continue;
          const text = (m.content ?? [])
            .filter((x) => x.type === "text" && typeof x.text === "string")
            .map((x) => x.text!)
            .join(" ");
          results.set(m.toolCallId, { isError: Boolean(m.isError), text });
        }
      }

      for (const c of calls) {
        const d = dayOf(localDay(c.ts));
        const res = results.get(c.id);
        if (c.name === "say_words") {
          if (res && !res.isError) d.sayWordsOk++;
        } else if (c.name === "react") {
          if (res && !res.isError) d.reactOk++;
        } else if (c.name === "tool_search") {
          toolSearchTotal++;
          if (/meme|表情/i.test(JSON.stringify(c.args))) toolSearchMeme++;
        } else if (c.name === "say_media") {
          const media = String(c.args.media ?? "");
          if (media.startsWith("memes/") && res && !res.isError) d.sayMediaMeme++;
        } else if (c.name === "say_meme") {
          d.sayMemeTotal++;
          const kw = String(c.args.meme ?? "");
          if (res && !res.isError) {
            d.sayMemeOk++;
            if (kw) topKeywords.set(kw, (topKeywords.get(kw) ?? 0) + 1);
          } else if (res) {
            const cleanErr = res.text.replace(/<[^>]+>/g, "").trim();
            if (cleanErr.includes("没有贴这个关键词")) d.sayMemeNomatch++;
            else if (cleanErr.includes("刚用过")) d.sayMemeCooldown++;
            else d.sayMemeOtherErr++;
            sayMemeFails.push({ at: localTime(c.ts), kw, err: cleanErr.slice(0, 80) });
          }
        } else if (c.name === "meme") {
          d.memeSearchTotal++;
          if (res && !res.isError) {
            if (res.text.includes("档里没找到带")) {
              d.memeSearchFallback++;
            } else if (res.text.includes("这一档还没有图") || res.text.includes("在全库里没搜到图")) {
              d.memeSearchEmpty++;
              memeEmpties.push({ at: localTime(c.ts), args: c.args });
            } else if (res.text.includes("memes/")) {
              d.memeSearchHit++;
            }
          }
        }
      }
    } finally {
      db.close();
    }
  }

  const daily = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const sum = daily.reduce(
    (acc, [, b]) => {
      acc.rounds += b.rounds;
      acc.sayWordsOk += b.sayWordsOk;
      acc.reactOk += b.reactOk;
      acc.sayMemeTotal += b.sayMemeTotal;
      acc.sayMemeOk += b.sayMemeOk;
      acc.sayMemeNomatch += b.sayMemeNomatch;
      acc.sayMemeCooldown += b.sayMemeCooldown;
      acc.sayMemeOtherErr += b.sayMemeOtherErr;
      acc.sayMediaMeme += b.sayMediaMeme;
      acc.memeSearchTotal += b.memeSearchTotal;
      acc.memeSearchHit += b.memeSearchHit;
      acc.memeSearchFallback += b.memeSearchFallback;
      acc.memeSearchEmpty += b.memeSearchEmpty;
      return acc;
    },
    emptyDay(),
  );

  const report = {
    window: { days, from: startStr, to: todayStr },
    inventory: {
      total: index.length,
      vectorCovered: vecCovered,
      vectorModel: vecCache?.modelId ?? null,
      vectorDim: vecCache?.dimensions ?? null,
      dupTagEntries,
      moodDist,
    },
    totals: {
      ...sum,
      toolSearchTotal,
      toolSearchMeme,
      sayMemeSuccessRate: sum.sayMemeTotal > 0 ? +(sum.sayMemeOk / sum.sayMemeTotal).toFixed(4) : null,
      sayMemePerRoundRate: sum.rounds > 0 ? +(sum.sayMemeOk / sum.rounds).toFixed(4) : null,
    },
    daily: daily.map(([date, b]) => ({ date, ...b })),
    topKeywords: [...topKeywords.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
    recentSayMemeFails: sayMemeFails.slice(-10),
    recentMemeEmpties: memeEmpties.slice(-10),
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : "0.0%");
  console.log(`=== 表情包召回观测报表（近 ${days} 天：${startStr} ~ ${todayStr}）===`);
  console.log(
    `库存：${index.length} 张 | 向量缓存：${vecCovered}/${index.length} (${pct(vecCovered, index.length)})` +
      (vecCache?.modelId ? ` [${vecCache.modelId}/${vecCache.dimensions}d]` : " [未建]") +
      ` | 条目内重复 tag：${dupTagEntries}`,
  );
  console.log(
    `情绪分布：${Object.entries(moodDist)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}(${v})`)
      .join(" ")}`,
  );
  console.log(
    `总盘：轮次 ${sum.rounds} | say_words ${sum.sayWordsOk} | react ${sum.reactOk} | say_meme ${sum.sayMemeOk}/${sum.sayMemeTotal} (${pct(sum.sayMemeOk, sum.sayMemeTotal)}, 占轮次 ${pct(sum.sayMemeOk, sum.rounds)}) | say_media(memes/) ${sum.sayMediaMeme}`,
  );
  console.log(
    `检索：meme ${sum.memeSearchTotal} 次 (hit=${sum.memeSearchHit} fallback=${sum.memeSearchFallback} empty=${sum.memeSearchEmpty}) | tool_search(meme) ${toolSearchMeme}/${toolSearchTotal}`,
  );
  console.log("");
  console.log("日期       | 轮次 | 文字 | react | say_meme(成/总,缺/冷/他) | media图 | meme搜(中/退/空)");
  for (const [date, b] of daily) {
    console.log(
      `${date} | ${String(b.rounds).padStart(4)} | ${String(b.sayWordsOk).padStart(4)} | ${String(b.reactOk).padStart(5)} | ` +
        `${String(b.sayMemeOk).padStart(2)}/${String(b.sayMemeTotal).padEnd(2)} (${b.sayMemeNomatch}/${b.sayMemeCooldown}/${b.sayMemeOtherErr})`.padEnd(24) +
        ` | ${String(b.sayMediaMeme).padStart(7)} | ${b.memeSearchHit}/${b.memeSearchFallback}/${b.memeSearchEmpty}`,
    );
  }
  if (report.topKeywords.length > 0) {
    console.log("");
    console.log(
      `Top 关键词：${report.topKeywords.map(([k, v]) => `${k}(${v})`).join("、")}`,
    );
  }
  if (report.recentSayMemeFails.length > 0) {
    console.log("");
    console.log("最近 say_meme 失败：");
    for (const f of report.recentSayMemeFails) {
      console.log(`  ${f.at} kw="${f.kw}" -> ${f.err}`);
    }
  }
  if (report.recentMemeEmpties.length > 0) {
    console.log("");
    console.log("最近 meme 空召回：");
    for (const e of report.recentMemeEmpties) {
      console.log(`  ${e.at} ${JSON.stringify(e.args)}`);
    }
  }
}

function parseAuditArgs(args: string[]): { limit: number; json: boolean } {
  let limit = 30;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--limit") {
      const next = Number(args[i + 1]);
      if (Number.isFinite(next) && next >= 1 && next <= 500) {
        limit = Math.floor(next);
        i++;
      } else {
        console.error("--limit 需要 1–500 之间的整数");
        process.exit(1);
      }
    }
  }
  return { limit, json };
}

function runAudit(limit: number, asJson: boolean): void {
  const index = loadIndex();
  const shortEntries = index.filter((e) => Array.from((e.caption ?? "").trim()).length < 12);
  const noSepEntries = index.filter((e) => !/[｜|]/.test(e.caption ?? ""));
  const flagged = index.filter(
    (e) => Array.from((e.caption ?? "").trim()).length < 12 || !/[｜|]/.test(e.caption ?? ""),
  );

  const payload = {
    total: index.length,
    shortCaptionCount: shortEntries.length,
    missingPragmaticSeparatorCount: noSepEntries.length,
    flaggedCount: flagged.length,
    items: flagged.slice(0, limit).map((e) => ({
      file: e.file,
      length: Array.from((e.caption ?? "").trim()).length,
      hasSeparator: /[｜|]/.test(e.caption ?? ""),
      caption: e.caption,
      tags: e.tags,
    })),
  };

  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(
    `=== 表情包语用卡片巡检（只读）===\n总计：${payload.total} 张 | 短描述(<12字)：${payload.shortCaptionCount} 张 | 缺「｜」语用分隔：${payload.missingPragmaticSeparatorCount} 张 | 待补全：${payload.flaggedCount} 张`,
  );
  for (const item of payload.items) {
    const flags = [
      item.length < 12 ? `短(${item.length}字)` : "",
      !item.hasSeparator ? "缺｜" : "",
    ]
      .filter(Boolean)
      .join(",");
    console.log(`  [${flags}] ${item.file}  ${item.caption}  [${item.tags.join(" ")}]`);
  }
  if (payload.flaggedCount > limit) {
    console.log(`  …仅显示前 ${limit} 条（可用 --limit N 查看更多）`);
  }
}

const rawArgs = process.argv.slice(2);
const command = rawArgs[0] ?? "status";

if (command === "status") {
  const index = loadIndex();
  console.log(`库存 ${index.length} 张 · 索引 ${existsSync(INDEX) ? INDEX : "（还没有，等鱼收第一张）"}`);
  for (const entry of index.slice(-10)) {
    console.log(`  ${entry.file} ${entry.caption} [${entry.tags.join(" ")}]`);
  }
} else if (command === "report" || command === "--report") {
  const { days, json } = parseReportArgs(rawArgs.slice(1));
  runReport(days, json);
} else if (command === "audit" || command === "--audit") {
  const { limit, json } = parseAuditArgs(rawArgs.slice(1));
  runAudit(limit, json);
} else {
  console.error(`不认识的命令：${command}（支持 status / --report [--days N] [--json] / audit [--limit N] [--json]；入库请让鱼用 meme_add）`);
  process.exit(1);
}
