import { createServer } from "node:net";

export interface AllocatePortBlocksOptions {
  /** 每块占用的连续端口数（默认 10，覆盖 napcat/60s/bili/model/comfy/llm/control）。 */
  readonly stride?: number;
  /** 分配起始端口（默认 14400，避开 Linux/macOS 32768+ ephemeral 段）。 */
  readonly startPort?: number;
  /** 分配结束端口（含边界前，默认 30000）。 */
  readonly endPort?: number;
  /** 已知在途占用的端口块起点（或任意端口）。 */
  readonly exclude?: ReadonlySet<number>;
  /** 是否随机化扫描起点以降低跨进程并发竞态（默认 true）。 */
  readonly randomize?: boolean;
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

function overlapsExcluded(base: number, stride: number, exclude?: ReadonlySet<number>): boolean {
  if (!exclude || exclude.size === 0) return false;
  for (const used of exclude) {
    if (Math.abs(base - used) < stride) return true;
  }
  return false;
}

/**
 * 分配 `count` 个互不重叠、当前本机空闲的连续端口块起点。
 * 默认范围 [14400, 30000]，stride=10，避开内核临时端口段（32768+）。
 */
export async function allocatePortBlocks(
  count: number,
  opts?: AllocatePortBlocksOptions,
): Promise<number[]> {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`allocatePortBlocks count 必须是非负整数，收到：${count}`);
  }
  if (count === 0) return [];
  const stride = opts?.stride ?? 10;
  const startPort = opts?.startPort ?? 14_400;
  const endPort = opts?.endPort ?? 30_000;
  if (!Number.isInteger(stride) || stride < 1) {
    throw new Error(`stride 必须是正整数，收到：${stride}`);
  }
  if (startPort + stride > endPort) {
    throw new Error(`端口范围过小：[${startPort}, ${endPort}) stride=${stride}`);
  }

  const allocated: number[] = [];
  const taken = new Set<number>(opts?.exclude ?? []);
  const slotCount = Math.floor((endPort - startPort) / stride);
  const startSlot = opts?.randomize === false ? 0 : Math.floor(Math.random() * slotCount);

  for (let i = 0; i < slotCount && allocated.length < count; i++) {
    const slot = (startSlot + i) % slotCount;
    const base = startPort + slot * stride;
    if (base + stride > endPort) continue;
    if (overlapsExcluded(base, stride, taken)) continue;
    let allFree = true;
    for (let offset = 0; offset < stride; offset++) {
      if (!(await isPortFree(base + offset))) {
        allFree = false;
        break;
      }
    }
    if (allFree) {
      allocated.push(base);
      taken.add(base);
    }
  }

  if (allocated.length < count) {
    throw new Error(`找不到足够空闲端口块（需要 ${count} 个，仅找到 ${allocated.length} 个，范围 [${startPort}, ${endPort})）`);
  }
  return allocated;
}
