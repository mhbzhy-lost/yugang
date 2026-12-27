import { renderPromptMessage, requireMessage } from "../../prompt/index.ts";
/**
 * meme_import 的跨工具共享状态：本轮 / 本任务的导入清单。
 *
 * 这份状态被三方共同消费：
 *  - 旧主鱼直通链（meme_import 写入 → look 读取并回写「已看过」→ meme_add 用「在清单里 + 看过」作本地入库凭据），
 *    清单 key 是 LiveDoc 的 round id（submission id），由轮收尾清掉；
 *  - Context-Fork 表情包入库子代理（src/subagents/meme-ingest，Spec §3.2）按 **jobId** 登记：
 *    `registerMemeImportJob(jobId, refs)` / `clearMemeImportJob(jobId)`，由派单入口的后台任务在 `finally` 清理
 *    （换页避让与停机都走同一条收尾路径，清单绝不跨任务存活）。
 * 全仓库只有这里这一份 Map：两种 key 形态不可能撞车（submission id 是数字串，jobId 是 `job-…`），
 * look / meme_add 只按 round id 查，永远看不到任务清单。轮结束由宿主清掉。
 */
import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { checkMemeSource, type MemeSourceCode } from "../../media/meme-store.ts";

export interface MemeImportManifest {
  roundId: string;
  refs: string[];
  /** 这一轮已经看过的 ref：逐张导入的机械凭据（没看过的不许 meme_add）。 */
  lookedRefs: string[];
  createdAt: number;
}

/** 单次登记与单轮 look 的硬上限。 */
export const MEME_IMPORT_MAX = 50;

/** 当前轮的导入清单：key 是 LiveDoc 的 round id（submission id）或异步任务 jobId，收尾即删。 */
const manifests = new Map<string, MemeImportManifest>();

/** 登记（多批合并）：同一轮里继续拉下一批不会把上一批的授权作废，已经看过的记录也保留。 */
export function registerMemeImportRound(roundId: string, refs: readonly string[]): void {
  const existing = manifests.get(roundId);
  const merged = existing ? [...existing.refs] : [];
  for (const ref of refs) {
    if (!merged.includes(ref)) merged.push(ref);
  }
  manifests.set(roundId, {
    roundId,
    refs: merged,
    lookedRefs: existing ? [...existing.lookedRefs] : [],
    createdAt: existing?.createdAt ?? Date.now(),
  });
}

export function memeImportManifestOf(roundId: string): MemeImportManifest | undefined {
  return manifests.get(roundId);
}

export function memeImportRefs(roundId: string): readonly string[] {
  return manifests.get(roundId)?.refs ?? [];
}

/** 这张图是不是本轮清单里的（meme_add 的本地导入授权就靠它）。 */
export function memeImportHas(roundId: string, ref: string): boolean {
  return memeImportRefs(roundId).includes(ref);
}

/** 这张清单里的图这一轮看过没：只有看过的才允许 meme_add。 */
export function memeImportLooked(roundId: string, ref: string): boolean {
  return manifests.get(roundId)?.lookedRefs.includes(ref) ?? false;
}

/** 本轮已经看过几张清单里的图（重复看不重复计，不占额度）。 */
export function memeImportLookedCount(roundId: string): number {
  return manifests.get(roundId)?.lookedRefs.length ?? 0;
}

/** 记下「这张确实被 look 成功看过」；只在描述真的返回后才由 look 调用。 */
export function memeImportMarkLooked(roundId: string, ref: string): void {
  const manifest = manifests.get(roundId);
  if (!manifest) return;
  if (!manifest.refs.includes(ref)) return;
  if (!manifest.lookedRefs.includes(ref)) manifest.lookedRefs.push(ref);
}

/** 本轮 look 的额度：有清单就按清单张数（上限 50），没有清单返回 undefined（普通轮照旧 2 张）。 */
export function memeImportLookLimit(roundId: string): number | undefined {
  const manifest = manifests.get(roundId);
  if (!manifest) return undefined;
  return Math.min(manifest.refs.length, MEME_IMPORT_MAX);
}

