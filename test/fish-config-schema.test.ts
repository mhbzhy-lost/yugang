/**
 * fish.config.json 校验底座（pi-schema 声明式）：checkBySchema / checkSoftObjectBlock / coerceNumericInput /
 * findCredentialKey 的契约，以及 engage / ammo / news / video / drawRemote / slang / asr 七个软校验块迁到新底座后
 * 既有文案、合并语义与 config 工具点路径拦截 100% 不变。
 *
 * 参照 test/slang-config.test.ts，在首次 import 业务模块前将 YUGANG_FISH_CONFIG 指到临时目录，绝不碰仓库根的 fish.config.json。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-fish-config-schema-"));
const CONFIG_PATH = join(WORK, "fish.config.json");
process.env.YUGANG_FISH_CONFIG = CONFIG_PATH;

const {
  checkBySchema,
  checkSoftObjectBlock,
  coerceNumericInput,
  findCredentialKey,
} = await import("../src/fish-config-schema.ts");
const {
  AMMO_DEFAULTS,
  ASR_DEFAULTS,
  ENGAGE_DEFAULTS,
  FISH_CONFIG_FIELDS,
  NEWS_DEFAULTS,
  SCREENSHOT_DEFAULTS,
  STYLE_DEFAULTS,
  VIDEO_AUDIO_MAX_SECONDS_MAX,
  VIDEO_AUDIO_MAX_SECONDS_MIN,
  VIDEO_DEFAULTS,
  engageSettingsOf,
  loadFishConfig,
  styleTuningOf,
} = await import("../src/fish-config.ts");
const { FISH_CONFIG_PATH } = await import("../src/paths.ts");

/**
 * config 工具链路（set 拒盘 / 落盘）只做运行时验证：它的闭包穿过 src/tools/** 的历史 strict 告警，不进类型检查根集合
 * （与 test/slang-config.test.ts / test/draw-config.test.ts 同款），所以经运行时 URL 动态加载而非静态 import，
 * 否则 tsc 会顺着它把整个 tools 闭包拉进本文件的类型检查。
 */
const runtimeModule = (rel: string): Promise<any> => import(new URL(rel, import.meta.url).href);
const { loadPrompts } = await runtimeModule("../src/prompt/index.ts");
const { loadToolManifests } = await runtimeModule("../src/tools/manifest.ts");
const { mergeToolMessages } = await runtimeModule("../src/tools/loader.ts");
const { createConfigTool } = await runtimeModule("../src/tools/config/tool.ts");
const { bool, int, num, oneOf, str, arr } = await import("@earendil-works/pi-schema");
delete process.env.YUGANG_FISH_CONFIG;

after(() => rmSync(WORK, { recursive: true, force: true }));

type FieldCheck<T = unknown> = import("../src/fish-config.ts").FieldCheck<T>;
type EngageConfig = import("../src/fish-config.ts").EngageConfig;
type NewsConfig = import("../src/fish-config.ts").NewsConfig;

function spec(name: string) {
  const found = FISH_CONFIG_FIELDS.find((field) => field.name === name);
  assert.ok(found, `FISH_CONFIG_FIELDS 里没有 ${name}`);
  return found;
}

function rejectReason(result: FieldCheck): string {
  assert.equal(result.ok, false, `应当拒绝：${JSON.stringify(result)}`);
  return (result as Extract<FieldCheck, { ok: false }>).reason;
}

function okValue<T>(result: FieldCheck<T> | FieldCheck): T {
  assert.ok(result.ok, `应当合法：${JSON.stringify(result)}`);
  return (result as Extract<FieldCheck<T>, { ok: true }>).value;
}

/** 演示块：和真实块同款语义（布尔 / 数字串兼容 + 向下取整 / 字符串数组 / 整块至少一个合法字段）。 */
interface DemoConfig {
  enabled: boolean;
  seconds: number;
  tags: string[];
}
const DEMO_DEFAULTS: DemoConfig = { enabled: true, seconds: 6, tags: ["a"] };
function makeDemoCheck(options: { requireAtLeastOne?: boolean; scanCredentials?: boolean; notObjectReason?: string } = {}) {
  return checkSoftObjectBlock<DemoConfig>("demo", {
    enabled: { schema: bool(), reason: "demo.enabled 必须是 true/false" },
    seconds: {
      schema: num({ minimum: 0, maximum: 60 }),
      reason: "demo.seconds 必须在 0–60，已回默认",
      preprocess: coerceNumericInput,
      normalize: Math.floor,
    },
    tags: { schema: arr(str()), reason: "demo.tags 必须是字符串数组" },
  }, {
    finalize: (partial) => ({ ...DEMO_DEFAULTS, ...partial }),
    ...(options.requireAtLeastOne
      ? { requireAtLeastOne: { emptyReason: "demo 至少要有一个合法参数", withProblemsPrefix: "demo 至少要有一个合法参数" } }
      : {}),
    ...(options.scanCredentials ? { scanCredentials: true } : {}),
    ...(options.notObjectReason ? { notObjectReason: options.notObjectReason } : {}),
  });
}

test("coerceNumericInput：只转非空数字串，空串/空白/非数字串原样交给 pi-schema 拒绝", () => {
  assert.equal(coerceNumericInput("10"), 10);
  assert.equal(coerceNumericInput(" 12.5 "), 12.5);
  assert.equal(coerceNumericInput("1e3"), 1000);
  assert.equal(coerceNumericInput(""), "");
  assert.equal(coerceNumericInput("   "), "   ");
  assert.ok(Number.isNaN(coerceNumericInput("abc") as number));
  assert.equal(coerceNumericInput(7), 7);
  assert.equal(coerceNumericInput(true), true);
  assert.equal(coerceNumericInput(null), null);
  assert.deepEqual(coerceNumericInput([1]), [1]);
});

test("checkBySchema：bool / int / num(+coerce+floor) / oneOf 的接受与拒绝都报同一个中文 reason", () => {
  const checkBool = checkBySchema(bool(), "flag 必须是 true/false");
  assert.deepEqual(checkBool(true), { ok: true, value: true });
  assert.deepEqual(checkBool(false), { ok: true, value: false });
  for (const bad of ["true", 1, 0, null, "", {}, []]) assert.deepEqual(checkBool(bad), { ok: false, reason: "flag 必须是 true/false" });

  const checkInt = checkBySchema(int({ minimum: 1, maximum: 30 }), "steps 必须是 1–30 的整数", { preprocess: coerceNumericInput });
  assert.deepEqual(checkInt(12), { ok: true, value: 12 });
  assert.deepEqual(checkInt(12.0), { ok: true, value: 12 });
  assert.deepEqual(checkInt("12"), { ok: true, value: 12 }, "数字串兼容");
  for (const bad of [12.5, "12.5", 0, 31, -1, "", "abc", null, true]) {
    assert.deepEqual(checkInt(bad), { ok: false, reason: "steps 必须是 1–30 的整数" }, `应拒绝 ${JSON.stringify(bad)}`);
  }

  const checkSeconds = checkBySchema(num({ minimum: 15, maximum: 3600 }), "freeSeconds 必须在 15–3600", {
    preprocess: coerceNumericInput,
    normalize: Math.floor,
  });
  assert.deepEqual(checkSeconds("60"), { ok: true, value: 60 }, "数字串 → 向下取整后的数");
  assert.deepEqual(checkSeconds(3600), { ok: true, value: 3600 });
  for (const bad of ["", "   ", "abc", null, true, 14.9, 3600.1, NaN, Infinity]) {
    assert.deepEqual(checkSeconds(bad), { ok: false, reason: "freeSeconds 必须在 15–3600" }, `应拒绝 ${JSON.stringify(bad)}`);
  }

  const checkChance = checkBySchema(num({ minimum: 0, maximum: 20 }), "size 必须在 0–20", { preprocess: coerceNumericInput, normalize: Math.floor });
  assert.deepEqual(checkChance(7.9), { ok: true, value: 7 }, "小数向下取整");
  assert.deepEqual(checkChance("7.9"), { ok: true, value: 7 });
  assert.deepEqual(checkChance(""), { ok: false, reason: "size 必须在 0–20" }, "空串不得被转成 0");
  assert.deepEqual(checkChance("abc"), { ok: false, reason: "size 必须在 0–20" });

  const checkEnum = checkBySchema(oneOf(["gpt", "wan"]), "provider 仅支持 gpt / wan");
  assert.deepEqual(checkEnum("gpt"), { ok: true, value: "gpt" });
  for (const bad of ["GPT", "dalle", 1, null, undefined, true]) {
    assert.deepEqual(checkEnum(bad), { ok: false, reason: "provider 仅支持 gpt / wan" }, `应拒绝 ${JSON.stringify(bad)}`);
  }

  // FieldCheck 升级为默认泛型后，带类型的值与无参引用都能直接标注
  const typed: FieldCheck<boolean> = checkBool(true);
  const loose: FieldCheck = checkBool(true);
  if (typed.ok) assert.equal(typeof typed.value, "boolean");
  if (loose.ok) assert.equal(typeof loose.value, "boolean");
});

