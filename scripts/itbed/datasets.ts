import { existsSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { ROLE_THINKING_LEVELS, type RoleThinkingLevel } from "../../src/model/config-schema.ts";
import { REPO_ROOT } from "../../src/paths.ts";

export type ResolvedReplayDataset =
  | {
      readonly kind: "preset" | "file";
      readonly name: string;
      readonly inputPath: string;
      readonly mediaRoot?: string;
      readonly defaultBeats?: number;
      readonly defaultWarmup?: number;
    }
  | {
      readonly kind: "group";
      readonly name: string;
      readonly groupId: string;
      readonly day: string;
      readonly limit: number;
    };

export interface PresetDatasetEntry {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly relPath: string;
  readonly mediaRelPath?: string;
  readonly defaultBeats?: number;
  readonly defaultWarmup: number;
  readonly description: string;
}

const PRESET_DATASETS: readonly PresetDatasetEntry[] = Object.freeze([
  {
    name: "adult-innuendo",
    aliases: ["adult", "innuendo"],
    relPath: "scripts/itbed/datasets/adult-innuendo.jsonl",
    defaultBeats: 8,
    defaultWarmup: 0,
    description: "8 拍高强度擦边/双关群聊回归集",
  },
  {
    name: "private-rp",
    aliases: ["rp", "private"],
    relPath: "scripts/itbed/datasets/private-rp.jsonl",
    defaultBeats: 6,
    defaultWarmup: 0,
    description: "6 轮私聊角色扮演多轮回归集（含重复招牌括号动作）",
  },
  {
    name: "feature-suite",
    aliases: ["features", "suite"],
    relPath: "scripts/itbed/datasets/feature-suite.jsonl",
    mediaRelPath: "scripts/itbed/datasets/media",
    defaultBeats: 13,
    defaultWarmup: 12,
    description: "全功能入口黄金回归集（含图片/动图/指令/撤回/换页）",
  },
  {
    name: "router-golden",
    aliases: ["router"],
    relPath: "scripts/itbed/datasets/router-golden.jsonl",
    defaultWarmup: 0,
    description: "薄 Router 路由分流黄金集",
  },
  {
    name: "curfew-gap-smoke",
    aliases: ["curfew"],
    relPath: "scripts/itbed/datasets/curfew-gap-smoke.jsonl",
    defaultBeats: 2,
    defaultWarmup: 1,
    description: "凌晨宵禁窗口 + 跨预热引用 + 2h 间隔防自动冲刷冒烟集",
  },
]);

export function parseReplayThinking(raw: string): RoleThinkingLevel {
  const normalized = raw.trim().toLowerCase();
  if ((ROLE_THINKING_LEVELS as readonly string[]).includes(normalized)) {
    return normalized as RoleThinkingLevel;
  }
  throw new Error(`无效的 --thinking 档位：${raw}（可选：${ROLE_THINKING_LEVELS.join("|")}）`);
}

export function listPresetDatasets(
  repoRoot: string = REPO_ROOT,
): Array<{ name: string; aliases: string[]; path: string; defaultWarmup: number; defaultBeats?: number; mediaRoot?: string; description: string }> {
  return PRESET_DATASETS.map((entry) => ({
    name: entry.name,
    aliases: [...entry.aliases],
    path: join(repoRoot, entry.relPath),
    defaultWarmup: entry.defaultWarmup,
    ...(entry.defaultBeats !== undefined ? { defaultBeats: entry.defaultBeats } : {}),
    ...(entry.mediaRelPath ? { mediaRoot: join(repoRoot, entry.mediaRelPath) } : {}),
    description: entry.description,
  }));
}

const GROUP_SPEC_RE = /^group:(\d{4,15})(?:@(\d{4}-\d{2}-\d{2}|latest)(?::(\d+))?)?$/;

export function resolveReplayDataset(
  spec: string,
  opts?: { repoRoot?: string; cwd?: string },
): ResolvedReplayDataset {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("--data 不能为空");
  }

  // 1) 群原话簿引用：group:<id>[@YYYY-MM-DD|latest[:limit]]
  if (trimmed.startsWith("group:")) {
    const match = GROUP_SPEC_RE.exec(trimmed);
    if (!match) {
      throw new Error(`无效的群数据集格式：${trimmed}（期望 group:<groupId>[@YYYY-MM-DD|latest[:N]]）`);
    }
    const groupId = match[1]!;
    const day = match[2] ?? "latest";
    const limitRaw = match[3] ? Number(match[3]) : 40;
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 500) {
      throw new Error(`群数据集条数上限须为 1..500 的整数：${match[3]}`);
    }
    return { kind: "group", name: trimmed, groupId, day, limit: limitRaw };
  }

  const repoRoot = opts?.repoRoot ?? REPO_ROOT;
  const cwd = opts?.cwd ?? process.cwd();

  // 2) 内置命名 preset（及其别名）
  const lowered = trimmed.toLowerCase();
  const preset = PRESET_DATASETS.find(
    (item) => item.name === lowered || item.aliases.includes(lowered),
  );
  if (preset) {
    const inputPath = join(repoRoot, preset.relPath);
    if (!existsSync(inputPath)) {
      throw new Error(`内置数据集文件缺失：${inputPath}`);
    }
    return {
      kind: "preset",
      name: preset.name,
      inputPath,
      ...(preset.mediaRelPath ? { mediaRoot: join(repoRoot, preset.mediaRelPath) } : {}),
      ...(preset.defaultBeats !== undefined ? { defaultBeats: preset.defaultBeats } : {}),
      defaultWarmup: preset.defaultWarmup,
    };
  }

  // 3) 本地文件路径或目录（明确拒绝非 .jsonl 文件与不存在路径）
  const candidate = resolve(cwd, trimmed);
  if (!existsSync(candidate)) {
    const known = PRESET_DATASETS.map((p) => p.name).join(", ");
    throw new Error(`未知数据集或不存在的路径：${trimmed}（可用 preset：${known}；或 group:<id>[@day[:N]]）`);
  }
  const st = statSync(candidate);
  if (st.isDirectory()) {
    return { kind: "file", name: basename(candidate), inputPath: candidate };
  }
  if (!st.isFile() || extname(candidate).toLowerCase() !== ".jsonl") {
    throw new Error(`--data 文件仅支持 .jsonl 或目录：${trimmed}`);
  }
  return { kind: "file", name: basename(candidate), inputPath: candidate };
}
