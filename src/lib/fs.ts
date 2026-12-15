/**
 * 原子写（共享底座，零第三方依赖）：同目录随机临时文件 + rename 替换，finally 清理残留 .tmp。
 *
 * 落盘语义：要么是旧文件，要么是新文件，绝不留半截。调用方的 fail-open / 报错文案策略留在外层 try/catch。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AtomicWriteOptions {
  /** 新文件的权限位；指定后 rename 完成再显式 chmodSync 钉一次（rename 可能继承既有文件 mode）。 */
  readonly fileMode?: number;
  /** 新建父目录的权限位（recursive，已存在的目录不受影响）。 */
  readonly dirMode?: number;
  /** 内容末尾是否补一个换行。 */
  readonly trailingNewline?: boolean;
}

export interface JsonWriteOptions extends AtomicWriteOptions {
  /** JSON.stringify 的缩进宽度；缺省紧凑单行。 */
  readonly indent?: number;
}

function tmpPathFor(filePath: string): string {
  return `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
}

/** 原子写文本：mkdir -p（可带 dirMode）→ 同目录随机 .tmp（`wx` 独占创建 + fileMode）→ rename → 可选 chmod。 */
export function writeTextAtomic(filePath: string, content: string, options: AtomicWriteOptions = {}): void {
  const tmp = tmpPathFor(filePath);
  try {
    mkdirSync(dirname(filePath), {
      recursive: true,
      ...(options.dirMode !== undefined ? { mode: options.dirMode } : {}),
    });
    writeFileSync(tmp, content, {
      flag: "wx",
      ...(options.fileMode !== undefined ? { mode: options.fileMode } : {}),
    });
    renameSync(tmp, filePath);
    // rename 保留临时文件的 mode，但目标文件系统 / 既有文件可能不认，显式再钉一次
    if (options.fileMode !== undefined) chmodSync(filePath, options.fileMode);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** 原子写 JSON：紧凑单行（缺省）；`indent` 控制缩进，`trailingNewline` 控制末尾换行。 */
export function writeJsonAtomic(filePath: string, data: unknown, options: JsonWriteOptions = {}): void {
  let text: string = JSON.stringify(data, null, options.indent);
  if (options.trailingNewline) text += "\n";
  writeTextAtomic(filePath, text, options);
}
