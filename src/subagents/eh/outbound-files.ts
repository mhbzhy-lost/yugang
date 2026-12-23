/**
 * 共享 EH 出站文件围栏：`/eh` 机械命令与主鱼 `dispatch_research(mode="eh")` 派单共用。
 *
 * 安全红线：
 *  - 成品路径一律先经 `resolveOutboundTarget` 双根解析（本会话 `./var/sandbox/<chatDir>/`，旧全局 `eh/` 等仅过渡期只读回退）
 *    再经 `validateFile` 文件围栏（越界 / `browser/` / `meme-inbox/` 禁区 / 符号链接 / 非白名单后缀 / 超限一律剔除），
 *    不合格路径在入队前就被剔除，绝不进 outbox；
 *  - 去重保序、最多 `DIRECT_FILE_MAX` 个（超过的不刷屏，由调用方在正文里提示）；
 *  - 展示名经 `stripSandboxPrefix` 剥掉内部落盘前缀，只留 basename。
 */
import { posix } from "node:path";
import { DEFAULT_LIMITS, resolveOutboundTarget, validateFile } from "../../egress/policy.ts";
import type { OutboundPayload } from "../../tools/say-shared.ts";

/** 单次任务最多直发的文件个数。 */
export const DIRECT_FILE_MAX = 2;

export interface FilterOutboundFilesOptions {
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
  readonly chatKey: string;
  /** 缺省 `DIRECT_FILE_MAX`。 */
  readonly maxFiles?: number;
  /** 缺省 `DEFAULT_LIMITS.maxMediaBytes`。 */
  readonly maxMediaBytes?: number;
}

/**
 * 剥掉内部落盘前缀，得到发给对端展示的干净文件名：`sandbox/<毫秒>-<6 位十六进制>-<安全名>` 与 `eh/<13 位毫秒>-<8 位十六进制>-<安全名>`
 * → `<安全名>`；后再取 `posix.basename`，绝不保留 `/`。
 */
export function stripSandboxPrefix(path: string): string {
  const stripped = path.replace(/^(?:sandbox\/\d+-[0-9a-f]{6}-|eh\/\d{13}-[0-9a-f]{8}-)/, "");
  return posix.basename(stripped.replaceAll("\\", "/"));
}

/** 过滤出可直发的成品路径（相对媒体根）：围栏核验 → 去重保序 → 封顶。 */
export function filterOutboundFiles(rawPaths: readonly string[], opts: FilterOutboundFilesOptions): string[] {
  const out: string[] = [];
  const maxFiles = opts.maxFiles ?? DIRECT_FILE_MAX;
  for (const path of rawPaths) {
    if (typeof path !== "string" || out.includes(path)) continue;
    if (out.length >= maxFiles) break;
    const target = resolveOutboundTarget({
      ...(opts.sandboxRoot !== undefined ? { sandboxRoot: opts.sandboxRoot } : {}),
      mediaRoot: opts.mediaRoot,
      chatKey: opts.chatKey,
      relPath: path,
    });
    if (!target.ok) continue;
    if (validateFile(path, { mediaRoot: target.root, maxMediaBytes: opts.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes }) !== null) continue;
    out.push(path);
  }
  return out;
}

/** 构造文件出站载荷：空文本、不引用、展示名剥前缀、`<keyPrefix>:<i>` 幂等键。 */
export function buildOutboundFilePayloads(filePaths: readonly string[], opts: { keyPrefix: string; at: number }): OutboundPayload[] {
  return filePaths.map((file, i) => ({
    items: [],
    file,
    fileName: stripSandboxPrefix(file),
    quote: false,
    at: opts.at,
    key: `${opts.keyPrefix}:${i}`,
  }));
}