test("checkSoftObjectBlock：finalize 完整合并默认对象，未知键告警但不阻断合法键，零字段时无 problems", () => {
  const check = makeDemoCheck();
  const mixed = check({ enabled: false, seconds: "30", extra: 1 });
  assert.deepEqual(mixed, {
    ok: true,
    value: { ...DEMO_DEFAULTS, enabled: false, seconds: 30 },
    problems: ["demo.extra 不是受控字段，已忽略"],
  });
  assert.deepEqual(check({}), { ok: true, value: DEMO_DEFAULTS }, "零字段：返回完整默认对象且不带 problems 键");
  assert.deepEqual(check({ tags: [] }), { ok: true, value: { ...DEMO_DEFAULTS, tags: [] } }, "空数组是显式合法值");
  assert.deepEqual(check({ seconds: 7.9 }), { ok: true, value: { ...DEMO_DEFAULTS, seconds: 7 } });
  assert.deepEqual(check(undefined), { ok: false, reason: "demo 必须是对象" });
  for (const bad of [null, "x", 7, true, []]) assert.deepEqual(check(bad), { ok: false, reason: "demo 必须是对象" });
  assert.deepEqual(
    makeDemoCheck({ notObjectReason: "demo 形状不对" })([]),
    { ok: false, reason: "demo 形状不对" },
    "notObjectReason 可覆盖非对象文案",
  );
});

test("checkSoftObjectBlock：告警带完整点路径；requireAtLeastOne 零有效时把明细用「；」拼进括号", () => {
  const check = makeDemoCheck({ requireAtLeastOne: true });
  const partial = check({ enabled: true, seconds: 999, extra: 1 });
  assert.deepEqual(partial, {
    ok: true,
    value: { ...DEMO_DEFAULTS, enabled: true },
    problems: ["demo.seconds 必须在 0–60，已回默认", "demo.extra 不是受控字段，已忽略"],
  });
  assert.deepEqual(
    check({ seconds: 999, tags: "x", extra: 1 }),
    {
      ok: false,
      reason: "demo 至少要有一个合法参数（demo.seconds 必须在 0–60，已回默认；demo.tags 必须是字符串数组；demo.extra 不是受控字段，已忽略）",
    },
    "全非法：前缀 + 括号内按字段顺序用「；」拼接全部明细",
  );
  assert.deepEqual(check({ extra: 1 }), { ok: false, reason: "demo 至少要有一个合法参数（demo.extra 不是受控字段，已忽略）" });
  assert.deepEqual(check({}), { ok: false, reason: "demo 至少要有一个合法参数" }, "零字段且零告警：报 emptyReason");
  assert.deepEqual(
    makeDemoCheck()({ seconds: 999 }),
    { ok: true, value: DEMO_DEFAULTS, problems: ["demo.seconds 必须在 0–60，已回默认"] },
    "未设 requireAtLeastOne 时零有效字段照常 finalize",
  );

  // customFields 钩子拿到块名前缀，自己拼精确子路径告警；返回 valid=false 时不计入有效字段
  const seen: string[] = [];
  const withCustom = checkSoftObjectBlock<DemoConfig>("demo", {
    enabled: { schema: bool(), reason: "demo.enabled 必须是 true/false" },
    seconds: { schema: num({ minimum: 0, maximum: 60 }), reason: "demo.seconds 必须在 0–60，已回默认" },
    tags: { schema: arr(str()), reason: "demo.tags 必须是字符串数组" },
  }, {
    finalize: (partial) => ({ ...DEMO_DEFAULTS, ...partial }),
    requireAtLeastOne: { emptyReason: "demo 至少要有一个合法参数", withProblemsPrefix: "demo 至少要有一个合法参数" },
    customFields: {
      tags: (raw, prefix, problems) => {
        seen.push(prefix);
        if (!Array.isArray(raw)) {
          problems.push(`${prefix} 必须是数组，已回默认`);
          return { valid: false };
        }
        const kept = raw.filter((item): item is string => typeof item === "string" && item.trim() !== "");
        for (const item of raw) if (typeof item !== "string" || item.trim() === "") problems.push(`${prefix}[${raw.indexOf(item)}] 非法，已剔除`);
        return kept.length === 0 ? { valid: false } : { valid: true, value: kept };
      },
    },
  });
  assert.deepEqual(withCustom({ tags: ["a", 42] }), { ok: true, value: { ...DEMO_DEFAULTS, tags: ["a"] }, problems: ["demo.tags[1] 非法，已剔除"] });
  assert.deepEqual(seen, ["demo.tags"], "钩子前缀 = 块名.字段名");
  assert.deepEqual(withCustom({ tags: 42 }), { ok: false, reason: "demo 至少要有一个合法参数（demo.tags 必须是数组，已回默认）" });
  assert.deepEqual(withCustom({ enabled: true, tags: 42 }), {
    ok: true,
    value: { ...DEMO_DEFAULTS, enabled: true },
    problems: ["demo.tags 必须是数组，已回默认"],
  });
});

test("checkSoftObjectBlock：凭据红线先于形状校验整块拒绝；findCredentialKey 深度 16 封顶", () => {
  const check = makeDemoCheck({ requireAtLeastOne: true, scanCredentials: true });
  assert.deepEqual(
    check({ apiKey: 123 }),
    { ok: false, reason: "demo.apiKey 不得写入 fish.config.json，凭据放 config/auth.json" },
    "即使没有任何合法字段、apiKey 也不是受控键，仍优先报凭据红线而非「至少一个合法参数」",
  );
  assert.deepEqual(
    check({ enabled: true, tags: ["x"], nested: { models: { API_KEY: "k" } } }),
    { ok: false, reason: "demo.nested.models.API_KEY 不得写入 fish.config.json，凭据放 config/auth.json" },
    "任意深度、大小写不敏感",
  );
  assert.equal(check({ enabled: true, tags: ["key"] }).ok, true, "值里出现凭据词不算，只看键名");
  // 数组元素里的对象同样下探：嵌在数组里的凭据键不能绕过整块拒绝（旧实现遇数组停止递归）
  assert.equal(findCredentialKey({ models: [{ apiKey: "sk-x" }] }, "demo"), "demo.models.0.apiKey");
  assert.equal(findCredentialKey({ list: [{ nested: { token: "t" } }] }, "demo"), "demo.list.0.nested.token");
  assert.equal(
    rejectReason(check({ enabled: true, tags: [], extra: [{ apiKey: "sk-..." }] })),
    "demo.extra.0.apiKey 不得写入 fish.config.json，凭据放 config/auth.json",
    "未知数组键内含凭据样键名同样整块拒绝",
  );
  assert.equal(
    rejectReason(spec("drawRemote").check({ enabled: true, extra: [{ apiKey: "sk-..." }] })),
    "drawRemote.extra.0.apiKey 不得写入 fish.config.json，凭据放 config/auth.json",
    "真实块同款：数组嵌套的凭据键不能绕过 drawRemote 红线",
  );

  assert.equal(findCredentialKey({ models: { apiKey: 1 } }, "drawRemote"), "drawRemote.models.apiKey");
  assert.equal(findCredentialKey({ x: { refresh: "r" } }, "slang"), "slang.x.refresh");
  assert.equal(findCredentialKey({ access_token: 1 }, "slang"), "slang.access_token");
  assert.equal(findCredentialKey({}, "slang"), undefined);
  assert.equal(findCredentialKey({ enabled: true, models: { gpt: "g" } }, "slang"), undefined);
  for (const notObject of [null, undefined, "apiKey", 42, true, ["apiKey"]]) assert.equal(findCredentialKey(notObject, "slang"), undefined);

  const wrap = (levels: number) => {
    let node: Record<string, unknown> = { secret: "s" };
    for (let i = 0; i < levels; i += 1) node = { n: node };
    return node;
  };
  assert.equal(findCredentialKey(wrap(16), "demo"), `demo.${Array(16).fill("n").join(".")}.secret`, "第 16 层仍能找到");
  assert.equal(findCredentialKey(wrap(17), "demo"), undefined, "第 17 层封顶不再下探");
  assert.equal(findCredentialKey(wrap(17), "demo", 1), undefined, "depth 可显式给起始深度");
  assert.equal(check({ enabled: true, nested: wrap(17) }).ok, true, "超过封顶深度的凭据样键不触发整块拒绝");
});

