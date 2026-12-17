/**
 * config —— 统一配置工具：fish.config.json 受控字段 + config/models.json 角色表 + 重启（仅主人私聊）。
 *
 * 两份受控配置、一个入口：
 *   ① fish.config.json 受控字段（白名单制）：校验规格与 parseFile 同源（../../fish-config.ts 的
 *      FISH_CONFIG_FIELDS），逐字段标注热加载 / 需重启，非法或越界的值直接拒绝、不落盘；
 *   ② config/models.json 的 models 角色表（main / vision / vision_fallback / drawer / browser / wan_image / image + 子代理 worker / news / research / eh / sandbox / repo
 *      + 可选群聊策略裁判 planner）与 models.byGroup 按会话覆盖
 *      （群键 = QQ 裸群号 / <platform>:<id>；私聊统一用 "private"，所有平台的主人私聊共用）：
 *      写盘后由 action=restart 生效，对话角色必须能在所选 provider 清单里查到，wan_image / image 为透传通道不校验模型名；
 *   ③ 读现状：read / models_list 一次看清两份配置的当前生效值（含逐字段生效时机）；
 *   ④ restart：重启自己让代码、配置、人格书的改动生效（2026-12-16 由独立 restart 工具并入，实现在 ./restart.ts）。
 *
 * 身份闸是双重的（二者缺一即以 tool 错误拒绝，群内轮一律拒绝）：
 *   1. 触发者 = 主人：与 fs 同源，机械判 triggerOf 的 userId（../fs-shared.ts）；
 *   2. 会话 = 主人私聊：chatKeyOf（FishOptions → packageDeps 接线）解析当前会话的原始 chatKey，
 *      必须是该平台主人的私聊（qq:private:<MASTER_QQ> / wechat:private:<MASTER_WECHAT>）。
 *      chatKeyOf 缺失时无法机械判定，同样拒绝（fail closed）。
 * 主人按平台配置（masters，兼容旧单字符串 master = QQ 主人）；没有任何主人配置时 factory 返回 undefined，
 * 由注册方跳过（不进工具面）。
 * 全部操作打审计日志（一行一条进进程控制台，与 fs 工具组同风格）。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { renderTemplate } from "../../prompt/index.ts";
import { loadFishConfig, FISH_CONFIG_FIELDS, type FieldCheck, type FishConfigFieldSpec } from "../../fish-config.ts";
import { getBiliClient } from "../../external/bili-client.ts";
import { assertGroupKey, GROUP_ROLES, PRIVATE_OVERRIDE_KEY, type GroupModelRole, type ModelsFile } from "../../model/config.ts";
import { probeFishModel } from "../../model/probe.ts";
import { writeJsonAtomic } from "../../lib/fs.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { FISH_CONFIG_PATH, MODELS_CONFIG_PATH } from "../../paths.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { assertTriggeredByMaster, hasAnyMasterConfigured, isMasterPrivateConversation, type SnapshotApi } from "../fs-shared.ts";
import { scheduleMasterRestart } from "./restart.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface ConfigArgs {
  action: "read" | "set" | "models_list" | "models_probe" | "models_switch" | "models_clear" | "models_disable" | "restart";
  field?: string;
  value?: unknown;
  role?: string;
  group?: string;
  provider?: string;
  model?: string;
}

const ROLES: readonly GroupModelRole[] = GROUP_ROLES;
const PASSTHROUGH_ROLES = new Set<GroupModelRole>(["image", "wan_image"]);
/** 可显式禁用（写 null）的角色：vision_fallback / wan_image 仅限按会话；planner 额外允许不传 group 写全局 null（全局禁用裁判）。 */
const DISABLEABLE_GROUP_ROLES: readonly GroupModelRole[] = ["vision_fallback", "wan_image", "planner"];

/** config 工具的字段白名单：与 parseFile 同源（../../fish-config.ts 的 FISH_CONFIG_FIELDS，
 *  engage 块也在其中，终审 #7：不再另持一份字段集与校验）。 */
const CONFIG_FIELDS: readonly FishConfigFieldSpec[] = FISH_CONFIG_FIELDS;
const OBJECT_CONFIG_FIELDS = new Set([
  "engage",
  "ammo",
  "video",
  "news",
  "compact",
  "voices",
  "drawRemote",
  "slang",
  "asr",
]);

