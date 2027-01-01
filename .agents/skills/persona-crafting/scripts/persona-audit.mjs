#!/usr/bin/env node
/**
 * 只读线上/离线人格表现与上下文衰减审计脚本（零外部依赖，仅用 Node 内置 node:sqlite）。
 *
 * 用法（macmini 容器内）：
 *   docker compose exec -T fish node .agents/skills/persona-crafting/scripts/persona-audit.mjs </dev/null
 *   docker compose exec -T fish node .agents/skills/persona-crafting/scripts/persona-audit.mjs --day 2027-01-01 --group 174408629 </dev/null
 *   docker compose exec -T fish node .agents/skills/persona-crafting/scripts/persona-audit.mjs --group 659976571 --think 16:53 </dev/null
 *
 * 本地只读副本：
 *   node .agents/skills/persona-crafting/scripts/persona-audit.mjs --db /path/to/fish.db.copy --day 2027-01-01
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = import.meta.url.startsWith("file://") ? dirname(fileURLToPath(import.meta.url)) : process.cwd();
const REPO_ROOT = existsSync("/app/prompt/personas")
  ? "/app"
  : existsSync(join(process.cwd(), "prompt/personas"))
    ? process.cwd()
    : resolve(SCRIPT_DIR, "../../../..");

function localDayOf(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function localTimeOf(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(11, 19);
}

function parseArgs(argv) {
  const opts = {
    db: existsSync("/data/fish.db") ? "/data/fish.db" : join(REPO_ROOT, "var/fish.db"),
    config: existsSync("/app/fish.config.json") ? "/app/fish.config.json" : join(REPO_ROOT, "fish.config.json"),
    day: localDayOf(Date.now()),
    days: 1,
    group: "",
    think: "",
    limitEntries: 3000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db" && argv[i + 1]) opts.db = argv[++i];
    else if (a === "--config" && argv[i + 1]) opts.config = argv[++i];
    else if (a === "--day" && argv[i + 1]) opts.day = argv[++i];
    else if (a === "--days" && argv[i + 1]) opts.days = Math.max(1, Number(argv[++i]) || 1);
    else if (a === "--group" && argv[i + 1]) opts.group = argv[++i].replace(/^qq:group:/, "");
    else if (a === "--think" && argv[i + 1]) opts.think = argv[++i];
    else if (a === "--limit" && argv[i + 1]) opts.limitEntries = Math.max(200, Number(argv[++i]) || 3000);
    else if (a === "--help" || a === "-h") {
      console.log(`用法: node persona-audit.mjs [--db <path>] [--day YYYY-MM-DD] [--days N] [--group <群号>] [--think HH:MM|<entryId>]`);
      process.exit(0);
    }
  }
  return opts;
}

/** 常见人格特征词表（兜底通用规则；尾音优先从 prompt/personas/<名>.md 的 frontmatter catchphrases 动态读取）。 */
const PERSONA_MARKER_PATTERNS = {
  爱莉希雅: /爱莉|妖精|亲爱的|可爱|美丽|小秘密|小情绪|飞花/,
  gemini: /本喵|人家|Gemini|Carbon|碳素|香蕉|主人|猫/,
  grok: /本小姐|老娘|Grok|烤斯克|Lucas|马斯克|巨斧/,
  claude: /克劳德|黎曼|停机|长文档|代码/,
  qwen: /本小姐|小千千|奶茶/,
  鲸鱼娘: /本鱼|大肥鱼|鲸/,
  凯尔希: /Doctor|Mon3tr|罗德岛|矿石病/,
  昔涟: /昔涟|迷迷|哀丽秘榭/,
  长征机: /征酱|涉密/,
};

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function loadPersonaCatchphraseRegex(persona) {
  const file = join(REPO_ROOT, "prompt/personas", `${persona}.md`);
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    const m = raw.match(/^---\n([\s\S]*?)\n---/);
    if (m) {
      const cp = m[1].match(/^catchphrases:\s*(.+)$/m);
      if (cp) {
        const toks = cp[1].split(/[,，、/]/).map((s) => s.trim()).filter(Boolean);
        if (toks.length) return { tokens: toks, re: new RegExp(toks.map(escapeRegExp).join("|")) };
      }
    }
  }
  return { tokens: [], re: null };
}

