/**
 * Pure, testable sandbox configuration helpers for scripts/itbed/launch.ts.
 * Zero top-level CLI side effects.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { RoleThinkingLevel } from "../../src/model/config-schema.ts";
import { resolveReplayModelRef } from "./replay-pricing.ts";

export function prepareSandboxModelConfig(opts: {
  modelMode: string;
  repoModelsPath: string;
  repoAuthPath: string;
  runtimeConfigDir: string;
  fauxModelPort: number;
  thinking?: RoleThinkingLevel;
  targetGroups?: readonly string[];
}): { mode: "faux" | "real"; mainModelId: string; startFauxModel: boolean } {
  mkdirSync(opts.runtimeConfigDir, { recursive: true });
  const dstModels = join(opts.runtimeConfigDir, "models.json");
  const dstAuth = join(opts.runtimeConfigDir, "auth.json");
  const rawMode = opts.modelMode.trim() || "faux";

  if (rawMode === "faux") {
    writeFileSync(
      dstModels,
      `${JSON.stringify(
        {
          models: {
            main: { provider: "itbed-faux", model: "itbed-faux" },
            vision: { provider: "itbed-faux", model: "itbed-faux" },
            vision_fallback: { provider: "itbed-faux", model: "itbed-faux" },
          },
          providers: {
            "itbed-faux": {
              api: "openai-completions",
              baseUrl: `http://127.0.0.1:${opts.fauxModelPort}/v1`,
              models: [{ id: "itbed-faux", reasoning: false, input: ["text", "image"], contextWindow: 100000, maxTokens: 4096 }],
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(dstAuth, `${JSON.stringify({ "itbed-faux": { type: "api_key", key: "itbed-faux-key" } }, null, 2)}\n`);
    return { mode: "faux", mainModelId: "itbed-faux", startFauxModel: true };
  }

  // Real model mode: copy models.json (never mutate repo copy), symlink auth.json (never copy secrets).
  const parsed = JSON.parse(readFileSync(opts.repoModelsPath, "utf8")) as {
    models?: {
      main?: { provider?: string; model?: string; thinking?: RoleThinkingLevel };
      byGroup?: Record<string, Record<string, unknown>>;
      fallbacks?: Record<string, unknown>;
    };
    providers?: Record<string, unknown>;
  };

  const normalizeGroupKey = (g: string): string => {
    const trimmed = g.trim();
    return /^\d+$/.test(trimmed) ? `qq:group:${trimmed}` : trimmed;
  };
  const targetGroupKeys = opts.targetGroups && opts.targetGroups.length > 0
    ? new Set(opts.targetGroups.map(normalizeGroupKey))
    : undefined;

  let mainModelId = parsed.models?.main?.model ?? "unknown";
  if (rawMode !== "real") {
    const ref = resolveReplayModelRef(parsed, rawMode);
    parsed.models = parsed.models ?? {};
    const prevMain = parsed.models.main;
    const sameMain = prevMain?.provider === ref.provider && prevMain?.model === ref.model;
    const preservedMainThinking = opts.thinking === undefined && sameMain ? prevMain?.thinking : undefined;
    parsed.models.main = {
      provider: ref.provider,
      model: ref.model,
      ...(preservedMainThinking !== undefined ? { thinking: preservedMainThinking } : {}),
    };
    if (parsed.models.byGroup && typeof parsed.models.byGroup === "object") {
      if (targetGroupKeys) {
        for (const groupKey of targetGroupKeys) {
          const groupOverride = parsed.models.byGroup[groupKey];
          if (groupOverride && typeof groupOverride === "object") {
            const prevGMain = groupOverride.main as { provider?: string; model?: string; thinking?: RoleThinkingLevel } | undefined;
            const sameG = prevGMain?.provider === ref.provider && prevGMain?.model === ref.model;
            const preservedGThinking = opts.thinking === undefined && sameG ? prevGMain?.thinking : undefined;
            groupOverride.main = {
              provider: ref.provider,
              model: ref.model,
              ...(preservedGThinking !== undefined ? { thinking: preservedGThinking } : {}),
            };
          }
        }
      } else {
        for (const [groupId, groupOverride] of Object.entries(parsed.models.byGroup)) {
          if (groupOverride && typeof groupOverride === "object" && "main" in groupOverride) {
            delete groupOverride.main;
          }
          if (!groupOverride || typeof groupOverride !== "object" || Object.keys(groupOverride).length === 0) {
            delete parsed.models.byGroup[groupId];
          }
        }
        if (Object.keys(parsed.models.byGroup).length === 0) {
          delete parsed.models.byGroup;
        }
      }
    }
    if (parsed.models.fallbacks && typeof parsed.models.fallbacks === "object") {
      parsed.models.fallbacks.main = [];
    }
    mainModelId = ref.model;
  }

  if (opts.thinking !== undefined) {
    parsed.models = parsed.models ?? {};
    if (parsed.models.main && typeof parsed.models.main === "object") {
      parsed.models.main.thinking = opts.thinking;
    }
    if (parsed.models.byGroup && typeof parsed.models.byGroup === "object") {
      for (const [groupId, groupOverride] of Object.entries(parsed.models.byGroup)) {
        if (targetGroupKeys && !targetGroupKeys.has(groupId)) continue;
        if (groupOverride && typeof groupOverride === "object" && groupOverride.main && typeof groupOverride.main === "object") {
          (groupOverride.main as { thinking?: RoleThinkingLevel }).thinking = opts.thinking;
        }
      }
    }
  }

  writeFileSync(dstModels, `${JSON.stringify(parsed, null, 2)}\n`);
  if (existsSync(dstAuth)) unlinkSync(dstAuth);
  symlinkSync(opts.repoAuthPath, dstAuth, "file");
  return { mode: "real", mainModelId, startFauxModel: false };
}

export interface BuildIsolatedFishEnvOpts {
  baseEnv?: NodeJS.ProcessEnv;
  runtimeDir: string;
  sbVar: string;
  napcatPort: number;
  sixtyPort: number;
  biliPort: number;
  /** 仅在真模型且显式放行真实 video 工具时为 true：清空 BILI_BASE_URL 回退真实 B 站 API（缺省一律指向本地 faux B 站）。 */
  useRealBili?: boolean;
  wsToken: string;
  groups: readonly string[];
  masterQq: string;
  protocolQq: string;
  explicitComfyUrl?: string;
  explicitLocalDrawLlmUrl?: string;
  explicitRendererUrl?: string;
  explicitSandboxUrl?: string;
  explicitBrowserServerUrl?: string;
  explicitBrowserServerToken?: string;
  explicitPiWorkerSidecarUrl?: string;
  explicitPiWorkerSidecarToken?: string;
  replayEnabled?: boolean;
  replayManualBeats?: boolean;
  replayToolPolicyJson?: string;
  replayToolLogPath?: string;
  replayControlPort?: number;
  replayControlToken?: string;
  extraEnv?: NodeJS.ProcessEnv;
}