test("六个软校验块迁到 checkSoftObjectBlock 后：合并语义、点路径文案与「，已回默认」差异原样保留", () => {
  const engage = spec("engage").check({ freeSeconds: 10, byGroup: { "123": { freeSeconds: 2000 }, "abc": { freeSeconds: 60 } } });
  assert.deepEqual(engage, {
    ok: true,
    value: { ...ENGAGE_DEFAULTS, byGroup: { "123": { freeSeconds: 2000 } } },
    problems: ["engage.freeSeconds 必须在 15–3600，已回默认", "engage.byGroup.abc 不是群号，已剔除"],
  });
  assert.equal(rejectReason(spec("engage").check({ freeSeconds: "x" })), "engage 至少要有一个合法参数（engage.freeSeconds 必须在 15–3600，已回默认）");
  assert.equal(rejectReason(spec("engage").check([])), "engage 必须是对象");
  const parsedEngage = okValue(spec("engage").check({ freeBrowsePerHour: "1.5", freeSeconds: "61.9" })) as EngageConfig;
  assert.equal(parsedEngage.freeBrowsePerHour, 1.5);
  assert.equal(parsedEngage.freeSeconds, 61);

  const ammo = spec("ammo").check({ slots: ["09:00", "bad", "09:00"], dailyBudget: 5 });
  assert.deepEqual(ammo, {
    ok: true,
    value: { ...AMMO_DEFAULTS, slots: ["09:00"] },
    problems: ["ammo.slots 必须是 HH:MM 时点，该时点已忽略", "ammo.dailyBudget 必须在 10–500，已回默认"],
  });
  assert.deepEqual(spec("ammo").check({ slots: [] }), { ok: true, value: { ...AMMO_DEFAULTS, slots: [] } }, "空表合法");
  assert.equal(
    rejectReason(spec("ammo").check({ slots: "09:00", ttlHours: 0 })),
    "ammo 至少要有一个合法参数（ammo.slots 必须是 HH:MM 数组，已回默认；ammo.ttlHours 必须在 1–168，已回默认）",
  );

  assert.deepEqual(spec("video").check({ dailyBudget: "80.7" }), { ok: true, value: { ...VIDEO_DEFAULTS, dailyBudget: 80 } });
  assert.equal(rejectReason(spec("video").check({ dailyBudget: 9 })), "video 至少要有一个合法参数（video.dailyBudget 必须在 10–500，已回默认）");

  const news = spec("news").check({ at: "25:00", targetGroup: " 12345 ", topics: [{ name: " AI ", sources: ["60s", "nope"], keywords: "x", extra: 1 }] });
  assert.deepEqual(news, {
    ok: true,
    value: { ...NEWS_DEFAULTS, targetGroup: "12345", topics: [{ name: "AI", sources: ["60s"], keywords: [], exclude: [] }] },
    problems: [
      "news.at 必须是 HH:MM 时点，已回默认",
      "news.topics[0].extra 不是受控字段，已忽略",
      "news.topics[0].sources 有来源不在枚举内，已剔除",
      "news.topics[0].keywords 必须是字符串数组，已回空",
    ],
  });
  assert.equal(rejectReason(spec("news").check({ at: "x" })), "news 至少要有一个合法参数（news.at 必须是 HH:MM 时点，已回默认）");
  assert.equal(rejectReason(spec("news").check({ targetGroup: "abc" })), "news 至少要有一个合法参数（news.targetGroup 必须是数字群号，已回默认）");

  assert.equal(
    rejectReason(spec("drawRemote").check({ enabled: "yes", provider: "dalle", models: ["gpt"] })),
    "drawRemote 至少要有一个合法字段（drawRemote.enabled 必须是 true/false；drawRemote.provider 仅支持 gpt / wan / qwen / gemini；drawRemote.models 必须是对象）",
  );
  assert.equal(rejectReason(spec("drawRemote").check({ extra: 1 })), "drawRemote 至少要有一个合法字段（drawRemote.extra 不是受控字段，已忽略）");
  assert.equal(rejectReason(spec("drawRemote").check({})), "drawRemote 至少要有一个合法字段（enabled / provider / models）");
  assert.equal(
    rejectReason(spec("slang").check({ enabled: 1, maxMissPerSync: 0 })),
    "slang 至少要有一个合法字段（slang.enabled 必须是 true/false；slang.maxMissPerSync 必须在 1–50，已回默认）",
  );
  assert.equal(rejectReason(spec("slang").check({})), "slang 至少要有一个合法字段（enabled / syncSlots / hotlistSources / maxMissPerSync）");
  assert.deepEqual(spec("slang").check({ syncSlots: [] }), { ok: true, value: { ...loadFishConfig().config.slang, syncSlots: [] } });
});

test("顶层标量字段改走 checkBySchema：数字串兼容、小数/空串拒绝、枚举与布尔严格", () => {
  assert.deepEqual(spec("thinking").check("true"), { ok: false, reason: "thinking 必须是 true/false（false=关思考，true=该模型最低档）" });
  assert.deepEqual(spec("thinking").check(true), { ok: true, value: true });
  assert.deepEqual(spec("drawEnabled").check(1), { ok: false, reason: "drawEnabled 必须是 true/false" });
  assert.deepEqual(spec("browserEnabled").check(false), { ok: true, value: false });
  assert.deepEqual(spec("gifAutoCollect").check("false"), { ok: false, reason: "gifAutoCollect 必须是 true/false" });

  assert.deepEqual(spec("sendPacingSeconds").check("10"), { ok: true, value: 10 });
  assert.deepEqual(spec("sendPacingSeconds").check(0.5), { ok: true, value: 0.5 }, "顶层配速不取整，保留小数");
  assert.deepEqual(spec("sendPacingSeconds").check(""), { ok: false, reason: "sendPacingSeconds 必须在 0–60" }, "空串不再被当成 0");
  assert.deepEqual(spec("sendPacingSeconds").check(61), { ok: false, reason: "sendPacingSeconds 必须在 0–60" });
  assert.deepEqual(spec("toolTimeoutSeconds").check("600"), { ok: true, value: 600 });
  assert.deepEqual(spec("toolTimeoutSeconds").check(4.9), { ok: false, reason: "toolTimeoutSeconds 必须在 5–600" });
  assert.deepEqual(spec("memeCooldownMinutes").check("240.5"), { ok: false, reason: "memeCooldownMinutes 必须在 0–240" });

  assert.deepEqual(spec("browserMaxSteps").check("12"), { ok: true, value: 12 });
  assert.deepEqual(spec("browserMaxSteps").check(12.5), { ok: false, reason: "browserMaxSteps 必须是 1–30 的整数" });
  assert.deepEqual(spec("browserMaxSteps").check(31), { ok: false, reason: "browserMaxSteps 必须是 1–30 的整数" });
  assert.deepEqual(spec("browserMaxPerRound").check(5), { ok: true, value: 5 });
  assert.deepEqual(spec("browserMaxPerRound").check("2.5"), { ok: false, reason: "browserMaxPerRound 必须是 1–5 的整数" });

  const drawBackendReason = rejectReason(spec("drawBackend").check("nope"));
  assert.match(drawBackendReason, /^drawBackend 仅支持 .+\/.+$/, "枚举报错原样列出可选值");
  assert.equal(spec("drawMainBackend").check("anima3.8b-wan").ok, true);
  assert.deepEqual(spec("weeklyGroupId").check(" 12345 "), { ok: true, value: "12345" });
  assert.deepEqual(spec("weeklyGroupId").check(""), { ok: true, value: "" });
  assert.deepEqual(spec("weeklyGroupId").check("12a"), { ok: false, reason: "weeklyGroupId 必须是群号（纯数字）" });
});

 test("engage.freeBrowsePerHour：0–12 合法且保留小数，越界告警回默认 1；旧键 freeBrowseChance 只告警忽略、同块合法字段保留", () => {
  // 合法区间两端与小数：0 = 恒关、12 = 上界，数字串兼容且不取整
  for (const legal of [0, 0.5, 1.5, 12]) {
    assert.deepEqual(
      spec("engage").check({ freeBrowsePerHour: legal }),
      { ok: true, value: { ...ENGAGE_DEFAULTS, freeBrowsePerHour: legal } },
      `${legal} 合法且不告警`,
    );
  }
  assert.deepEqual(
    spec("engage").check({ freeBrowsePerHour: "2.5" }),
    { ok: true, value: { ...ENGAGE_DEFAULTS, freeBrowsePerHour: 2.5 } },
    "数字串兼容、保留小数不取整",
  );
  // 越界：逐字段告警回默认（1），同块合法字段照用
  for (const illegal of [-0.1, 12.1]) {
    assert.deepEqual(spec("engage").check({ freeBrowsePerHour: illegal, freeSeconds: 600 }), {
      ok: true,
      value: { ...ENGAGE_DEFAULTS, freeSeconds: 600 },
      problems: ["engage.freeBrowsePerHour 必须在 0–12，已回默认"],
    });
  }
  assert.equal(
    rejectReason(spec("engage").check({ freeBrowsePerHour: 12.1 })),
    "engage 至少要有一个合法参数（engage.freeBrowsePerHour 必须在 0–12，已回默认）",
    "全部非法才整块拒绝",
  );
  // 旧键退役：存量配置含 freeBrowseChance 只告警忽略，不拒启，同块合法字段保留
  assert.deepEqual(spec("engage").check({ freeBrowseChance: 0.1, freeSeconds: 600 }), {
    ok: true,
    value: { ...ENGAGE_DEFAULTS, freeSeconds: 600 },
    problems: ["engage.freeBrowseChance 不是受控字段，已忽略"],
  });
  // byGroup 同款：越界只剔该键并带群号告警，旧键告警忽略，合法覆盖保留
  assert.deepEqual(
    spec("engage").check({ freeSeconds: 600, byGroup: { "123": { freeBrowsePerHour: 1.5 }, "456": { freeBrowsePerHour: 13 }, "789": { freeBrowseChance: 0.1 } } }),
    {
      ok: true,
      value: { ...ENGAGE_DEFAULTS, freeSeconds: 600, byGroup: { "123": { freeBrowsePerHour: 1.5 } } },
      problems: [
        "engage.byGroup.456.freeBrowsePerHour 必须在 0–12，已剔除该键",
        "engage.byGroup.789.freeBrowseChance 不是受控字段，已忽略",
      ],
    },
  );
  assert.equal(ENGAGE_DEFAULTS.freeBrowsePerHour, 1, "缺省 1");
  assert.ok(!("freeBrowseChance" in ENGAGE_DEFAULTS), "旧键不得残留在 ENGAGE_DEFAULTS");
});

