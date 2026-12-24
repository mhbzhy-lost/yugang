/**
 * Pure, testable sandbox configuration helpers for scripts/itbed/launch.ts.
 * Zero top-level CLI side effects.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { resolveReplayModelRef } from "./replay-pricing.ts";

export function prepareSandboxModelConfig(opts: {
  modelMode: string;
  repoModelsPath: string;
  repoAuthPath: string;
  runtimeConfigDir: string;
  fauxModelPort: number;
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
      main?: { provider?: string; model?: string };
      byGroup?: Record<string, Record<string, unknown>>;
      fallbacks?: Record<string, unknown>;
    };
    providers?: Record<string, unknown>;
  };

  let mainModelId = parsed.models?.main?.model ?? "unknown";
  if (rawMode !== "real") {
    const ref = resolveReplayModelRef(parsed, rawMode);
    parsed.models = parsed.models ?? {};
    parsed.models.main = { provider: ref.provider, model: ref.model };
    if (parsed.models.byGroup && typeof parsed.models.byGroup === "object") {
      for (const groupOverride of Object.values(parsed.models.byGroup)) {
        if (groupOverride && typeof groupOverride === "object" && "main" in groupOverride) {
          delete groupOverride.main;
        }
      }
    }
    if (parsed.models.fallbacks && typeof parsed.models.fallbacks === "object") {
      parsed.models.fallbacks.main = [];
    }
    mainModelId = ref.model;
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
    // Faux upstreams
    SIXTY_BASE_URL: `http://127.0.0.1:${opts.sixtyPort}`,
    BILI_BASE_URL: `http://127.0.0.1:${opts.biliPort}`,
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
    const src = resolve(root, ref);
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