/** 值的回执显示：字符串裸显，其余 JSON 化。 */
function show(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** 主人闸是硬前提：无主人配置时 factory 返回 undefined，由注册方跳过（不进工具面）。 */
export function createConfigTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!hasAnyMasterConfigured(deps)) return undefined;
  const p = deps.prompts;
  const fishConfigPath = FISH_CONFIG_PATH;
  const modelsPath = resolve(deps.modelsPath ?? MODELS_CONFIG_PATH);
  const lockedMessage = p.messages["config_locked"] ?? "config_locked";

  /** 双重身份闸：触发者 = 主人，且当前会话 = 主人私聊；群内轮与无法判定的轮一律拒绝。 */
  async function assertMasterPrivateRound(api: SnapshotApi, context: unknown): Promise<void> {
    await assertTriggeredByMaster(deps, api as never, context, lockedMessage);
    if (!isMasterPrivateConversation(deps, String(api.conversationId))) throw new Error(lockedMessage);
  }

  function effectLabel(effect: FishConfigFieldSpec["effect"]): string {
    // 文案 key 必须以字面量形式出现（test/prompts.test.ts 的 dead-copy 断言扫 messages["key"]）
    return effect === "hot"
      ? p.messages["config_effect_hot"] ?? effect
      : p.messages["config_effect_restart"] ?? effect;
  }

  function readModelsFile(): ModelsFile {
    try {
      return JSON.parse(readFileSync(modelsPath, "utf8")) as ModelsFile;
    } catch (error) {
      throw new Error(renderTemplate(p.messages["models_bad_json"] ?? "{{error}}", {
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  function formatFallbacksSummary(raw: unknown): string[] {
    if (!isPlainObject(raw)) return ["fallbacks=(非法)"];
    const entries = Object.entries(raw);
    if (entries.length === 0) return ["fallbacks=(空对象，重启会拒启)"];
    return entries.map(([fbRole, value]) => {
      if (value === null) return `fallbacks.${fbRole}=off`;
      if (!Array.isArray(value)) return `fallbacks.${fbRole}=(非法)`;
      if (value.length === 0) return `fallbacks.${fbRole}=off`;
      const parts: string[] = [];
      for (const item of value) {
        if (!isPlainObject(item) || typeof item["provider"] !== "string" || typeof item["model"] !== "string") {
          return `fallbacks.${fbRole}=(非法)`;
        }
        parts.push(`${item["provider"]}/${item["model"]}`);
      }
      return `fallbacks.${fbRole}=${parts.join(" -> ")}`;
    });
  }

  /** models.byGroup 只读摘要（models_list 与 read 共用）：每群一行，只列该群覆盖的角色，null 显示为 off；防御未校验磁盘形状，不提供热写。 */
  function byGroupLines(file: ModelsFile): string[] {
    const rawByGroup = file.models?.byGroup as unknown;
    if (!rawByGroup || typeof rawByGroup !== "object" || Array.isArray(rawByGroup)) return [];
    const lines: string[] = [];
    for (const [groupKey, rawEntry] of Object.entries(rawByGroup as Record<string, unknown>)) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        lines.push(`byGroup[${groupKey}]: (非法条目)`);
        continue;
      }
      const roles = Object.entries(rawEntry as Record<string, unknown>).flatMap(([role, ref]) => {
        if (role === "fallbacks") return formatFallbacksSummary(ref);
        if (ref === null) return [`${role}=off`];
        if (ref && typeof ref === "object" && !Array.isArray(ref)) {
          const { provider, model } = ref as { provider?: unknown; model?: unknown };
          if (typeof provider === "string" && typeof model === "string") return [`${role}=${provider}/${model}`];
        }
        return [`${role}=(非法)`];
      });
      if (roles.length === 0) {
        lines.push(`byGroup[${groupKey}]: (空对象，重启会拒启)`);
      } else {
        lines.push(`byGroup[${groupKey}]: ${roles.join(", ")}`);
      }
    }
    return lines;
  }

  /** models 角色表现状（models_list 与 read 共用）。 */
  function modelsText(): string {
    const file = readModelsFile();
    const current = ROLES.map((role) => {
      const ref = file.models?.[role];
      if (ref === null) return `${role}=off`;
      return ref ? `${role}=${ref.provider}/${ref.model}` : `${role}=(未配置)`;
    }).join("; ");
    const emb = file.models?.embedding;
    const embText = emb
      ? `embedding=${emb.provider}/${emb.model} (dims ${emb.dimensions ?? 512})`
      : "embedding=(未配置)";
    // asr 与 embedding 同为全局独占只读角色：null = 显式关闭（off），缺失 = 未配置；改它要手改 config/models.json 后重启
    const asr = file.models?.asr;
    const asrText = asr === null ? "asr=off" : asr ? `asr=${asr.provider}/${asr.model}` : "asr=(未配置)";
    const rawGlobalFallbacks = (file.models as { fallbacks?: unknown } | undefined)?.fallbacks;
    const globalFallbackLines = rawGlobalFallbacks === undefined
      ? []
      : isPlainObject(rawGlobalFallbacks) && Object.keys(rawGlobalFallbacks).length === 0
        ? []
        : [`全局兜底：${formatFallbacksSummary(rawGlobalFallbacks).join(", ")}`];
    const available = Object.entries(file.providers ?? {}).map(
      ([name, provider]) => `- ${name}: ${(provider.models ?? []).map((m) => m.id).join(", ") || "(空)"}`,
    );
    return [
      `${p.messages["models_list_prefix"] ?? ""}${current}; ${embText}; ${asrText}`,
      ...globalFallbackLines,
      ...byGroupLines(file),
      p.messages["models_list_available"] ?? "",
      ...available,
      p.messages["models_image_hint"] ?? "",
    ].filter((line) => line.length > 0).join("\n");
  }

  /** fish.config 受控字段现状（read action）：生效值 + 逐字段生效时机 + 现存告警。 */
  function fishConfigText(): string {
    const { config, source, problems } = loadFishConfig({ path: fishConfigPath });
    const lines = [
      `${p.messages["config_read_config_header"] ?? ""}（${source}）`,
      ...CONFIG_FIELDS.map((spec) => {
        const value = (config as Record<string, unknown>)[spec.name];
        const rendered = value === undefined ? "(未配置)" : show(value);
        return `- ${spec.name} = ${rendered}（${effectLabel(spec.effect)}）`;
      }),
    ];
    if (problems.length > 0) {
      lines.push(renderTemplate(p.messages["config_read_problems"] ?? "{{problems}}", { problems: problems.join("；") }));
    }
    return lines.join("\n");
  }

  /** set：白名单校验（返回 FieldCheck）→ 整文件读改 → 原子写盘；读写失败直接抛回执文案。不存在的文件按空对象起底。 */
  function writeFishConfigField(spec: FishConfigFieldSpec, raw: unknown, path: readonly string[] = []): FieldCheck {
    let current: Record<string, unknown>;
    try {
      current = JSON.parse(readFileSync(fishConfigPath, "utf8")) as Record<string, unknown>;
    } catch (error) {
      // 文件不存在按空对象起底（首次 set 建档）；解析失败则拒绝写——不覆盖坏文件
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") current = {};
      else {
        throw new Error(renderTemplate(p.messages["config_read_failed"] ?? "{{error}}", {
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    let candidate = raw;
    if (typeof candidate === "string") {
      const text = candidate.trim();
      // 有些模型会把无类型的 value 参数统一序列化成字符串；布尔值必须先还原，
      // 否则 checkThinking/checkDrawEnabled 等严格类型校验会把 "false" 当成非法文本。
      if (text === "true" || text === "false") {
        candidate = text === "true";
      } else if (text.startsWith("{") || text.startsWith("[")) {
        try { candidate = JSON.parse(text); } catch { /* 交给原字段校验报形状错误 */ }
      }
    }
    if (path.length > 0) {
      const parent = current[spec.name];
      const merged = parent && typeof parent === "object" && !Array.isArray(parent)
        ? structuredClone(parent) as Record<string, unknown>
        : {};
      let cursor = merged;
      for (const segment of path.slice(0, -1)) {
        const next = cursor[segment];
        if (next !== undefined && (!next || typeof next !== "object" || Array.isArray(next))) {
          return { ok: false, reason: `${spec.name}.${path.join(".")} 的父级不是对象` };
        }
        cursor[segment] = next ?? {};
        cursor = cursor[segment] as Record<string, unknown>;
      }
      cursor[path.at(-1)!] = candidate;
      candidate = merged;
    }
    const result = spec.check(candidate);
    const target = `${spec.name}${path.length > 0 ? `.${path.join(".")}` : ""}`;
    const prefixes = path.map((_, idx) => `${spec.name}.${path.slice(0, idx + 1).join(".")}`);
    const targetProblem = result.ok && path.length > 0
      ? result.problems?.find((problem) =>
          problem.includes(target) || prefixes.some((prefix) => problem === prefix || problem.startsWith(`${prefix} `)),
        )
      : undefined;
    if (targetProblem) return { ok: false, reason: targetProblem };
    if (!result.ok) return result;
    current[spec.name] = result.value;
    try {
      writeJsonAtomic(fishConfigPath, current, { indent: 2, trailingNewline: true });
    } catch (error) {
      throw new Error(renderTemplate(p.messages["config_write_failed"] ?? "{{error}}", {
        error: error instanceof Error ? error.message : String(error),
      }));
    }
    console.log(`[鱼缸] config set fish.config.json ${target}=${show(result.value)} (${spec.effect})`);
    // ammo.dailyBudget 配置变更即灌入共享 bili 客户端（终验 #8）：热配置真正生效，
    // 不等下一次 scheduler tick；宿主侧启动/读路径的灌入在 src/index.ts（syncBiliBudget）
    if ((spec.name === "ammo" || spec.name === "video") && result.ok) {
      const budget = (result.value as { dailyBudget?: unknown }).dailyBudget;
      if (typeof budget === "number") getBiliClient().setDailyBudget(budget);
    }
    // 部分字段非法已回默认的（engage 块逐字段校验）：告警进审计日志与 set 回执（终审 #5/#7）
    for (const problem of result.problems ?? []) console.warn(`[鱼缸] 配置 ${problem}`);
    return result;
  }

  /** models.json 原子写盘（tmp + rename）。 */
  function saveModelsFile(file: ModelsFile): void {
    try {
      writeJsonAtomic(modelsPath, file, { indent: 2, trailingNewline: true });
    } catch (error) {
      throw new Error(renderTemplate(p.messages["models_write_failed"] ?? "{{error}}", {
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function badByGroupShape(target: string): never {
    throw new Error(renderTemplate(p.messages["models_bad_bygroup_shape"] ?? "{{target}}", { target }));
  }

  /** models 角色表写回：对话角色必须能在所选 provider 清单里查到，wan_image / image 是透传通道不校验；支持按群覆盖（byGroup）；tmp + rename 原子写。 */
  function writeModelRole(role: GroupModelRole, provider: string, model: string, group?: string): void {
    if (group) assertGroupKey(group);
    const file = readModelsFile();
    const entry = file.providers?.[provider];
    if (!entry) {
      throw new Error(renderTemplate(p.messages["models_unknown_provider"] ?? "{{providers}}", {
        provider,
        providers: Object.keys(file.providers ?? {}).join(", "),
      }));
    }
    if (!PASSTHROUGH_ROLES.has(role) && !(entry.models ?? []).some((m) => m.id === model)) {
      throw new Error(renderTemplate(p.messages["models_unknown_model"] ?? "{{models}}", {
        provider,
        model,
        models: (entry.models ?? []).map((m) => m.id).join(", ") || "(空)",
      }));
    }
    file.models = file.models ?? {};
    if (group) {
      const rawByGroup = file.models.byGroup as unknown;
      if (rawByGroup !== undefined && !isPlainObject(rawByGroup)) badByGroupShape("models.byGroup");
      const byGroup = (rawByGroup ?? {}) as Record<string, Record<string, unknown>>;
      const rawEntry = byGroup[group] as unknown;
      if (rawEntry !== undefined && !isPlainObject(rawEntry)) badByGroupShape(`models.byGroup["${group}"]`);
      const groupEntry = (rawEntry ?? {}) as Record<string, unknown>;
      if (role === "vision_fallback" && isPlainObject(groupEntry["fallbacks"]) && Object.hasOwn(groupEntry["fallbacks"], "vision")) {
        throw new Error(`models.byGroup["${group}"].fallbacks.vision 已存在，不能同时写入 vision_fallback（请先手动清理 config/models.json）`);
      }
      groupEntry[role] = { provider, model };
      byGroup[group] = groupEntry;
      file.models.byGroup = byGroup as ModelsFile["models"] extends { byGroup?: infer T } ? T : never;
      saveModelsFile(file);
      console.log(`[鱼缸] config models byGroup[${group}].${role} -> ${provider}/${model}`);
      return;
    }
    if (role === "vision_fallback" && isPlainObject((file.models as { fallbacks?: unknown }).fallbacks) && Object.hasOwn((file.models as { fallbacks: Record<string, unknown> }).fallbacks, "vision")) {
      throw new Error("models.fallbacks.vision 已存在，不能同时写入 vision_fallback（请先手动清理 config/models.json）");
    }
    file.models[role] = { provider, model };
    saveModelsFile(file);
    console.log(`[鱼缸] config models ${role} -> ${provider}/${model}`);
  }

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<ConfigArgs>(manifest),
    execute: async (args, api, context) => {
      // 双重身份闸：主人触发 + 主人私聊会话（群内轮 tool error 拒绝）
      await assertMasterPrivateRound(api as never, context);

      // 重启：双闸已过；必须单独调用——除 action 外任一属性（field / value / role / group / provider / model）有值直接拒绝，
      // 绝不静默丢掉混带的改配参数再重启（审查修复 F-33f14c686544）
      if (args.action === "restart") {
        const mixed = Object.keys(args).filter((key) => key !== "action" && (args as Record<string, unknown>)[key] !== undefined);
        if (mixed.length > 0) {
          console.log(`[鱼缸] config restart 拒绝混带参数: ${mixed.join(",")}`);
          throw new Error(p.messages["config_restart_alone"] ?? "config_restart_alone");
        }
        const text = await scheduleMasterRestart(deps, api as never, context);
        return { output: [{ type: "text", text }] };
      }

      if (args.action === "read") {
        console.log("[鱼缸] config read");
        return { output: [{ type: "text", text: `${fishConfigText()}\n\n${p.messages["config_read_models_header"] ?? ""}\n${modelsText()}` }] };
      }

      if (args.action === "models_list") {
        console.log("[鱼缸] config models_list");
        return { output: [{ type: "text", text: modelsText() }] };
      }

      if (args.action === "models_probe") {
        const provider = args.provider?.trim();
        const model = args.model?.trim();
        if (!provider || !model) throw new Error(p.messages["models_probe_missing"] ?? "models_probe_missing");
        try {
          const result = await probeFishModel(provider, model, { modelsPath, signal: context.abortSignal });
          console.log(`[鱼缸] config models_probe ${provider}/${model} ok ${result.elapsedMs}ms`);
          return {
            output: [{
              type: "text",
              text: renderTemplate(p.messages["models_probe_ok"] ?? "{{provider}}/{{model}}", {
                provider,
                model,
                elapsedMs: String(result.elapsedMs),
                stopReason: result.stopReason,
                text: result.text,
                input: String(result.usage.input),
                output: String(result.usage.output),
                cost: String(result.usage.cost),
              }),
            }],
          };
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          console.warn(`[鱼缸] config models_probe ${provider}/${model} failed: ${reason}`);
          throw new Error(renderTemplate(p.messages["models_probe_failed"] ?? "{{provider}}/{{model}}: {{reason}}", {
            provider,
            model,
            reason,
          }));
        }
      }

      if (args.action === "models_switch") {
        const role = args.role?.trim();
        const provider = args.provider?.trim();
        const model = args.model?.trim();
        const group = args.group?.trim();
        if (!role || !provider || !model) throw new Error(p.messages["models_switch_missing"] ?? "models_switch_missing");
        if (!(ROLES as readonly string[]).includes(role)) throw new Error(p.messages["models_bad_role"] ?? "models_bad_role");
        writeModelRole(role as GroupModelRole, provider, model, group || undefined);
        return {
          output: [{
            type: "text",
            // 私聊覆盖（group="private"，所有平台的主人私聊共用）与按群覆盖分开回执
            text: group === PRIVATE_OVERRIDE_KEY
              ? renderTemplate(p.messages["models_switch_private_done"] ?? "{{role}}", { role, provider, model })
              : group
                ? renderTemplate(p.messages["models_switch_group_done"] ?? "{{group}}.{{role}}", { group, role, provider, model })
                : renderTemplate(p.messages["models_switch_done"] ?? "{{role}}", { role, provider, model }),
          }],
        };
      }

      if (args.action === "models_clear") {
        const group = args.group?.trim();
        const role = args.role?.trim();
        if (!group && !role) throw new Error(p.messages["models_clear_missing"] ?? "models_clear_missing");
        if (group) assertGroupKey(group);
        if (role && !(ROLES as readonly string[]).includes(role)) {
          throw new Error(p.messages["models_bad_role"] ?? "models_bad_role");
        }
        const file = readModelsFile();
        if (group && role) {
          const target = `byGroup[${group}].${role}`;
          const rawByGroup = file.models?.byGroup as unknown;
          if (rawByGroup === undefined) {
            return { output: [{ type: "text", text: renderTemplate(p.messages["models_clear_noop"] ?? "{{target}}", { target }) }] };
          }
          if (!isPlainObject(rawByGroup)) badByGroupShape("models.byGroup");
          const rawEntry = Object.hasOwn(rawByGroup, group) ? rawByGroup[group] : undefined;
          if (rawEntry === undefined) {
            return { output: [{ type: "text", text: renderTemplate(p.messages["models_clear_noop"] ?? "{{target}}", { target }) }] };
          }
          if (!isPlainObject(rawEntry)) badByGroupShape(`models.byGroup["${group}"]`);
          if (!Object.hasOwn(rawEntry, role)) {
            return { output: [{ type: "text", text: renderTemplate(p.messages["models_clear_noop"] ?? "{{target}}", { target }) }] };
          }
          delete rawEntry[role];
          if (Object.keys(rawEntry).length === 0) delete rawByGroup[group];
          if (Object.keys(rawByGroup).length === 0 && file.models) delete file.models.byGroup;
          saveModelsFile(file);
          console.log(`[鱼缸] config models clear byGroup[${group}].${role}`);
          return {
            output: [{
              type: "text",
              text: group === PRIVATE_OVERRIDE_KEY
                ? renderTemplate(p.messages["models_clear_private_role_done"] ?? "{{role}}", { role })
                : renderTemplate(p.messages["models_clear_group_role_done"] ?? "{{group}}.{{role}}", { group, role }),
            }],
          };
        }
        if (group) {
          const target = `byGroup[${group}]`;
          const rawByGroup = file.models?.byGroup as unknown;
          if (rawByGroup === undefined) {
            return { output: [{ type: "text", text: renderTemplate(p.messages["models_clear_noop"] ?? "{{target}}", { target }) }] };
          }
          if (!isPlainObject(rawByGroup)) badByGroupShape("models.byGroup");
          if (!Object.hasOwn(rawByGroup, group)) {
            return { output: [{ type: "text", text: renderTemplate(p.messages["models_clear_noop"] ?? "{{target}}", { target }) }] };
          }
          delete rawByGroup[group];
          if (Object.keys(rawByGroup).length === 0 && file.models) delete file.models.byGroup;
          saveModelsFile(file);
          console.log(`[鱼缸] config models clear byGroup[${group}]`);
          return {
            output: [{
              type: "text",
              text: group === PRIVATE_OVERRIDE_KEY
                ? renderTemplate(p.messages["models_clear_private_all_done"] ?? "", {})
                : renderTemplate(p.messages["models_clear_group_all_done"] ?? "{{group}}", { group }),
            }],
          };
        }
        // 仅 role，无 group：清除全局可选角色
        const globalRole = role as GroupModelRole;
        if (globalRole === "main") {
          throw new Error(p.messages["models_clear_main_forbidden"] ?? "models_clear_main_forbidden");
        }
        if (!file.models || !Object.hasOwn(file.models, globalRole)) {
          return { output: [{ type: "text", text: renderTemplate(p.messages["models_clear_noop"] ?? "{{target}}", { target: globalRole }) }] };
        }
        delete file.models[globalRole];
        saveModelsFile(file);
        console.log(`[鱼缸] config models clear ${globalRole}`);
        return {
          output: [{
            type: "text",
            text: renderTemplate(p.messages["models_clear_global_done"] ?? "{{role}}", { role: globalRole }),
          }],
        };
      }

      if (args.action === "models_disable") {
        const group = args.group?.trim();
        const role = args.role?.trim();
        const disableable = role !== undefined && (DISABLEABLE_GROUP_ROLES as readonly string[]).includes(role);
        // planner 允许不传 group：全局 models.planner = null（全局禁用裁判，候选链恒空、不偷跑 main）
        if (!role || (!group && !(disableable && role === "planner"))) throw new Error(p.messages["models_disable_missing"] ?? "models_disable_missing");
        if (group) assertGroupKey(group);
        if (!disableable) {
          throw new Error(p.messages["models_disable_bad_role"] ?? "models_disable_bad_role");
        }
        const file = readModelsFile();
        file.models = file.models ?? {};
        if (!group) {
          file.models.planner = null;
          saveModelsFile(file);
          console.log("[鱼缸] config models planner -> off");
          return {
            output: [{ type: "text", text: renderTemplate(p.messages["models_disable_global_done"] ?? "{{role}}", { role }) }],
          };
        }
        const rawByGroup = file.models.byGroup as unknown;
        if (rawByGroup !== undefined && !isPlainObject(rawByGroup)) badByGroupShape("models.byGroup");
        const byGroup = (rawByGroup ?? {}) as Record<string, Record<string, unknown>>;
        const rawEntry = byGroup[group] as unknown;
        if (rawEntry !== undefined && !isPlainObject(rawEntry)) badByGroupShape(`models.byGroup["${group}"]`);
        const groupEntry = (rawEntry ?? {}) as Record<string, unknown>;
        if (role === "vision_fallback" && isPlainObject(groupEntry["fallbacks"]) && Object.hasOwn(groupEntry["fallbacks"], "vision")) {
          throw new Error(`models.byGroup["${group}"].fallbacks.vision 已存在，不能同时写入 vision_fallback（请改为在 fallbacks.vision 设 [] 或 null）`);
        }
        groupEntry[role] = null;
        byGroup[group] = groupEntry;
        file.models.byGroup = byGroup as ModelsFile["models"] extends { byGroup?: infer T } ? T : never;
        saveModelsFile(file);
        console.log(`[鱼缸] config models byGroup[${group}].${role} -> off`);
        return {
          output: [{
            type: "text",
            text: group === PRIVATE_OVERRIDE_KEY
              ? renderTemplate(p.messages["models_disable_private_done"] ?? "{{role}}", { role })
              : renderTemplate(p.messages["models_disable_done"] ?? "{{group}}.{{role}}", { group, role }),
          }],
        };
      }

      // set：白名单外的字段与不合法的值都以 tool 错误拒绝，不落盘
      const field = args.field?.trim() ?? "";
      let segments = field.split(".");
      const top = segments.shift() ?? "";
      if (top === "compact" && segments[0] === "byModel" && segments.length > 2) {
        segments = [segments[0], segments.slice(1).join(".")];
      }
      const spec = CONFIG_FIELDS.find((candidate) => candidate.name === top);
      const invalidPath = segments.some((segment) => !segment || ["__proto__", "prototype", "constructor"].includes(segment));
      if (!spec || invalidPath || (segments.length > 0 && !OBJECT_CONFIG_FIELDS.has(top))) {
        throw new Error(renderTemplate(p.messages["config_unknown_field"] ?? "{{field}}", { field }));
      }
      const result = writeFishConfigField(spec, args.value, segments);
      if (!result.ok) throw new Error(renderTemplate(p.messages["config_bad_value"] ?? "{{reason}}", { field, reason: result.reason }));
      const lines = [renderTemplate(p.messages["config_set_done"] ?? "{{field}}", {
        field: spec.name,
        value: show(result.value),
        effect: effectLabel(spec.effect),
      })];
      // 部分字段非法已回默认：逐字段告警附在回执里（终审 #5，复用 read 的告警模板）
      if (result.problems?.length) {
        lines.push(renderTemplate(p.messages["config_read_problems"] ?? "{{problems}}", { problems: result.problems.join("；") }));
      }
      // news.targetGroup 域约束提示（外部计划 E8 接口位）：这里只做格式校验，
      // GROUPS 白名单域校验在运行时消费处（E7 播报编排）执行
      const targetGroup = spec.name === "news" ? (result.value as { targetGroup?: unknown } | undefined)?.targetGroup : undefined;
      if (typeof targetGroup === "string" && targetGroup !== "") {
        lines.push(renderTemplate(p.messages["config_news_targetgroup_domain"] ?? "{{group}}", { group: targetGroup }));
      }
      if (spec.effect === "restart") lines.push(p.messages["config_restart_reminder"] ?? "");
      return { output: [{ type: "text", text: lines.filter((line) => line.length > 0).join("\n") }] };
    },
  });
}
