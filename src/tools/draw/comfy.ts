/** 轻量兼容门面：重导出共享 ComfyUI 引擎与 anima3.8b 直出包装（已退役旧姿态互动兼容路径）。 */
import {
  ComfyBusy,
  ComfyExecutionFailed,
  comfyUrl,
  execGraph,
  runExclusive,
  uploadRefImage,
  type DrawStage,
  type ExecOpts,
  type Graph,
  type Link,
  type Node,
} from "./engine.ts";
import {
  makeGraph,
  type ComfyDraw,
  type MultiPart,
} from "./backends/anima3.8b/index.ts";

export {
  ComfyBusy,
  ComfyExecutionFailed,
  comfyUrl,
  execGraph,
  makeGraph,
  runExclusive,
  uploadRefImage,
  type ComfyDraw,
  type DrawStage,
  type ExecOpts,
  type Graph,
  type Link,
  type MultiPart,
  type Node,
};

export async function runComfy(
  url: string,
  args: ComfyDraw,
  onSubmitted: () => void,
  onStage?: (s: DrawStage) => void,
  signal?: AbortSignal,
): Promise<Buffer> {
  return runExclusive(async () => {
    const name = args.ref ? await uploadRefImage(url, args.ref.png, "png", signal) : undefined;
    return await execGraph(url, makeGraph(args, name), {
      deadline: 240_000,
      outputNode: "9",
      outputType: "temp",
      onSubmitted,
      onStage,
      signal,
    });
  });
}
