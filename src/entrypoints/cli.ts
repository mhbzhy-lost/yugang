import { fishLogger, systemClock, systemRandom } from "../adapters/system_clock.ts";

const VALID_COMMANDS = new Set(["doctor", "ping", "start", "compact:all"]);

function main(argv: readonly string[]): number {
  const cmd = argv[0] ?? "doctor";
  if (!VALID_COMMANDS.has(cmd)) {
    fishLogger.error(`未知命令：${cmd}（可选：doctor、ping、start、compact:all）`);
    return 1;
  }
  const nowStr = systemClock.formatLocal(systemClock.nowMs());
  const sample = Math.floor(systemRandom.next() * 1000);
  fishLogger.info(`${cmd} 桩就绪（${nowStr} #${sample}）`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