const MASTER = "1";
const PRIVATE_CONVERSATION = "conv-private-master";
const api = {
  conversationId: PRIVATE_CONVERSATION,
  callId: "call_test",
  snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : undefined),
} as never;

type ConfigTool = NonNullable<ReturnType<typeof createConfigTool>>;

function makeConfigTool(): ConfigTool {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    mediaRoot: WORK,
    master: MASTER,
    chatKeyOf: (conversationId: string) => (conversationId === PRIVATE_CONVERSATION ? `qq:private:${MASTER}` : "qq:group:42"),
    triggerOf: () => ({ mentionsBot: false, userId: Number(MASTER) }),
    modelsPath: join(WORK, "models.json"),
  });
  assert.ok(tool, "配了 master 才有 config 工具");
  return tool;
}

async function runSet(tool: ConfigTool, field: string, value: unknown): Promise<string> {
  const result = (await tool.execute({ action: "set", field, value } as never, api, {} as never)) as {
    output: { type: string; text: string }[];
  };
  return result.output.map((item) => item.text).join("\n");
}

async function setRejection(tool: ConfigTool, field: string, value: unknown): Promise<string> {
  try {
    await runSet(tool, field, value);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return assert.fail(`config set ${field} 应当被拒绝`);
}

test("config set 联动：未建档对象块写非法子字段时点路径精准命中并拒盘，合法值落完整合并对象", async () => {
  assert.equal(FISH_CONFIG_PATH, CONFIG_PATH, "config 工具写盘路径必须已指到临时目录");
  rmSync(CONFIG_PATH, { force: true });
  const tool = makeConfigTool();

  // 未建档 + 子字段非法 → 整块没有任何合法字段 → 整块拒绝（reason 带点路径明细），不建档
  assert.equal(
    await setRejection(tool, "video.dailyBudget", 5),
    "video.dailyBudget 的值不合法：video 至少要有一个合法参数（video.dailyBudget 必须在 10–500，已回默认）",
  );
  assert.equal(
    await setRejection(tool, "engage.byGroup.123.freeSeconds", 10),
    "engage.byGroup.123.freeSeconds 的值不合法：engage 至少要有一个合法参数（engage.byGroup.123.freeSeconds 必须在 15–3600，已剔除该键）",
  );
  // 凭据红线同样经点路径子串匹配拒盘
  assert.equal(
    await setRejection(tool, "slang.apiKey", 123),
    "slang.apiKey 的值不合法：slang.apiKey 不得写入 fish.config.json，凭据放 config/auth.json",
  );
  // 顶层标量：空串不再被当成 0；整数串兼容但小数拒绝
  assert.equal(await setRejection(tool, "sendPacingSeconds", ""), "sendPacingSeconds 的值不合法：sendPacingSeconds 必须在 0–60");
  assert.equal(await setRejection(tool, "browserMaxSteps", "12.5"), "browserMaxSteps 的值不合法：browserMaxSteps 必须是 1–30 的整数");
  assert.equal(existsSync(CONFIG_PATH), false, "非法值被拒后不得建档");

  // 合法值：数字串兼容，落盘的是 finalize 后的完整合并对象
  assert.match(await runSet(tool, "video.dailyBudget", "80"), /已把 video 改成/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")), { video: { ...VIDEO_DEFAULTS, dailyBudget: 80 } });
  assert.equal(loadFishConfig().config.video.dailyBudget, 80);
  assert.match(await runSet(tool, "browserMaxSteps", "12"), /已把 browserMaxSteps 改成/);

  // 块内其余字段合法时走 targetProblem 路径：告警点路径命中写入目标即拒盘，不得静默回默认后照常落盘
  assert.match(await runSet(tool, "ammo.ttlHours", 24), /已把 ammo 改成/);
  const before = readFileSync(CONFIG_PATH, "utf8");
  assert.equal(
    await setRejection(tool, "ammo.slots", JSON.stringify(["09:00", "bad"])),
    "ammo.slots 的值不合法：ammo.slots 必须是 HH:MM 时点，该时点已忽略",
  );
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "targetProblem 命中后文件不得改动");
  // 非法子键只被剔除，同块其余合法子字段照常落盘
  assert.match(await runSet(tool, "ammo.slots", JSON.stringify(["09:00"])), /已把 ammo 改成/);
  assert.match(await runSet(tool, "engage.byGroup.123.freeSeconds", 1200), /已把 engage 改成/);
  const beforeEngage = readFileSync(CONFIG_PATH, "utf8");
  assert.equal(
    await setRejection(tool, "engage.byGroup.abc.freeSeconds", 60),
    "engage.byGroup.abc.freeSeconds 的值不合法：engage.byGroup.abc 不是群号，已剔除",
  );
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), beforeEngage, "非法群号不得删改原有群配置");
  const saved = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
  assert.deepEqual(saved.ammo, { ...AMMO_DEFAULTS, ttlHours: 24, slots: ["09:00"] });
  assert.deepEqual(saved.engage, { ...ENGAGE_DEFAULTS, byGroup: { "123": { freeSeconds: 1200 } } });

  // engage 与 byGroup["123"] 已建档：合法小数经点路径落盘；越界与退役旧键经 targetProblem 精准拒盘且不改动原文件
  assert.match(await runSet(tool, "engage.byGroup.123.freeBrowsePerHour", "1.5"), /已把 engage 改成/);
  const beforeFreeBrowse = readFileSync(CONFIG_PATH, "utf8");
  assert.equal(
    await setRejection(tool, "engage.byGroup.123.freeBrowsePerHour", 13),
    "engage.byGroup.123.freeBrowsePerHour 的值不合法：engage.byGroup.123.freeBrowsePerHour 必须在 0–12，已剔除该键",
  );
  assert.equal(
    await setRejection(tool, "engage.freeBrowseChance", 0.1),
    "engage.freeBrowseChance 的值不合法：engage.freeBrowseChance 不是受控字段，已忽略",
  );
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), beforeFreeBrowse, "越界 / 旧键被拒后文件不得改动");
  assert.equal(
    (JSON.parse(beforeFreeBrowse) as { engage: { byGroup: Record<string, { freeBrowsePerHour?: number }> } }).engage.byGroup["123"]?.freeBrowsePerHour,
    1.5,
    "合法小数已落盘",
  );
});

test("engage.policy 与 byGroup.<g>.policy：向后兼容存量线上配置（仅报废弃告警、忽略生效、不拒启）", async () => {
  assert.equal("policy" in ENGAGE_DEFAULTS, false, "ENGAGE_DEFAULTS 不再含 policy");
  assert.equal(spec("engage").effect, "hot");

  // 全局与 byGroup 含 policy 时：正常解析、忽略 policy 字段、problems 记废弃告警
  const checkBoth = spec("engage").check({ policy: "planner", freeSeconds: 120, byGroup: { "100": { policy: "guide", freeSeconds: 180 } } });
  assert.equal(checkBoth.ok, true);
  if (checkBoth.ok) {
    const v = checkBoth.value as EngageConfig;
    assert.equal(v.freeSeconds, 120);
    assert.equal(v.byGroup?.["100"]?.freeSeconds, 180);
    assert.equal("policy" in v, false);
    assert.equal("policy" in (v.byGroup?.["100"] ?? {}), false);
    assert.ok(checkBoth.problems?.some((p) => p.includes("engage.policy") && p.includes("已废弃")), String(checkBoth.problems));
    assert.ok(checkBoth.problems?.some((p) => p.includes("engage.byGroup.100.policy") && p.includes("已废弃")), String(checkBoth.problems));
  }

  // 即使只有 policy（老配置最小形态）也绝不拒启
  writeFileSync(CONFIG_PATH, JSON.stringify({ engage: { policy: "planner", byGroup: { "123": { policy: "off" } } } }));
  const parsed = loadFishConfig();
  assert.equal(parsed.config.engage.freeSeconds, ENGAGE_DEFAULTS.freeSeconds);
  assert.ok(parsed.problems.some((p) => p.includes("engage.policy") && p.includes("已废弃")), parsed.problems.join("；"));
  assert.ok(parsed.problems.some((p) => p.includes("engage.byGroup.123.policy") && p.includes("已废弃")), parsed.problems.join("；"));
  rmSync(CONFIG_PATH, { force: true });

  // 存量合法/非法 policy 值都宽容忽略不拒启
  writeFileSync(CONFIG_PATH, JSON.stringify({ engage: { policy: "auto", byGroup: { "123": { policy: "yolo" } } } }));
  const parsedAny = loadFishConfig();
  assert.equal(parsedAny.config.engage.freeSeconds, ENGAGE_DEFAULTS.freeSeconds);
  assert.ok(parsedAny.problems.some((p) => p.includes("engage.policy")), parsedAny.problems.join("；"));
  assert.ok(parsedAny.problems.some((p) => p.includes("engage.byGroup.123.policy")), parsedAny.problems.join("；"));
  rmSync(CONFIG_PATH, { force: true });
});

