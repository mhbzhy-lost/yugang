/**
 * 群聊发言策略（Planner）决策审计的只读统计与 case 抽样 CLI（不进鱼的工具面，严格只读）。
 *
 *   npm run planner -- [--report] [--days N] [--group <群号|chatKey>] [--dir <路径>] [--json]
 *   npm run planner -- --cases <skip|allow|fallback|silent_allow|failed_round|all> [--days N] [--group <群号|chatKey>] [--limit N] [--dir <路径>] [--json]
 *   npm run planner -- --help
 *
 * - 数据源：`<PLANNER_LOG_DIR>/<YYYY-MM-DD>.jsonl`（缺省 `<DATA_HOME>/planner-log`，容器内即宿主 `var/planner-log/`），
 *   分块流式按行读（不整文件读入内存），不写任何文件、不碰 `fish.db`、不打印任何 key；
 * - `--report`（默认模式）：近 N 天（1–30，默认 7）总览（模式分布 / planner 通过率 / 拒绝率 / 降级率 / 放行后开口率 /
 *   silent_allow / 异常轮 failed_round / 裁判耗时 P50·P95 / 首包时延 TTFT P50·P95 / token）+ 按天明细 + 按群明细（主要人格、Top 拒绝 / 降级原因）；
 * - `--cases`：按时间倒序抽具体拍（默认近 3 天、20 条，上限 100），每条展示判决、耗时、TTFT、模型、客观场感、本拍群友原话、
 *   Planner reason / 焦点与按 beatId 关联的 outcome（跨午夜无碍）；异常轮（error / aborted）单独成类，不混进 silent_allow。
 * 聚合与过滤的纯函数在 src/engage-policy/audit-report.ts（单测在那里），本文件只做参数解析与打印。
 */
import {
  PLANNER_CASES_DEFAULT_DAYS,
  PLANNER_CASES_DEFAULT_LIMIT,
  PLANNER_CASES_MAX_LIMIT,
  PLANNER_CASE_KINDS,
  PLANNER_REPORT_DEFAULT_DAYS,
  PLANNER_REPORT_MAX_DAYS,
  buildPlannerReport,
  formatPlannerCases,
  formatPlannerReport,
  loadPlannerAuditRecords,
  parsePlannerCliArgs,
  selectPlannerCases,
} from "../src/engage-policy/audit-report.ts";
import { PLANNER_LOG_DIR } from "../src/paths.ts";

function printHelp(): void {
  console.log(`用法：npm run planner -- [命令] [选项]

命令：
  --report [--days N] [--group <群号|chatKey>] [--dir <路径>] [--json]
                                         近 N 天统计报表（默认模式；N 限 1–${PLANNER_REPORT_MAX_DAYS}，缺省 ${PLANNER_REPORT_DEFAULT_DAYS}）：总览（含裁判耗时 P50/P95 与 TTFT P50/P95、异常轮 failed_round）/ 按天 / 按群
  --cases <${PLANNER_CASE_KINDS.join("|")}> [--days N] [--group <群号|chatKey>] [--limit N] [--dir <路径>] [--json]
                                         按时间倒序抽具体拍（默认近 ${PLANNER_CASES_DEFAULT_DAYS} 天、${PLANNER_CASES_DEFAULT_LIMIT} 条，上限 ${PLANNER_CASES_MAX_LIMIT}）：
                                         skip 查拒绝依据 / allow 查 planner 放行 / fallback 查降级原因 / silent_allow 查放行却沉默 / failed_round 查报错或中止的异常轮 / all 全部
  --help                                打印本说明

选项：
  --group   群号（如 123456）或完整 chatKey（qq:group:123456），可带 #人格 后缀
  --dir     日志目录覆盖（缺省 PLANNER_LOG_DIR，再缺省 <数据目录>/planner-log）
  --json    输出 JSON（报表对象 / case 数组）

严格只读：只读 <dir>/<YYYY-MM-DD>.jsonl，不写任何文件、不碰 fish.db。`);
}

function main(): number {
  let args: ReturnType<typeof parsePlannerCliArgs>;
  try {
    args = parsePlannerCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error("用 --help 查看用法");
    return 1;
  }
  if (args.mode === "help") {
    printHelp();
    return 0;
  }
  const dir = args.dir ?? PLANNER_LOG_DIR;
  const now = Date.now();
  const load = loadPlannerAuditRecords(dir, { days: args.days, now });

  if (args.mode === "report") {
    const report = buildPlannerReport(load, { days: args.days!, now, dir, ...(args.group !== undefined ? { group: args.group } : {}) });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }
    if (load.records.length === 0) {
      console.log(`尚无 Planner 审计记录：${dir}（鱼以 engage.policy=planner/guide/off 跑过自由拍后才会产生；目录可用 PLANNER_LOG_DIR 或 --dir 覆盖）`);
      for (const w of load.warnings) console.log(`告警：${w}`);
      return 0;
    }
    console.log(formatPlannerReport(report));
    return 0;
  }

  const cases = selectPlannerCases(load, args.cases!, { limit: args.limit, ...(args.group !== undefined ? { group: args.group } : {}) });
  if (args.json) {
    console.log(JSON.stringify(cases, null, 2));
    return 0;
  }
  if (load.records.length === 0) {
    console.log(`尚无 Planner 审计记录：${dir}（鱼以 engage.policy=planner/guide/off 跑过自由拍后才会产生；目录可用 PLANNER_LOG_DIR 或 --dir 覆盖）`);
  }
  for (const w of load.warnings) console.log(`告警：${w}`);
  console.log(formatPlannerCases(cases, args.cases));
  return 0;
}

process.exit(main());
