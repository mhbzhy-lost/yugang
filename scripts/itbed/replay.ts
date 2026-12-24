/**
 * 鱼缸唯一统一离线回放入口（npm run replay）：
 *   - `chatlog ...`        → 真进程原话簿风格回放（scripts/itbed/chatlog-replay.ts）
 *   - `scenario <file>`    → 消息流场景回放（scripts/itbed/driver.ts）
 *   - `<file.json> | -`    → 消息流场景回放（scripts/itbed/driver.ts）
 *   - `--all [dir]`        → 批量跑场景目录（scripts/itbed/driver.ts）
 *   - `--self-test`        → 纯逻辑自测（scripts/itbed/driver.ts）
 */
import { runChatlogReplayCli } from "./chatlog-replay.ts";
import { runDriverCli } from "./driver.ts";

function printHelp(): void {
  console.log(`鱼缸统一离线回放入口（npm run replay）

用法：
  npm run replay -- <scenario.json> [选项]      运行单场景（真进程 src/index.ts）
  npm run replay -- scenario <file> [选项]      同上
  npm run replay -- chatlog --input <path> --persona <名> [选项]  原话簿真进程风格回放
  npm run replay -- --all [dir]                 批量运行场景目录（缺省 scripts/itbed/scenarios）
  npm run replay -- --self-test                 纯逻辑自测

常用选项：
  --model faux|real|<provider>/<model>
  --tool-default real|mock   --mock-tools <csv>   --real-tools <csv>
  --faux-draw                --comfy-url <url>    --local-draw-llm-url <url>
  --memes-dir <dir>          --assets-dir <dir>   （scenario JSON 可写 memesDir / assetsDir，CLI 覆盖）
  --keep-sandbox             --timeout-ms <N>     --out <report.md>`);
}

const args = process.argv.slice(2);
let code = 1;
if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
  printHelp();
  code = args.length === 0 ? 1 : 0;
} else if (args[0] === "chatlog") {
  code = await runChatlogReplayCli(args.slice(1));
} else if (args[0] === "scenario") {
  code = await runDriverCli(args.slice(1));
} else {
  code = await runDriverCli(args);
}
process.exit(code);