/** Build an isolated fish process env, explicitly clearing leaked sidecar env vars from parent shell. */
export function buildIsolatedFishEnv(opts: BuildIsolatedFishEnvOpts): NodeJS.ProcessEnv {
  const base = opts.baseEnv ?? {};
  void base;
  const groupsCsv = opts.groups.join(",");
  return {
    // Faux identity (never production groups/master)
    ONEBOT_WS_URL: `ws://127.0.0.1:${opts.napcatPort}`,
    ONEBOT_TOKEN: opts.wsToken,
    GROUPS: groupsCsv,
    MASTER_QQ: opts.masterQq,
    PROTOCOL_QQ: opts.protocolQq,
    WEEKLY_GROUP_ID: opts.groups[0] ?? "",
    BYPASS_GROUPS: "",
    AMBIENT_CHANCE_BY_GROUP: "",
    // Faux upstreams（真模型显式放行 video 工具时 BILI_BASE_URL 置空回退真实 B 站 API）
    SIXTY_BASE_URL: `http://127.0.0.1:${opts.sixtyPort}`,
    BILI_BASE_URL: opts.useRealBili ? "" : `http://127.0.0.1:${opts.biliPort}`,
    // Isolated sandbox paths
    YUGANG_ROOT: opts.runtimeDir,
    YUGANG_HOME: opts.sbVar,
    MEDIA_ROOT: join(opts.sbVar, "media"),
    WORKSPACE_ROOT: join(opts.sbVar, "workspace"),
    PROMPT_ROOT: join(opts.runtimeDir, "prompt"),
    // Explicitly clear leaked host sidecar env vars unless caller passed them explicitly
    COMFYUI_URL: opts.explicitComfyUrl ?? "",
    LOCAL_DRAW_LLM_URL: opts.explicitLocalDrawLlmUrl ?? "",
    RENDERER_URL: opts.explicitRendererUrl ?? "",
    SANDBOX_URL: opts.explicitSandboxUrl ?? "",
    BROWSER_SERVER_URL: opts.explicitBrowserServerUrl ?? "",
    BROWSER_SERVER_TOKEN: opts.explicitBrowserServerToken ?? "",
    PI_WORKER_SIDECAR_URL: opts.explicitPiWorkerSidecarUrl ?? "",
    PI_WORKER_SIDECAR_TOKEN: opts.explicitPiWorkerSidecarToken ?? "",
    PI_WORKER_BRIDGE_PORT: "",
    PI_WORKER_PORT: "",
    // Replay hooks & control plane
    ...(opts.replayEnabled ? { YUGANG_REPLAY: "1" } : {}),
    ...(opts.replayManualBeats ? { YUGANG_REPLAY_MANUAL_BEATS: "1" } : {}),
    ...(opts.replayToolPolicyJson ? { YUGANG_REPLAY_TOOL_POLICY: opts.replayToolPolicyJson } : {}),
    ...(opts.replayToolLogPath ? { YUGANG_REPLAY_TOOL_LOG: opts.replayToolLogPath } : {}),
    ...(opts.replayControlPort !== undefined ? { YUGANG_REPLAY_CONTROL_PORT: String(opts.replayControlPort) } : {}),
    ...(opts.replayControlToken ? { YUGANG_REPLAY_CONTROL_TOKEN: opts.replayControlToken } : {}),
    ...(opts.extraEnv ?? {}),
  };
}