/** round 结束 / 异常 / 中断都要清：清单（含已看记录）绝不跨轮、跨群存活。 */
export function clearMemeImportRound(roundId: string): void {
  manifests.delete(roundId);
}

// ── jobId 作用域（Context-Fork 表情包入库子代理）────────────────────────────────────────────
// 与轮清单同一份存储、同一套合并语义；key 是 AsyncJobCoordinator 分配的 jobId。

/** 派单入口为一次入库任务登记清单：宿主校验模型输出的 ref 必须落在这份清单里（jobId 白名单）。 */
export function registerMemeImportJob(jobId: string, refs: readonly string[]): void {
  registerMemeImportRound(jobId, refs);
}

export function memeImportJobRefs(jobId: string): readonly string[] {
  return memeImportRefs(jobId);
}

export function memeImportJobHas(jobId: string, ref: string): boolean {
  return memeImportHas(jobId, ref);
}

/** 任务收尾（成功 / 失败 / 停机 / 取消）统一清理：清单绝不跨任务存活。 */
export function clearMemeImportJob(jobId: string): void {
  manifests.delete(jobId);
}

const SKIP_REASON: Record<Exclude<MemeSourceCode, "type">, string> = {
  missing: requireMessage(undefined, "meme_import_skip_missing"),
  outside: requireMessage(undefined, "meme_import_skip_outside"),
  link: requireMessage(undefined, "meme_import_skip_link"),
  big: requireMessage(undefined, "meme_import_skip_big"),
  magic: requireMessage(undefined, "meme_import_skip_magic"),
};

export type MemeInboxScanStatus = "ok" | "nodir" | "denied" | "linkdir";

export interface MemeInboxScan {
  status: MemeInboxScanStatus;
  /** 能收的文件名（按码位稳定排序，游标比较才靠得住）。 */
  valid: string[];
  /** 被跳过的项（文件名 + 人话原因，同样排序后输出才稳定）。 */
  skipped: string[];
}

/**
 * 只扫固定目录的直接子文件（meme_import 工具与表情包入库子代理共用同一份实现，扫描语义只有这一处）。
 *
 * 「目录不在 / 打不开 / 本身是链接」单独报，不能和「目录是空的」搅成一个空清单：
 * 否则主人放完图被告知「没有能收的」时，根本分不出是路径不对还是图不对。
 * 固定目录自身是符号链接就整个拒掉：否则「固定目录」可以被指到任意位置。
 */
export function scanMemeInbox(dir: string, maxBytes: number): MemeInboxScan {
  try {
    const self = lstatSync(dir);
    if (self.isSymbolicLink()) return { status: "linkdir", valid: [], skipped: [] };
  } catch {
    return { status: "nodir", valid: [], skipped: [] };
  }

  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    // 存在但读不了（权限 / 不是目录）与「不存在」分开报
    return { status: "denied", valid: [], skipped: [] };
  }

  const valid: string[] = [];
  const skipped: string[] = [];
  for (const entry of entries) {
    const name = String(entry.name);
    // 符号链接 / 目录先按 Dirent 判，给人话；剩下的交给统一的来源校验（lstat/realpath/大小/文件头）
    if (entry.isSymbolicLink()) {
      skipped.push(`${name}（${SKIP_REASON.link}）`);
      continue;
    }
    if (!entry.isFile()) {
      skipped.push(renderPromptMessage(undefined, "meme_import_not_file", { name }));
      continue;
    }
    const check = checkMemeSource(dir, name, maxBytes);
    if (!check.ok) {
      // 扩展名不对在 checkMemeSource 里报 type，这里给一句人话
      skipped.push(renderPromptMessage(undefined, "meme_import_skip_line", { name, reason: check.code === "type" ? requireMessage(undefined, "meme_import_not_image") : SKIP_REASON[check.code] }));
      continue;
    }
    valid.push(name);
  }
  // 不依赖 locale：按码位排序，游标比较才与目录里的稳定顺序一致；skip 也排序，输出才稳定
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  valid.sort(order);
  skipped.sort(order);
  return { status: "ok", valid, skipped };
}