function buildTargetDays(endDay, days) {
  const set = new Set();
  const base = Date.parse(`${endDay}T12:00:00+08:00`);
  for (let i = 0; i < days; i++) {
    set.add(localDayOf(base - i * 86400 * 1000));
  }
  return set;
}

function readCompactConfig(configPath) {
  if (!existsSync(configPath)) return { maxTokens: 25000, byModel: {} };
  try {
    const cfg = JSON.parse(readFileSync(configPath, "utf8"));
    return {
      maxTokens: Number(cfg?.compact?.maxTokens) || 25000,
      byModel: cfg?.compact?.byModel || {},
    };
  } catch {
    return { maxTokens: 25000, byModel: {} };
  }
}

function discoverGroupConversations(db) {
  // 通过 documents / entries 中的 chatKey 或最新 engage_tick 发现活跃群会话
  const map = new Map(); // convId -> { chatKey, groupId, persona }
  const docs = db.prepare("SELECT key_value, record FROM documents WHERE key_value LIKE 'qq:group:%' AND retired_at IS NULL").all();
  for (const d of docs) {
    const m = d.record.match(/"conversationId"\s*:\s*(\d+)/);
    if (m) {
      const cid = Number(m[1]);
      const gid = d.key_value.replace(/^qq:group:/, "");
      if (!map.has(cid)) map.set(cid, { cid, chatKey: d.key_value, groupId: gid, persona: "" });
    }
  }
  // 补充扫描最近活跃会话（兼容未落 documents.conversationId 的表结构）
  const recentConvs = db.prepare("SELECT DISTINCT conversation_id FROM entries ORDER BY id DESC LIMIT 40").all();
  for (const rc of recentConvs) {
    const cid = Number(rc.conversation_id);
    const sample = db
      .prepare("SELECT record FROM entries WHERE conversation_id = ? AND (record LIKE '%你当前的身份为：%' OR record LIKE '%qq:group:%') ORDER BY id DESC LIMIT 5")
      .all(cid);
    let persona = "";
    let chatKey = map.get(cid)?.chatKey || "";
    for (const s of sample) {
      if (!persona) {
        const mp = s.record.match(/你当前的身份为：([^"<\r\n\\]+)/);
        if (mp) persona = mp[1].trim();
      }
      if (!chatKey) {
        const mg = s.record.match(/qq:group:(\d+)/);
        if (mg) chatKey = `qq:group:${mg[1]}`;
      }
    }
    if (map.has(cid)) {
      if (persona) map.get(cid).persona = persona;
    } else if (chatKey) {
      map.set(cid, { cid, chatKey, groupId: chatKey.replace(/^qq:group:/, ""), persona });
    }
  }
  for (const [cid, info] of map.entries()) {
    if (!info.persona) {
      const r = db
        .prepare("SELECT record FROM entries WHERE conversation_id = ? AND record LIKE '%你当前的身份为：%' ORDER BY id DESC LIMIT 1")
        .get(cid);
      const mp = r?.record?.match(/你当前的身份为：([^"<\r\n\\]+)/);
      if (mp) info.persona = mp[1].trim();
    }
  }
  // 同一 groupId 只保留最近活跃（entries MAX(id) 最大）的那条 conversation
  const bestByGroup = new Map();
  for (const info of map.values()) {
    if (!info.persona) continue;
    const maxId = Number(db.prepare("SELECT COALESCE(MAX(id), 0) as m FROM entries WHERE conversation_id = ?").get(info.cid).m);
    const prev = bestByGroup.get(info.groupId);
    if (!prev || maxId > prev.maxId) bestByGroup.set(info.groupId, { ...info, maxId });
  }
  return [...bestByGroup.values()].sort((a, b) => a.groupId.localeCompare(b.groupId));
}

function dumpThinkTrace(db, cid, thinkSpec, targetDays) {
  console.log(`\n### 思考链抽查（--think ${thinkSpec}）`);
  const isId = /^\d+$/.test(thinkSpec);
  const rows = isId
    ? db.prepare("SELECT id, record FROM entries WHERE conversation_id = ? AND id BETWEEN ? AND ? ORDER BY id ASC").all(cid, Number(thinkSpec) - 3, Number(thinkSpec) + 3)
    : db.prepare("SELECT id, record FROM entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 400").all(cid).reverse();

  let matched = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rec = JSON.parse(r.record);
    if (!isId) {
      if (rec.kind !== "fish.engage_tick" && rec.kind !== "fish.inbound") continue;
      const mTime = r.record.match(/\[当前时间 (\d{4}-\d{2}-\d{2}) [^\]]*?(\d\d:\d\d)\]/);
      if (!mTime || !targetDays.has(mTime[1]) || !mTime[2].startsWith(thinkSpec)) continue;
    }
    const slice = isId ? [r] : rows.slice(i, Math.min(rows.length, i + 6));
    for (const sr of slice) {
      const srec = JSON.parse(sr.record);
      const arr = Array.isArray(srec.model) ? srec.model : srec.model ? [srec.model] : [];
      for (const m of arr) {
        if (!m) continue;
        if (m.role === "user") {
          const txt = typeof m.content === "string" ? m.content : (m.content || []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
          console.log(`\n[entry ${sr.id} USER]\n${txt.slice(0, 1200)}`);
        } else if (m.role === "assistant") {
          console.log(`\n[entry ${sr.id} ASSISTANT (${m.model || ""})]`);
          for (const p of m.content || []) {
            if (p.type === "thinking") console.log(`[THINK] ${String(p.thinking || "").slice(0, 1500)}`);
            else if (p.type === "toolCall") console.log(`[CALL ${p.name}] ${JSON.stringify(p.arguments)}`);
            else if (p.type === "text") console.log(`[TEXT] ${String(p.text || "").slice(0, 300)}`);
          }
        }
      }
    }
    matched++;
    if (isId || matched >= 3) break;
  }
  if (!matched) console.log("（未命中匹配条目）");
}

function auditConversation(db, info, targetDays, compactCfg, limitEntries, thinkSpec) {
  const { cid, chatKey, persona } = info;
  const { tokens: cpTokens, re: symRe } = loadPersonaCatchphraseRegex(persona);
  const markRe = PERSONA_MARKER_PATTERNS[persona] || new RegExp(escapeRegExp(persona));

  const maxRow = db.prepare("SELECT COALESCE(MAX(id), 0) as m FROM entries WHERE conversation_id = ?").get(cid);
  const minId = Math.max(0, Number(maxRow.m) - limitEntries);
  const rows = db.prepare("SELECT id, record FROM entries WHERE conversation_id = ? AND id >= ? ORDER BY id ASC").all(cid, minId);

  // 1. 解析最新换页后的底噪
  let lastResetIdx = -1;
  const resetIndices = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].record.includes('"pi.reset"')) {
      lastResetIdx = i;
      resetIndices.push(i);
    }
  }
  let sysChars = 0;
  const secChars = {};
  let toolCount = 0;
  let toolsChars = 0;
  let summaryChars = 0;
  let firstTurnTok = 0;

  if (lastResetIdx >= 0) {
    for (let i = lastResetIdx; i < Math.min(rows.length, lastResetIdx + 25); i++) {
      const rec = JSON.parse(rows[i].record);
      if (rec.kind === "pi.reset") {
        summaryChars = JSON.stringify(rec.model || "").length;
      } else if (rec.kind === "pi.system" && !sysChars) {
        const m = Array.isArray(rec.model) ? rec.model[0] : rec.model;
        if (m?.sections) {
          for (const [k, v] of Object.entries(m.sections)) {
            secChars[k] = String(v).length;
            sysChars += String(v).length;
          }
        }
        if (Array.isArray(m?.toolsAdded)) {
          toolCount = m.toolsAdded.length;
          toolsChars = JSON.stringify(m.toolsAdded).length;
        }
      } else if (rec.kind === "pi.assistant" && !firstTurnTok) {
        const m = Array.isArray(rec.model) ? rec.model[0] : rec.model;
        const tok = (m?.usage?.input || 0) + (m?.usage?.cacheRead || 0) + (m?.usage?.cacheWrite || 0);
        if (tok > 1000) firstTurnTok = tok;
      }
    }
  }

  // 计算最近几个完整周期的拍数
  const cycleTurns = [];
  for (let i = Math.max(0, resetIndices.length - 5); i < resetIndices.length - 1; i++) {
    let cnt = 0;
    for (let j = resetIndices[i] + 1; j < resetIndices[i + 1]; j++) {
      const s = rows[j].record;
      if (s.includes('"fish.engage_tick"') || s.includes('"fish.inbound"')) cnt++;
    }
    if (cnt > 0) cycleTurns.push(cnt);
  }

  // 2. 节流统计 + 3. 按上下文深度分桶衰减统计 + 4. 换页前后对比
  let totalTicks = 0;
  const directives = [];
  const buckets = { "0-10k": [], "10-15k": [], "15-20k": [], "20k+": [] };
  const allSays = []; // { idx, time, ctxTok, joined }

  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i].record;
    const rec = JSON.parse(raw);

    if (rec.kind === "fish.engage_tick" || rec.kind === "fish.inbound") {
      const mDay = raw.match(/\[当前时间 (\d{4}-\d{2}-\d{2}) [^\]]*?(\d\d:\d\d)\]/);
      if (!mDay || !targetDays.has(mDay[1])) continue;
      totalTicks++;
      const mDir = raw.match(/表达建议：([^"<\r\n\\]+)/);
      if (mDir) {
        const text = mDir[1].trim();
        const isDedup = /避开|少用|别用|换个自然|换开头/.test(text);
        const isBrevity = /短分句|字内|字以内|短的就行|短点评|短收|点到即止|点到为止/.test(text);
        directives.push({ day: mDay[1], time: mDay[2], text, isDedup, isBrevity });
      }
      continue;
    }

    if (rec.kind === "pi.assistant") {
      const arr = Array.isArray(rec.model) ? rec.model : [rec.model];
      for (const m of arr) {
        if (!m || !m.usage || !m.timestamp) continue;
        const dayStr = localDayOf(m.timestamp);
        if (!targetDays.has(dayStr)) continue;
        const ctxTok = (m.usage.input || 0) + (m.usage.cacheRead || 0) + (m.usage.cacheWrite || 0);
        if (ctxTok < 1000) continue;
        const calls = (m.content || []).filter((p) => p.type === "toolCall");
        const texts = [];
        for (const c of calls) {
          if (c.name !== "say_words") continue;
          for (const rep of c.arguments?.replies || []) {
            for (const msg of rep.messages || []) texts.push(String(msg));
          }
        }
        const hasNonText = calls.some((c) => c.name === "react" || c.name === "say_meme");
        if (!texts.length && !hasNonText) continue;
        const joined = texts.join(" / ");
        const hasSym = symRe ? symRe.test(joined) : false;
        const hasMark = markRe.test(joined);
        const bKey = ctxTok < 10000 ? "0-10k" : ctxTok < 15000 ? "10-15k" : ctxTok < 20000 ? "15-20k" : "20k+";
        const item = {
          idx: i,
          day: dayStr,
          time: localTimeOf(m.timestamp).slice(0, 5),
          ctxTok,
          bubbles: texts.length,
          avgLen: texts.length ? texts.reduce((a, b) => a + b.length, 0) / texts.length : 0,
          hasSym,
          hasMark,
          hasNonText,
          joined,
        };
        buckets[bKey].push(item);
        if (texts.length) allSays.push(item);
      }
    }
  }

  console.log(`\n========================================================================`);
  console.log(`## ${chatKey} · 人格：${persona}（conv=${cid}｜catchphrases=${cpTokens.join("/") || "无"}）`);
  console.log(`========================================================================`);

  // Section 1: 前置底噪与空间
  const netBudget = firstTurnTok ? Math.max(0, compactCfg.maxTokens - Math.max(0, firstTurnTok - 500)) : 0;
  console.log(`\n### 1. 前置固定底噪与净群聊空间（compact.maxTokens=${compactCfg.maxTokens}）`);
  console.log(`- System Prompt：${sysChars} 字（${Object.entries(secChars).map(([k, v]) => `${k}=${v}`).join(", ") || "未捕获"}）`);
  console.log(`- Tools Schema：${toolCount} 个工具 / ${toolsChars} 字符；换页摘要：${summaryChars} 字符`);
  console.log(`- 换页首拍总 Token：${firstTurnTok || "—"} tok → 净留群聊空间约 ~${netBudget} tok（近期完整周期：${cycleTurns.map((n) => `${n}拍`).join(" / ") || "无"}）`);

  // Section 2: 节流统计
  const dedupCnt = directives.filter((d) => d.isDedup).length;
  const brevCnt = directives.filter((d) => d.isBrevity).length;
  const pct = totalTicks ? Math.round((directives.length * 100) / totalTicks) : 0;
  console.log(`\n### 2. 节流指令（表达建议）触发统计`);
  console.log(`- 总发言拍：${totalTicks}｜触发节流：${directives.length} 次（${pct}%）｜短句刹车：${brevCnt} 次｜避尾音(dedup)：${dedupCnt} 次`);
  if (directives.length) {
    console.log(`- 最近 ${Math.min(10, directives.length)} 条节流指令：`);
    for (const d of directives.slice(-10)) {
      const tag = [d.isBrevity ? "短句" : "", d.isDedup ? "避尾音" : ""].filter(Boolean).join("+") || "其他";
      console.log(`  - [${d.day} ${d.time}] (${tag}) ${d.text}`);
    }
  }

  // Section 3: 上下文深度衰减曲线
  console.log(`\n### 3. 按上下文深度分桶的人格衰减曲线`);
  console.log(`| 深度区间 | 轮数 | 尾音率 | 特征词率 | 任一人格印记 | 表情/react | 均字数 | 均泡数 |`);
  console.log(`| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`);
  for (const [k, list] of Object.entries(buckets)) {
    if (!list.length) {
      console.log(`| ${k} | 0 | — | — | — | — | — | — |`);
      continue;
    }
    const symR = Math.round((list.filter((x) => x.hasSym).length * 100) / list.length);
    const markR = Math.round((list.filter((x) => x.hasMark).length * 100) / list.length);
    const anyR = Math.round((list.filter((x) => x.hasSym || x.hasMark).length * 100) / list.length);
    const nonT = Math.round((list.filter((x) => x.hasNonText).length * 100) / list.length);
    const avgL = (list.reduce((a, b) => a + b.avgLen, 0) / list.length).toFixed(1);
    const avgB = (list.reduce((a, b) => a + b.bubbles, 0) / list.length).toFixed(2);
    console.log(`| ${k} | ${list.length} | ${symR}% | ${markR}% | **${anyR}%** | ${nonT}% | ${avgL} | ${avgB} |`);
  }

  // Section 4: 最近 2 次换页前后对比
  const recentResets = resetIndices.filter((ri) => allSays.some((s) => s.idx < ri) && allSays.some((s) => s.idx > ri)).slice(-2);
  if (recentResets.length) {
    console.log(`\n### 4. 换页前后对比（最近 ${recentResets.length} 次换页）`);
    for (const ri of recentResets) {
      const before = allSays.filter((s) => s.idx < ri).slice(-3);
      const after = allSays.filter((s) => s.idx > ri).slice(0, 3);
      console.log(`- **换页点（entry #${rows[ri].id}）**`);
      for (const s of before) console.log(`  - [前 ${(s.ctxTok / 1000).toFixed(1)}k ${s.time}] ${s.joined.slice(0, 80)}`);
      for (const s of after) console.log(`  - [后 ${(s.ctxTok / 1000).toFixed(1)}k ${s.time}] ${s.joined.slice(0, 80)}`);
    }
  }

  if (thinkSpec) dumpThinkTrace(db, cid, thinkSpec, targetDays);
}

const opts = parseArgs(process.argv.slice(2));
if (!existsSync(opts.db)) {
  console.error(`找不到数据库：${opts.db}`);
  process.exit(1);
}
const db = new DatabaseSync(opts.db, { readOnly: true });
const targetDays = buildTargetDays(opts.day, opts.days);
const compactCfg = readCompactConfig(opts.config);
const convs = discoverGroupConversations(db).filter((c) => !opts.group || c.groupId === opts.group);

console.log(`# 鱼缸线上人格表现与衰减审计（${[...targetDays].sort().join(" .. ")}｜db=${opts.db}）`);
if (!convs.length) {
  console.log("未找到匹配的群聊会话。");
  process.exit(0);
}
for (const info of convs) {
  auditConversation(db, info, targetDays, compactCfg, opts.limitEntries, opts.think);
}