/**
 * Copy ONLY explicitly referenced inbound/* image files from sourceMediaRoot into sandbox-private targetAssetsDir.
 * Never symlinks or modifies sourceMediaRoot; rejects traversal and symlinks.
 */
export function stageReferencedMediaAssets(opts: {
  sourceMediaRoot: string;
  refs: readonly string[];
  targetAssetsDir: string;
}): Map<string, string> {
  const root = resolve(opts.sourceMediaRoot);
  const dstDir = resolve(opts.targetAssetsDir);
  mkdirSync(dstDir, { recursive: true });
  const mapped = new Map<string, string>();
  const seen = new Set<string>();

  for (const rawRef of opts.refs) {
    const ref = rawRef.replace(/\\/g, "/").replace(/^\/+/, "").trim();
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    if (ref.includes("..") || ref.startsWith(".")) continue;
    let src = resolve(root, ref);
    if ((!src.startsWith(root + "/") || !existsSync(src)) && basename(root) === "inbound" && ref.startsWith("inbound/")) {
      src = resolve(root, ref.slice("inbound/".length));
    }
    if (!src.startsWith(root + "/")) continue;
    if (!existsSync(src)) continue;
    let st;
    try {
      st = lstatSync(src);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;

    const ext = extname(basename(src)).toLowerCase() || ".bin";
    const hash = createHash("sha256").update(ref).digest("hex").slice(0, 12);
    const stagedName = `staged_${hash}${ext}`;
    const dst = join(dstDir, stagedName);
    copyFileSync(src, dst);
    mapped.set(ref, stagedName);
  }
  return mapped;
}

const MEME_IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

/**
 * 单向拷贝表情包库到 sandbox 私有 targetMemesDir：校验 sourceMemesDir 是真实目录（非软链）且含合法 JSON 数组
 * index.json，然后拷 index.json 与其直接子级普通图片文件；拒绝符号链接 / 目录 / 路径穿越。绝不修改或软链 sourceMemesDir。
 */
export function stageMemesDir(opts: { sourceMemesDir: string; targetMemesDir: string }): { copied: number; indexEntries: number } {
  const srcDir = resolve(opts.sourceMemesDir);
  const dstDir = resolve(opts.targetMemesDir);
  if (!existsSync(srcDir)) throw new Error(`--memes-dir 不存在：${srcDir}`);
  const srcStat = lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`--memes-dir 必须是真实目录（不接受符号链接）：${srcDir}`);
  }
  const srcIndex = lstatSync(join(srcDir, "index.json"));
  if (srcIndex.isSymbolicLink() || !srcIndex.isFile()) throw new Error(`--memes-dir/index.json 必须是普通文件：${srcDir}`);
  const parsed = JSON.parse(readFileSync(join(srcDir, "index.json"), "utf8")) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`--memes-dir/index.json 必须是 JSON 数组：${srcDir}`);

  mkdirSync(dstDir, { recursive: true });
  copyFileSync(join(srcDir, "index.json"), join(dstDir, "index.json"));
  let copied = 0;
  for (const name of readdirSync(srcDir)) {
    if (name.startsWith(".") || name.includes("/") || name.includes("\\") || name === "..") continue;
    if (!MEME_IMAGE_EXTS.has(extname(name).toLowerCase())) continue;
    const st = lstatSync(join(srcDir, name));
    if (st.isSymbolicLink() || !st.isFile()) continue;
    copyFileSync(join(srcDir, name), join(dstDir, name));
    copied += 1;
  }
  return { copied, indexEntries: parsed.length };
}
