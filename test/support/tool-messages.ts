/**
 * 测试夹具用：与生产同构的全量文案表。
 *
 * 中心表（`prompt/messages/*.md`）合并指定工具包 / 内部包的 `messages.json`，等价于
 * `buildToolMessageViews` 产出的视图子集，供直接调用工具内核的测试使用——生产代码
 * 对缺 key 一律 fail-fast，测试不得用局部表诱导源码回退内置文案。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadDefaultMessages } from "../../src/prompt/messages.ts";

/** 与生产子代理视图等价：中心表 + 全部 31 个工具包（含 22 个内部包）的 messages.json。 */
export function allToolMessages(): Record<string, string> {
  const dir = fileURLToPath(new URL("../../src/tools/", import.meta.url));
  return toolMessages(...readdirSync(dir).filter((name) => existsSync(join(dir, name, "messages.json"))));
}

export function toolMessages(...packages: string[]): Record<string, string> {
  const merged: Record<string, string> = { ...loadDefaultMessages() };
  for (const name of packages) {
    const file = new URL(`../../src/tools/${name}/messages.json`, import.meta.url);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    for (const [key, value] of Object.entries(parsed)) {
      if (key in merged && merged[key] !== value) throw new Error(`文案 key 冲突：${key}（${name}）`);
      merged[key] = value;
    }
  }
  return merged;
}