test("asr 块：缺省 { enabled: true, maxSeconds: 60 }，整数串兼容透传，越界 / 小数 / 非布尔告警回默认，凭据键整块拒绝", () => {
  assert.deepEqual(ASR_DEFAULTS, { enabled: true, maxSeconds: 60 });
  assert.equal(spec("asr").effect, "hot", "asr 热生效：改完下一条入站语音即按新值执行");
  rmSync(CONFIG_PATH, { force: true });
  assert.deepEqual(loadFishConfig().config.asr, { enabled: true, maxSeconds: 60 }, "缺省块回落 ASR_DEFAULTS");

  // 合法值透传；maxSeconds 整数串兼容
  assert.deepEqual(spec("asr").check({ enabled: false, maxSeconds: 120 }), { ok: true, value: { enabled: false, maxSeconds: 120 } });
  assert.deepEqual(spec("asr").check({ maxSeconds: "90" }), { ok: true, value: { enabled: true, maxSeconds: 90 } });
  assert.deepEqual(spec("asr").check({ enabled: false }), { ok: true, value: { enabled: false, maxSeconds: 60 } }, "只写一个键时另一键回默认");

  // 越界 / 小数 / 非布尔：块内另有合法键时软回默认并告警（告警带完整点路径，供 config 工具 targetProblem 拦截）
  for (const bad of [4, 301, 30.5]) {
    assert.deepEqual(
      spec("asr").check({ enabled: true, maxSeconds: bad }),
      { ok: true, value: { enabled: true, maxSeconds: 60 }, problems: ["asr.maxSeconds 必须是 5–300 的整数，已回默认"] },
      `maxSeconds=${bad}`,
    );
  }
  assert.deepEqual(
    spec("asr").check({ enabled: "false", maxSeconds: 120 }),
    { ok: true, value: { enabled: true, maxSeconds: 120 }, problems: ["asr.enabled 必须是 true/false"] },
    '字符串 "false" 不是布尔',
  );

  // 未知键告警忽略；全部非法 / 空对象 / 非对象整块拒绝
  assert.deepEqual(
    spec("asr").check({ maxSeconds: 30, extra: 1 }),
    { ok: true, value: { enabled: true, maxSeconds: 30 }, problems: ["asr.extra 不是受控字段，已忽略"] },
  );
  assert.equal(
    rejectReason(spec("asr").check({ enabled: 1, maxSeconds: 4 })),
    "asr 至少要有一个合法字段（asr.enabled 必须是 true/false；asr.maxSeconds 必须是 5–300 的整数，已回默认）",
  );
  assert.equal(rejectReason(spec("asr").check({})), "asr 至少要有一个合法字段（enabled / maxSeconds）");
  assert.equal(rejectReason(spec("asr").check([])), "asr 必须是对象");

  // 凭据防呆：任何一层出现凭据样键名（不区分大小写）整块拒绝，不当未知键放过
  assert.equal(
    rejectReason(spec("asr").check({ enabled: true, apiKey: "sk-xxx" })),
    "asr.apiKey 不得写入 fish.config.json，凭据放 config/auth.json",
  );
  assert.equal(rejectReason(spec("asr").check({ token: "abc" })), "asr.token 不得写入 fish.config.json，凭据放 config/auth.json");
  assert.equal(
    rejectReason(spec("asr").check({ maxSeconds: 60, nested: { Secret: "x" } })),
    "asr.nested.Secret 不得写入 fish.config.json，凭据放 config/auth.json",
  );

  // 文件级解析：合法块照用；块内另有合法键时非法子值软回默认并逐字段告警（不拒启）；单键全非法则整块拒绝回默认
  writeFileSync(CONFIG_PATH, JSON.stringify({ asr: { enabled: false, maxSeconds: 120 } }));
  assert.deepEqual(loadFishConfig().config.asr, { enabled: false, maxSeconds: 120 });
  writeFileSync(CONFIG_PATH, JSON.stringify({ asr: { enabled: false, maxSeconds: 4 } }));
  const parsed = loadFishConfig();
  assert.deepEqual(parsed.config.asr, { enabled: false, maxSeconds: 60 });
  assert.ok(parsed.problems.includes("asr.maxSeconds 必须是 5–300 的整数，已回默认"), parsed.problems.join("；"));
  writeFileSync(CONFIG_PATH, JSON.stringify({ asr: { maxSeconds: 4 } }));
  const parsedAllBad = loadFishConfig();
  assert.deepEqual(parsedAllBad.config.asr, { enabled: true, maxSeconds: 60 }, "整块拒绝后回落 ASR_DEFAULTS，不拒启");
  assert.ok(
    parsedAllBad.problems.includes("asr 至少要有一个合法字段（asr.maxSeconds 必须是 5–300 的整数，已回默认），已忽略"),
    parsedAllBad.problems.join("；"),
  );
  rmSync(CONFIG_PATH, { force: true });
});

