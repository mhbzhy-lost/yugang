/**
 * Worker 专属工具 Schema 单源：唯一来自 `agents/pi-worker/tools.json`（经 loadAgentToolSpecs 解析）。
 * 双源清零：已有独立工具包的工具（look / meme_add / screenshot_messages / remind）走 ToolManifest，
 * 绝不在这里重复声明；代码里不得再手写 description / parameters。
 */
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentToolSpecs, type AgentToolSpec } from "../prompt/index.ts";

const cache = new Map<string, readonly AgentToolSpec[]>();

/** 读取 agents/<agentsRoot>/pi-worker/tools.json 的工具 Schema（按根缓存）。 */
export function loadWorkerToolSpecs(agentsRoot: string = AGENTS_ROOT): readonly AgentToolSpec[] {
  const root = agentsRoot;
  let specs = cache.get(root);
  if (!specs) {
    specs = loadAgentToolSpecs(root, "pi-worker/tools.json");
    cache.set(root, specs);
  }
  return specs;
}

/** 按 name 取 Worker 专属工具 Schema；缺条目直接抛错（fail-closed，不静默回退手写文案）。 */
export function workerToolSpec(specs: readonly AgentToolSpec[] | undefined, name: string): AgentToolSpec {
  const list = specs ?? loadWorkerToolSpecs();
  const spec = list.find((t) => t.name === name);
  if (!spec) throw new Error(`agents/pi-worker/tools.json 缺少 Worker 专属工具：${name}`); // literal-guard: human Worker 工具声明启动期校验（运维日志）
  return spec;
}
