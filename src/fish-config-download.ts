/**
 * fish.config.json 的 `download` 热配置校验与有效下载目录计算。
 *
 * - 空串 `""` = 使用下载器默认根目录（容器栈即 `/downloads` → 宿主 `/Volumes/WD HC320/下载`）；
 * - 相对子目录（如 `"yugang"` / `"anime/2026"`）拼接到根目录下；
 * - 绝对路径：容器模式（`envDownloadDir === "/downloads"`）仅允许 `/downloads` 前缀；
 *   外接非容器 aria2 时允许合法的非系统敏感根绝对路径。
 */
import { posix } from "node:path";
import { str } from "@earendil-works/pi-schema";
import { checkSoftObjectBlock } from "./fish-config-schema.ts";
import type { FieldCheck } from "./fish-config.ts";

export interface DownloadConfig {
  readonly dir: string;
}

export const DEFAULT_DOWNLOAD_CONFIG: DownloadConfig = { dir: "" };

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const SYSTEM_ROOT_PREFIXES = [
  "/tmp",
  "/config",
  "/etc",
  "/proc",
  "/var",
  "/app",
  "/data",
  "/private",
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/root",
  "/dev",
  "/sys",
  "/boot",
  "/opt",
  "/Library",
] as const;

export function isBlockedSystemRoot(path: string): boolean {
  const normalized = posix.normalize(path);
  return SYSTEM_ROOT_PREFIXES.some((root) => normalized === root || normalized.startsWith(`${root}/`));
}

function hasUnsafeSegment(path: string): boolean {
  return path.split("/").some((seg) => seg === "." || seg === "..");
}

function isContainerDownloadMode(env: NodeJS.ProcessEnv): boolean {
  return env.ARIA2_DOWNLOAD_DIR?.trim() === "/downloads" || env.YUGANG_CONTAINER === "1";
}

/** 校验 `download.dir` 单个字符串值；失败文案不带字段前缀（由上层拼成 `download.dir ...`）。 */
export function validateDownloadDir(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") return { ok: false, reason: "必须是字符串" };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: "" };
  if (trimmed.length > 256) return { ok: false, reason: "长度不能超过 256 个字符" };
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, reason: "不能包含空字节或控制字符" };
  if (trimmed.includes("\\")) return { ok: false, reason: "不能包含反斜杠" };
  if (hasUnsafeSegment(trimmed)) return { ok: false, reason: "不能包含 '.' 或 '..' 路径段" };

  const containerMode = isContainerDownloadMode(env);
  if (trimmed.startsWith("/")) {
    const normalized = posix.normalize(trimmed).replace(/\/+$/, "") || "/";
    if (normalized === "/") return { ok: false, reason: "不能是根目录 '/'" };
    if (isBlockedSystemRoot(normalized)) return { ok: false, reason: `禁止写入系统敏感目录（${normalized}）` };
    if (containerMode && normalized !== "/downloads" && !normalized.startsWith("/downloads/")) {
      return { ok: false, reason: "容器模式下仅允许相对子目录或 /downloads 子路径" };
    }
    return { ok: true, value: normalized };
  }

  if (!containerMode && !env.ARIA2_DOWNLOAD_DIR?.trim()) {
    return { ok: false, reason: "外接模式下未配置 ARIA2_DOWNLOAD_DIR 时请填写绝对路径" };
  }
  return { ok: true, value: trimmed.replace(/\/+$/, "") };
}

const checkDownloadSoft = checkSoftObjectBlock<Partial<DownloadConfig>, DownloadConfig>(
  "download",
  {
    dir: { schema: str(), reason: "download.dir 必须是字符串" },
  },
  {
    scanCredentials: true,
    requireAtLeastOne: {
      emptyReason: "download 至少要有一个合法字段（dir）",
      withProblemsPrefix: "download 至少要有一个合法字段",
    },
    finalize: (parsed) => ({ dir: parsed.dir ?? "" }),
  },
);

/**
 * 校验 `download` 块。
 * - 先经 `checkSoftObjectBlock` 做 plain object / 凭据键整块拒绝 / 未知键告警；
 * - 再对 `dir` 做严格路径校验，非法告警固定以 `"download.dir "` 开头以匹配 `writeFishConfigField`。
 */
export function checkDownloadConfigBlock(raw: unknown): FieldCheck<DownloadConfig> {
  const base = checkDownloadSoft(raw);
  if (!base.ok) return base;
  const checked = validateDownloadDir(base.value.dir);
  if (!checked.ok) {
    return { ok: false, reason: `download.dir ${checked.reason}` };
  }
  return {
    ok: true,
    value: { dir: checked.value },
    ...(base.problems && base.problems.length > 0 ? { problems: base.problems } : {}),
  };
}

/**
 * 计算本次提交传给 aria2 的有效下载目录。
 * - 返回 `undefined` 表示不覆盖，沿用 aria2 默认根目录；
 * - 容器模式（`envDownloadDir === "/downloads"`）拒绝 `/downloads` 以外的绝对路径。
 */
export function resolveEffectiveDownloadDir(configDir: string | undefined, envDownloadDir?: string): string | undefined {
  const effectiveEnv: NodeJS.ProcessEnv = envDownloadDir !== undefined ? { ARIA2_DOWNLOAD_DIR: envDownloadDir } : {};
  const validated = validateDownloadDir(configDir ?? "", effectiveEnv);
  if (!validated.ok || validated.value === "") return undefined;

  if (validated.value.startsWith("/")) {
    return validated.value;
  }

  const baseRoot = envDownloadDir && envDownloadDir.trim().startsWith("/")
    ? posix.normalize(envDownloadDir.trim()).replace(/\/+$/, "")
    : undefined;
  if (!baseRoot) return undefined;
  const joined = posix.join(baseRoot, validated.value);
  if (isBlockedSystemRoot(joined)) return undefined;
  return joined;
}