test("config set asr：点路径热改 enabled / maxSeconds 落盘完整合并对象并标注热加载，小数 / 越界 / 凭据键拒盘不落盘", async () => {
  assert.equal(FISH_CONFIG_PATH, CONFIG_PATH, "config 工具写盘路径必须已指到临时目录");
  rmSync(CONFIG_PATH, { force: true });
  const tool = makeConfigTool();
  assert.equal(existsSync(CONFIG_PATH), false, "前置：尚未建档");

  const off = await runSet(tool, "asr.enabled", false);
  assert.match(off, /已把 asr 改成/);
  assert.match(off, /热加载/);
  assert.doesNotMatch(off, /需重启/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")), { asr: { enabled: false, maxSeconds: 60 } }, "点路径只改目标键，另一键回默认铺底");
  assert.deepEqual(loadFishConfig().config.asr, { enabled: false, maxSeconds: 60 });

  const ninety = await runSet(tool, "asr.maxSeconds", 90);
  assert.match(ninety, /已把 asr 改成/);
  assert.match(ninety, /热加载/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")), { asr: { enabled: false, maxSeconds: 90 } }, "点路径保留同块其它配置");

  // 整块设置：对象 JSON 串
  assert.match(await runSet(tool, "asr", '{"enabled":true,"maxSeconds":120}'), /热加载/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")), { asr: { enabled: true, maxSeconds: 120 } });

  // 小数与越界：点路径告警命中写入目标即拒盘，不得静默回默认后照常落盘
  const before = readFileSync(CONFIG_PATH, "utf8");
  assert.equal(await setRejection(tool, "asr.maxSeconds", 30.5), "asr.maxSeconds 的值不合法：asr.maxSeconds 必须是 5–300 的整数，已回默认");
  assert.equal(await setRejection(tool, "asr.maxSeconds", 301), "asr.maxSeconds 的值不合法：asr.maxSeconds 必须是 5–300 的整数，已回默认");

  // 凭据防呆：整块与点路径写法都拒绝，文件一字不改
  assert.equal(await setRejection(tool, "asr", '{"apiKey":"sk-1"}'), "asr 的值不合法：asr.apiKey 不得写入 fish.config.json，凭据放 config/auth.json");
  assert.equal(
    await setRejection(tool, "asr", '{"enabled":true,"token":"abc"}'),
    "asr 的值不合法：asr.token 不得写入 fish.config.json，凭据放 config/auth.json",
  );
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "非法值与凭据键被拒后文件不得改动");
  rmSync(CONFIG_PATH, { force: true });
});

test("video 块：缺省 audioEnabled=true / audioMaxSeconds=180，合法值透传，非法值告警回默认，单键全非法整块拒绝", () => {
  assert.deepEqual(VIDEO_DEFAULTS, { browseMaxViewsPerRound: 5, dailyBudget: 60, audioEnabled: true, audioMaxSeconds: 180 });
  assert.equal(VIDEO_AUDIO_MAX_SECONDS_MIN, 15);
  assert.equal(VIDEO_AUDIO_MAX_SECONDS_MAX, 300);
  assert.equal(spec("video").effect, "hot", "video 热生效：改完下一次看视频即按新值执行");
  rmSync(CONFIG_PATH, { force: true });
  assert.deepEqual(loadFishConfig().config.video, VIDEO_DEFAULTS, "缺省块回落 VIDEO_DEFAULTS");

  // 合法值透传（区间两端 / 布尔 / 整数串兼容），未写的键回默认
  assert.deepEqual(spec("video").check({ audioEnabled: false, audioMaxSeconds: 15 }), { ok: true, value: { ...VIDEO_DEFAULTS, audioEnabled: false, audioMaxSeconds: 15 } });
  assert.deepEqual(spec("video").check({ audioMaxSeconds: 300 }), { ok: true, value: { ...VIDEO_DEFAULTS, audioMaxSeconds: 300 } });
  assert.deepEqual(spec("video").check({ audioMaxSeconds: "120" }), { ok: true, value: { ...VIDEO_DEFAULTS, audioMaxSeconds: 120 } }, "整数串兼容");
  assert.deepEqual(spec("video").check({ audioEnabled: true, dailyBudget: 80 }), { ok: true, value: { ...VIDEO_DEFAULTS, dailyBudget: 80 } }, "新键与旧键并列，缺省不变");

  // 非法值：块内另有合法键时软回默认并逐字段告警（完整点路径供 config 工具 targetProblem 拦截）
  assert.deepEqual(
    spec("video").check({ audioEnabled: "yes", audioMaxSeconds: 90 }),
    { ok: true, value: { ...VIDEO_DEFAULTS, audioMaxSeconds: 90 }, problems: ["video.audioEnabled 必须是 true/false"] },
    '字符串 "yes" 不是布尔',
  );
  for (const bad of [14, 301, 60.5, NaN, "abc"]) {
    assert.deepEqual(
      spec("video").check({ audioEnabled: false, audioMaxSeconds: bad }),
      { ok: true, value: { ...VIDEO_DEFAULTS, audioEnabled: false }, problems: ["video.audioMaxSeconds 必须是 15–300 的整数，已回默认"] },
      `audioMaxSeconds=${String(bad)}`,
    );
  }

  // 未知键告警忽略；单键全非法 / 空对象 / 非对象整块拒绝
  assert.deepEqual(
    spec("video").check({ audioMaxSeconds: 60, extra: 1 }),
    { ok: true, value: { ...VIDEO_DEFAULTS, audioMaxSeconds: 60 }, problems: ["video.extra 不是受控字段，已忽略"] },
  );
  assert.equal(
    rejectReason(spec("video").check({ audioEnabled: 1, audioMaxSeconds: 14 })),
    "video 至少要有一个合法参数（video.audioEnabled 必须是 true/false；video.audioMaxSeconds 必须是 15–300 的整数，已回默认）",
  );
  assert.equal(rejectReason(spec("video").check({ audioMaxSeconds: 301 })), "video 至少要有一个合法参数（video.audioMaxSeconds 必须是 15–300 的整数，已回默认）");
  assert.equal(rejectReason(spec("video").check({})), "video 至少要有一个合法参数");
  assert.equal(rejectReason(spec("video").check([])), "video 必须是对象");

  // 文件级解析：合法块照用；单键全非法则整块拒绝回默认（不拒启）
  writeFileSync(CONFIG_PATH, JSON.stringify({ video: { audioEnabled: false, audioMaxSeconds: 240 } }));
  assert.deepEqual(loadFishConfig().config.video, { ...VIDEO_DEFAULTS, audioEnabled: false, audioMaxSeconds: 240 });
  writeFileSync(CONFIG_PATH, JSON.stringify({ video: { audioMaxSeconds: 301 } }));
  const parsed = loadFishConfig();
  assert.deepEqual(parsed.config.video, VIDEO_DEFAULTS, "整块拒绝后回落 VIDEO_DEFAULTS，不拒启");
  assert.ok(
    parsed.problems.includes("video 至少要有一个合法参数（video.audioMaxSeconds 必须是 15–300 的整数，已回默认），已忽略"),
    parsed.problems.join("；"),
  );
  rmSync(CONFIG_PATH, { force: true });
});

test("config set video.audioEnabled / video.audioMaxSeconds：点路径热改落盘保留同块其它字段，非布尔 / 小数 / 越界拒盘不落盘", async () => {
  assert.equal(FISH_CONFIG_PATH, CONFIG_PATH, "config 工具写盘路径必须已指到临时目录");
  rmSync(CONFIG_PATH, { force: true });
  const tool = makeConfigTool();
  assert.equal(existsSync(CONFIG_PATH), false, "前置：尚未建档");

  const off = await runSet(tool, "video.audioEnabled", false);
  assert.match(off, /已把 video 改成/);
  assert.match(off, /热加载/);
  assert.doesNotMatch(off, /需重启/);
  assert.deepEqual(
    JSON.parse(readFileSync(CONFIG_PATH, "utf8")),
    { video: { browseMaxViewsPerRound: 5, dailyBudget: 60, audioEnabled: false, audioMaxSeconds: 180 } },
    "点路径只改目标键，其余键回默认铺底",
  );
  assert.deepEqual(loadFishConfig().config.video, { ...VIDEO_DEFAULTS, audioEnabled: false });

  const ninety = await runSet(tool, "video.audioMaxSeconds", 90);
  assert.match(ninety, /已把 video 改成/);
  assert.match(ninety, /热加载/);
  assert.deepEqual(
    JSON.parse(readFileSync(CONFIG_PATH, "utf8")).video,
    { browseMaxViewsPerRound: 5, dailyBudget: 60, audioEnabled: false, audioMaxSeconds: 90 },
    "点路径保留同块其它配置（含旧键与新键）",
  );

  // 整块设置：对象 JSON 串
  assert.match(await runSet(tool, "video", '{"dailyBudget":100,"audioEnabled":true,"audioMaxSeconds":300}'), /热加载/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")).video, { browseMaxViewsPerRound: 5, dailyBudget: 100, audioEnabled: true, audioMaxSeconds: 300 });

  // 非布尔 / 小数 / 越界：点路径告警命中写入目标即拒盘，不得静默回默认后照常落盘（"true"/"false" 串由 config 工具统一转布尔，不算非法）
  const before = readFileSync(CONFIG_PATH, "utf8");
  assert.equal(await setRejection(tool, "video.audioEnabled", 1), "video.audioEnabled 的值不合法：video.audioEnabled 必须是 true/false");
  assert.equal(await setRejection(tool, "video.audioEnabled", "yes"), "video.audioEnabled 的值不合法：video.audioEnabled 必须是 true/false");
  assert.equal(await setRejection(tool, "video.audioMaxSeconds", 60.5), "video.audioMaxSeconds 的值不合法：video.audioMaxSeconds 必须是 15–300 的整数，已回默认");
  assert.equal(await setRejection(tool, "video.audioMaxSeconds", 14), "video.audioMaxSeconds 的值不合法：video.audioMaxSeconds 必须是 15–300 的整数，已回默认");
  assert.equal(await setRejection(tool, "video.audioMaxSeconds", 301), "video.audioMaxSeconds 的值不合法：video.audioMaxSeconds 必须是 15–300 的整数，已回默认");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "非法值被拒后文件不得改动");
  rmSync(CONFIG_PATH, { force: true });
});

test("源码守卫：fish-config.ts 走 fish-config-schema 底座，手写范围校验已删，ids.ts 导入仍在", () => {
  const src = readFileSync(join(ROOT, "src", "fish-config.ts"), "utf8");
  assert.match(src, /from "\.\/fish-config-schema\.ts"/);
  assert.match(src, /checkBySchema\(/);
  assert.match(src, /checkSoftObjectBlock</);
  assert.doesNotMatch(src, /function (numberIn|intIn)\(/, "手写数值范围校验必须被 pi-schema 底座取代");
  assert.match(src, /draw\/backends\/ids\.ts/);
  assert.doesNotMatch(src, /draw\/backends\/registry\.ts/);
});

/* ───────────── screenshot 热配置（QQ 消息截图，2026-12-19 Phase 2 Task 2） ───────────── */

test("screenshot 热配置：SCREENSHOT_DEFAULTS 为 enabled=true / maxMessages=12 / cooldownSeconds=30 / defaultTheme=light，且已登记为 hot 字段", () => {
  assert.deepEqual(SCREENSHOT_DEFAULTS, { enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" });
  const field = spec("screenshot");
  assert.ok(field, "screenshot 必须登记在 FISH_CONFIG_FIELDS");
  assert.equal(field.effect, "hot", "screenshot 必须热生效");
  // 未建档时整块回落默认
  rmSync(CONFIG_PATH, { force: true });
  assert.deepEqual(loadFishConfig().config.screenshot, SCREENSHOT_DEFAULTS);
});

test("screenshot 热配置：合法值整块落盘 + 点路径局部更新保留同块其它字段，均热生效", async () => {
  rmSync(CONFIG_PATH, { force: true });
  const tool = makeConfigTool();
  const out = await runSet(tool, "screenshot", '{"enabled":true,"maxMessages":8,"cooldownSeconds":10,"defaultTheme":"dark"}');
  assert.match(out, /已把 screenshot 改成/);
  assert.match(out, /热加载/);
  assert.doesNotMatch(out, /需重启/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")), {
    screenshot: { enabled: true, maxMessages: 8, cooldownSeconds: 10, defaultTheme: "dark" },
  });
  assert.deepEqual(loadFishConfig().config.screenshot, { enabled: true, maxMessages: 8, cooldownSeconds: 10, defaultTheme: "dark" });

  // 点路径：只改目标键，其余保留
  const partial = await runSet(tool, "screenshot.maxMessages", 15);
  assert.match(partial, /热加载/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")).screenshot, { enabled: true, maxMessages: 15, cooldownSeconds: 10, defaultTheme: "dark" });
  assert.match(await runSet(tool, "screenshot.enabled", false), /热加载/);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, "utf8")).screenshot, { enabled: false, maxMessages: 15, cooldownSeconds: 10, defaultTheme: "dark" });
  assert.deepEqual(loadFishConfig().config.screenshot.enabled, false);

  // 区间端点合法：maxMessages 1..15、cooldownSeconds 0..600
  rmSync(CONFIG_PATH, { force: true });
  assert.match(await runSet(tool, "screenshot.maxMessages", 1), /热加载/);
  assert.match(await runSet(tool, "screenshot.maxMessages", 15), /热加载/);
  assert.match(await runSet(tool, "screenshot.cooldownSeconds", 0), /热加载/);
  assert.match(await runSet(tool, "screenshot.cooldownSeconds", 600), /热加载/);
  assert.match(await runSet(tool, "screenshot.defaultTheme", "light"), /热加载/);
  assert.deepEqual(loadFishConfig().config.screenshot, { enabled: true, maxMessages: 15, cooldownSeconds: 600, defaultTheme: "light" });
  rmSync(CONFIG_PATH, { force: true });
});

test("screenshot 热配置：非法值（0 / 16 / 3.5 / -1 / 601 / blue / yes）点路径精准命中拒盘不落盘", async () => {
  rmSync(CONFIG_PATH, { force: true });
  const tool = makeConfigTool();
  assert.match(await runSet(tool, "screenshot.enabled", true), /热加载/);
  const before = readFileSync(CONFIG_PATH, "utf8");
  assert.equal(await setRejection(tool, "screenshot.maxMessages", 0), "screenshot.maxMessages 的值不合法：screenshot.maxMessages 必须是 1–15 的整数，已回默认");
  assert.equal(await setRejection(tool, "screenshot.maxMessages", 16), "screenshot.maxMessages 的值不合法：screenshot.maxMessages 必须是 1–15 的整数，已回默认");
  assert.equal(await setRejection(tool, "screenshot.maxMessages", 3.5), "screenshot.maxMessages 的值不合法：screenshot.maxMessages 必须是 1–15 的整数，已回默认");
  assert.equal(await setRejection(tool, "screenshot.cooldownSeconds", -1), "screenshot.cooldownSeconds 的值不合法：screenshot.cooldownSeconds 必须是 0–600 的整数，已回默认");
  assert.equal(await setRejection(tool, "screenshot.cooldownSeconds", 601), "screenshot.cooldownSeconds 的值不合法：screenshot.cooldownSeconds 必须是 0–600 的整数，已回默认");
  assert.equal(await setRejection(tool, "screenshot.defaultTheme", "blue"), "screenshot.defaultTheme 的值不合法：screenshot.defaultTheme 仅支持 light / dark，已回默认");
  assert.equal(await setRejection(tool, "screenshot.enabled", "yes"), "screenshot.enabled 的值不合法：screenshot.enabled 必须是 true/false");
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before, "非法值被拒后文件不得改动");
  rmSync(CONFIG_PATH, { force: true });
});

test("screenshot 热配置：文件内非法子值告警并回默认（合法子值照用），凭据键整块拒绝，全部非法整块回默认", () => {
  rmSync(CONFIG_PATH, { force: true });
  // 部分非法：合法的照用，非法的回默认并逐字段告警
  writeFileSync(CONFIG_PATH, JSON.stringify({ screenshot: { maxMessages: 16, cooldownSeconds: 45, defaultTheme: "blue" } }));
  const partial = loadFishConfig();
  assert.deepEqual(partial.config.screenshot, { enabled: true, maxMessages: 12, cooldownSeconds: 45, defaultTheme: "light" });
  assert.ok(partial.problems.some((p) => p.includes("screenshot.maxMessages 必须是 1–15 的整数，已回默认")), partial.problems.join("；"));
  assert.ok(partial.problems.some((p) => p.includes("screenshot.defaultTheme 仅支持 light / dark，已回默认")), partial.problems.join("；"));

  // 全部非法：整块回默认 + 「至少一个合法字段」告警，不拒启
  writeFileSync(CONFIG_PATH, JSON.stringify({ screenshot: { maxMessages: 0, cooldownSeconds: -1 } }));
  const allBad = loadFishConfig();
  assert.deepEqual(allBad.config.screenshot, SCREENSHOT_DEFAULTS);
  assert.ok(allBad.problems.some((p) => p.includes("screenshot 至少要有一个合法字段")), allBad.problems.join("；"));

  // 凭据红线：块内任何位置出现凭据样键名整块拒绝
  writeFileSync(CONFIG_PATH, JSON.stringify({ screenshot: { enabled: true, apiKey: "sk-xxx" } }));
  const cred = loadFishConfig();
  assert.deepEqual(cred.config.screenshot, SCREENSHOT_DEFAULTS, "含凭据键时整块回默认");
  assert.ok(cred.problems.some((p) => p.includes("screenshot") && /凭据|apiKey|credential/i.test(p)), cred.problems.join("；"));

  // 非对象
  writeFileSync(CONFIG_PATH, JSON.stringify({ screenshot: "yes" }));
  const notObj = loadFishConfig();
  assert.deepEqual(notObj.config.screenshot, SCREENSHOT_DEFAULTS);
  assert.ok(notObj.problems.some((p) => p.includes("screenshot")), "非对象必须有告警");
  rmSync(CONFIG_PATH, { force: true });
});

test("screenshot 热配置四处同步：fish.config.example 与 config TOOL.md 白名单表均已登记", () => {
  const example = readFileSync(join(ROOT, "fish.config.example"), "utf8");
  assert.match(example, /"screenshot":\s*\{/);
  assert.match(example, /"maxMessages":\s*12/);
  assert.match(example, /"cooldownSeconds":\s*30/);
  assert.match(example, /"defaultTheme":\s*"light"/);
  assert.match(example, /"_screenshot":\s*"/, "必须有 _screenshot 注释键");

  const toolMd = readFileSync(join(ROOT, "src", "tools", "config", "TOOL.md"), "utf8");
  assert.match(toolMd, /^\| screenshot \| 对象 \| 热加载 \|/m, "TOOL.md 白名单表必须有 screenshot 行");
  for (const key of ["enabled", "maxMessages", "cooldownSeconds", "defaultTheme"]) {
    assert.ok(toolMd.includes(key), `TOOL.md screenshot 行必须说明 ${key}`);
  }
});

test("news.topics 板块级 maxOutput / prioritySources：合法值原样保留（prioritySources 过滤到本 topic sources 内并去重），缺省不挂键", () => {
  const ok = spec("news").check({
    topics: [
      { name: "AI", sources: ["github", "36kr", "36kr"], keywords: [], exclude: [], maxOutput: 4, prioritySources: ["github", "github", "36kr", "weibo_hot"] },
      { name: "时政", sources: ["thepaper"], keywords: [], exclude: [], maxOutput: 1, prioritySources: [] },
      { name: "军事", sources: ["thepaper"], keywords: [], exclude: [], maxOutput: 10 },
    ],
  });
  assert.equal(ok.ok, true);
  const value = okValue(ok) as NewsConfig;
  assert.deepEqual(value.topics[0], { name: "AI", sources: ["github", "36kr"], keywords: [], exclude: [], maxOutput: 4, prioritySources: ["github", "36kr"] });
  assert.deepEqual(value.topics[1], { name: "时政", sources: ["thepaper"], keywords: [], exclude: [], maxOutput: 1 }, "空 prioritySources 不挂键");
  assert.deepEqual(value.topics[2], { name: "军事", sources: ["thepaper"], keywords: [], exclude: [], maxOutput: 10 });
  // 越界的 weibo_hot 被剔除并告警，但重复项与合法项照常保留，不剔整条 topic
  assert.deepEqual(ok.problems, ["news.topics[0].prioritySources 有来源不在本 topic 的 sources 内，已剔除"]);
  // 全部合法时零告警
  const clean = spec("news").check({ topics: [{ name: "AI", sources: ["github", "36kr"], keywords: [], exclude: [], maxOutput: 4, prioritySources: ["github"] }] });
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.problems ?? [], [], "零告警时不带 problems 键");
});

test("news.topics 板块级 maxOutput / prioritySources：非法值告警并忽略该字段（不剔整条 topic），全部非法项剔除后不挂键", () => {
  const result = spec("news").check({
    topics: [
      { name: "AI", sources: ["36kr"], keywords: [], exclude: [], maxOutput: 0, prioritySources: "github" },
      { name: "科技数码", sources: ["36kr"], keywords: [], exclude: [], maxOutput: 11, prioritySources: [1, "36kr"] },
      { name: "时政", sources: ["thepaper"], keywords: [], exclude: [], maxOutput: 1.5, prioritySources: ["github", "weibo_hot"] },
      { name: "军事", sources: ["thepaper"], keywords: [], exclude: [], maxOutput: "4" },
      { name: "趣闻二次元", sources: ["bilibili_hot"], keywords: [], exclude: [], maxOutput: -1 },
    ],
  });
  assert.equal(result.ok, true, "板块级字段非法不剔整条 topic");
  const value = okValue(result) as NewsConfig;
  assert.deepEqual(value.topics.map((t) => t.name), ["AI", "科技数码", "时政", "军事", "趣闻二次元"]);
  for (const topic of value.topics) {
    assert.equal("maxOutput" in topic, false, `${topic.name} 非法 maxOutput 不得挂键`);
    assert.equal("prioritySources" in topic, false, `${topic.name} 非法 / 全剔除的 prioritySources 不得挂键`);
  }
  assert.deepEqual(result.problems, [
    "news.topics[0].maxOutput 必须是 1–10 的整数，已忽略",
    "news.topics[0].prioritySources 必须是字符串数组，已忽略",
    "news.topics[1].maxOutput 必须是 1–10 的整数，已忽略",
    "news.topics[1].prioritySources 必须是字符串数组，已忽略",
    "news.topics[2].maxOutput 必须是 1–10 的整数，已忽略",
    "news.topics[2].prioritySources 有来源不在本 topic 的 sources 内，已剔除",
    "news.topics[3].maxOutput 必须是 1–10 的整数，已忽略",
    "news.topics[4].maxOutput 必须是 1–10 的整数，已忽略",
  ]);
});

test("news 四处同步：fish.config.example 的 news.topics 与 NEWS_DEFAULTS 逐字一致，_news 注释与 TOOL.md 已登记 maxOutput / prioritySources 与 github / dgtle 源", () => {
  const example = JSON.parse(readFileSync(join(ROOT, "fish.config.example"), "utf8")) as { news: { topics: unknown } };
  assert.deepEqual(example.news.topics, NEWS_DEFAULTS.topics);

  const exampleText = readFileSync(join(ROOT, "fish.config.example"), "utf8");
  assert.match(exampleText, /"_news":\s*"[^"]*maxOutput/, "_news 注释必须说明 maxOutput");
  assert.match(exampleText, /"_news":\s*"[^"]*prioritySources/, "_news 注释必须说明 prioritySources");
  assert.match(exampleText, /"_news":\s*"[^"]*github\/dgtle/, "_news 注释的 sources 枚举必须含 github/dgtle");

  const toolMd = readFileSync(join(ROOT, "src", "tools", "config", "TOOL.md"), "utf8");
  const newsRow = toolMd.split("\n").find((line) => line.startsWith("| news |"));
  assert.ok(newsRow, "TOOL.md 白名单表必须有 news 行");
  for (const key of ["maxOutput", "prioritySources", "github/dgtle", "AI 4", "科技数码 2"]) {
    assert.ok(newsRow.includes(key), `TOOL.md news 行必须说明 ${key}`);
  }
});

