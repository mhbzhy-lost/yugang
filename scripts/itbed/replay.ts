/**
 * 鱼缸统一离线回放入口（npm run replay）：
 *   - `run|status|report|wait|list|cancel|datasets` → 默认异步并发编排 CLI（scripts/itbed/replay-cli.ts）
 *   - `chatlog ...`        → 真进程原话簿风格回放（scripts/itbed/chatlog-replay.ts）
 *   - `scenario <file>`    → 消息流场景回放（scripts/itbed/driver.ts）
 *   - `<file.json> | -`    → 消息流场景回放（scripts/itbed/driver.ts）
 *   - `--all [dir]`        → 批量跑场景目录（scripts/itbed/driver.ts）
 *   - `--self-test`        → 纯逻辑自测（scripts/itbed/driver.ts）
 */
import { runChatlogReplayCli } from "./chatlog-replay.ts";
import { runDriverCli } from "./driver.ts";
import {
  REPLAY_ORCHESTRATOR_SUBCOMMANDS,
  runReplayOrchestratorCli,
  type ReplayOrchestratorSubcommand,
} from "./replay-cli.ts";

function printHelp(): void {
  console.log(`鱼缸统一离线回放入口（npm run replay）

异步并发编排（一句话，默认异步）：
  npm run replay -- run --persona <p1,p2> --data <preset|path|group:<id>[@day[:N]]> [选项]
  npm run replay -- status <jobId>              查看任务与人格进度
  npm run replay -- wait <jobId> [--timeout-ms] 等待任务收敛（仅 done 返回 0）
  npm run replay -- report <jobId>              输出汇总 Markdown 报告
  npm run replay -- list                        列出近期回放任务
  npm run replay -- cancel <jobId>              取消本地/macmini 任务并清场
  npm run replay -- datasets                    列出内置命名数据集

单任务 / 既有兼容入口：
  npm run replay -- <scenario.json> [选项]      运行单场景（真进程 src/index.ts）
  npm run replay -- scenario <file> [选项]      同上
  npm run replay -- chatlog --input <path> --persona <名> [选项]  原话簿真进程风格回放
  npm run replay -- --all [dir]                 批量运行场景目录（缺省 scripts/itbed/scenarios）
  npm run replay -- --self-test                 纯逻辑自测

常用选项：
  --model faux|real|<provider>/<model>
  --thinking off|minimal|low|medium|high|xhigh|max
  --target auto|local|macmini   --concurrency <N>   --sync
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
} else if (REPLAY_ORCHESTRATOR_SUBCOMMANDS.has(args[0] as ReplayOrchestratorSubcommand)) {
  code = await runReplayOrchestratorCli(args[0] as ReplayOrchestratorSubcommand, args.slice(1));
} else if (args[0] === "chatlog") {
  code = await runChatlogReplayCli(args.slice(1));
} else if (args[0] === "scenario") {
  code = await runDriverCli(args.slice(1));
} else {
  code = await runDriverCli(args);
}
process.exit(code);
