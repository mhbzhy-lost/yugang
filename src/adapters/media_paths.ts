import { realpath, stat } from "node:fs/promises";
import path from "node:path";

function hasMemeInboxSegment(filePath: string): boolean {
  return filePath.split(/[\\/]+/).some((seg) => seg === "meme-inbox");
}

function isInsideRoot(target: string, root: string): boolean {
  return (
    target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)
  );
}

export async function resolveAllowedMediaPath(
  filePath: string,
  allowedRoots: readonly string[],
): Promise<{ ok: true; realPath: string; sizeBytes: number } | { ok: false; reason: string }> {
  if (hasMemeInboxSegment(filePath)) {
    return { ok: false, reason: "禁止访问 meme-inbox/ 目录" };
  }
  let targetReal: string;
  try {
    targetReal = await realpath(filePath);
  } catch {
    return { ok: false, reason: "文件不存在" };
  }
  if (hasMemeInboxSegment(targetReal)) {
    return { ok: false, reason: "禁止访问 meme-inbox/ 目录" };
  }
  let allowed = false;
  for (const root of allowedRoots) {
    try {
      const rootReal = await realpath(root);
      if (isInsideRoot(targetReal, rootReal)) {
        allowed = true;
        break;
      }
    } catch {
      // Skip non-existent root directory.
    }
  }
  if (!allowed) {
    return { ok: false, reason: "文件路径越界，不在允许目录内" };
  }
  const info = await stat(targetReal);
  if (!info.isFile()) {
    return { ok: false, reason: "目标不是普通文件" };
  }
  return { ok: true, realPath: targetReal, sizeBytes: info.size };
}