test("style / style.byModel：默认值、三层字段级合并、含 token/双斜杠模型键放行、原型污染与越界校验", () => {
  // 缺省无 style 时返回 STYLE_DEFAULTS，零 problems
  writeFileSync(CONFIG_PATH, JSON.stringify({}));
  const emptyLoaded = loadFishConfig({ path: CONFIG_PATH });
  assert.deepEqual(emptyLoaded.config.style, STYLE_DEFAULTS);
  assert.deepEqual(emptyLoaded.problems, []);
  assert.ok(FISH_CONFIG_FIELDS.some((f) => f.name === "style" && f.effect === "hot"));

  // 三层字段级合并
  const parsed = spec("style").check({
    streakOffset: 0,
    burstBrake: "normal",
    rhythmCooldownTicks: 2,
    byModel: {
      "zai-coding-cn": { rhythmCooldownTicks: 3 },
      "zai-coding-cn/glm-5.4": { streakOffset: 1, burstBrake: "strict" },
      "qwen-token-plan-cn/qwen4-max": { burstBrake: "off" },
      "openrouter/anthropic/claude-4": { streakOffset: -1 },
    },
  });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.problems ?? [], []);
  const styleCfg = okValue(parsed) as typeof STYLE_DEFAULTS;
  assert.deepEqual(styleTuningOf(styleCfg, "zai-coding-cn", "glm-5.4"), {
    streakOffset: 1,
    burstBrake: "strict",
    rhythmCooldownTicks: 3,
  });
  assert.deepEqual(styleTuningOf(styleCfg, "qwen-token-plan-cn", "qwen4-max"), {
    streakOffset: 0,
    burstBrake: "off",
    rhythmCooldownTicks: 2,
  });
  assert.deepEqual(styleTuningOf(styleCfg, "openrouter", "anthropic/claude-4"), {
    streakOffset: -1,
    burstBrake: "normal",
    rhythmCooldownTicks: 2,
  });

  // 越界、原型污染与未知键
  const badObj = JSON.parse(
    '{"streakOffset":9,"burstBrake":"ultra","rhythmCooldownTicks":11,"bogus":1,"byModel":{"__proto__":{"burstBrake":"strict"},"bad/m":{"streakOffset":1.5,"burstBrake":"nope","rhythmCooldownTicks":-1,"extra":true},"ok/m":{"burstBrake":"off"}}}',
    // 全非法对象已改为整块拒绝（见本用例末尾），这里保留 1 个合法 byModel 项以继续校验 problems 透出
  );
  const bad = spec("style").check(badObj);
  assert.equal(bad.ok, true);
  const badVal = okValue(bad) as typeof STYLE_DEFAULTS;
  assert.equal(badVal.streakOffset, STYLE_DEFAULTS.streakOffset);
  assert.equal(badVal.burstBrake, STYLE_DEFAULTS.burstBrake);
  assert.equal(badVal.rhythmCooldownTicks, STYLE_DEFAULTS.rhythmCooldownTicks);
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.streakOffset")));
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.burstBrake")));
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.rhythmCooldownTicks")));
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.bogus")));
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.byModel.__proto__")));
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.byModel.bad/m.streakOffset")));
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.byModel.bad/m.burstBrake")));
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.byModel.bad/m.rhythmCooldownTicks")));
  assert.ok((bad.problems ?? []).some((p) => p.includes("style.byModel.bad/m.extra")));
  // F-8cfb8cae2137：全非法对象 / 含凭据键的对象不得 ok:true 静默回落默认值（会抹掉存量 style 与 byModel）
  const allBad = rejectReason(spec("style").check({ bogus: 1, byModel: { "bad/m": { streakOffset: 1.5 } } }));
  assert.match(allBad, /style\./);
  assert.equal(rejectReason(spec("style").check({})), "style 没有任何有效的调优字段");
  for (const credKey of ["apiKey", "token", "secret", "refreshToken", "accessToken"]) {
    assert.match(
      rejectReason(spec("style").check({ byModel: { "a/b": { [credKey]: "x" } } })),
      /凭据|credential/i,
      `style.byModel 内 ${credKey} 应按凭据键拒绝`,
    );
    assert.match(rejectReason(spec("style").check({ [credKey]: "x" })), /凭据|credential/i, `style.${credKey} 应按凭据键拒绝`);
  }
  // byModel 下的模型键名（如 qwen-token-plan-cn）不是凭据键，照常放行
  const tokenNamedModel = okValue(spec("style").check({ byModel: { "qwen-token-plan-cn": { burstBrake: "strict" } } })) as typeof STYLE_DEFAULTS;
  assert.deepEqual(tokenNamedModel.byModel["qwen-token-plan-cn"], { burstBrake: "strict" });
  const onlyBadTop = okValue(spec("style").check({ bogus: 1, byModel: { "a/b": { burstBrake: "off" } } })) as typeof STYLE_DEFAULTS;
  assert.deepEqual(onlyBadTop.byModel["a/b"], { burstBrake: "off" }, "顶层全非法但 byModel 有合法项时仍 ok");
});
