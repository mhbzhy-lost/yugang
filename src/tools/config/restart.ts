/**
 * config(action="restart") 的实现：重启自己让代码、配置、人格书的改动生效（2026-12-16 工具面瘦身
 * 由独立 restart 工具并入，只多一个 action、0 新增属性）。
 *
 * 机制：3 秒后由脱离进程组的子进程重新拉起 npm run up，当前进程随后退出；协议端（QQ）不受影响。
 * 重启前只落一个定位通知（restart.notice.json：会话 id + 稳定 key），不保存任何模型文本；启动成功后由宿主
 * （src/app/lifecycle.ts 的 restoreSessions）向该会话发固定机械确认（中心 prompt/messages.md 的 restart_done）。
 *
 * 身份闸不在这里：config 入口已过「主人触发 + 主人私聊会话」双闸（停用的旧 restart 包则自行核主人），
 * 本函数只负责调度。
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { SnapshotApi } from "../fs-shared.ts";
import type { ToolPackageDeps } from "../types.ts";
import { DATA_HOME, REPO_ROOT } from "../../paths.ts";

/**
 * 调度一次主人重启：先经 onLongWork 把「我去重启一下」冲出 outbox，再落 restart.notice.json，
 * 宿主机形态 spawn 第二条鱼、容器形态直接退出交给 restart 策略，最后延迟 1.5 秒退出进程。
 * 返回给模型的回执文本。测试经 deps.onRestartExit 接管退出（无副作用），不真退进程。
 */
export async function scheduleMasterRestart(deps: ToolPackageDeps, api: SnapshotApi, context: unknown): Promise<string> {
  console.log("[fish] restart scheduled by master, respawning in 3s");
  const doExit = (code: number): never => {
    if (deps.onRestartExit) {
      deps.onRestartExit(code);
      return undefined as never;
    }
    return process.exit(code);
  };

  // 宿主机械提示：必须在调度重生之前把「我去重启一下」发出去——onLongWork 里 enqueue 后
  // 同步冲一次 outbox 再放行；发不出去也不阻塞重启（重启完成还有 restart_done 兜底）
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  await deps.onLongWork?.("restart", live?.run?.inputs?.[0]);
  // 重启通知：只记会话定位信息（宿主启动成功后发固定确认），不保存模型文本。
  // key 是调度那一刻的时间戳：稳定（启动中途崩掉重放也派生同一个 outbox 幂等键），不跨重启复用
  // 落盘目录缺省 DATA_HOME；测试经 deps.restartDataDir 注入临时目录，绝不触碰仓库 var/（审查修复 F-04bf5b106cd5）
  try {
    const noticeDir = deps.restartDataDir ?? DATA_HOME;
    mkdirSync(noticeDir, { recursive: true });
    writeFileSync(
      join(noticeDir, "restart.notice.json"),
      JSON.stringify({ conversationId: String(api.conversationId), key: String(deps.now?.() ?? Date.now()) }),
    );
  } catch {}
  // 容器形态（YUGANG_CONTAINER=1）：**不能再 spawn 一条鱼**——pi-durable 的 id 计数器是
  // 进程内存值，双写必然撞号（AGENTS.md 第 5 节「严禁双进程写同一 var/fish.db」）；且 npm run up 会去拉
  // 协议端与 TTS，而容器里协议端是兄弟容器、TTS 在宿主机。
  // 直接退出，由容器 restart 策略拉起；日志走 docker compose logs。
  if (process.env.YUGANG_CONTAINER !== "1") {
    const child = spawn("/bin/sh", ["-c", "sleep 3 && npm run up >> var/fish-console.log 2>&1"], {
      cwd: REPO_ROOT,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }
  // 给出口工具一点时间把「这就重启」说出去再死
  setTimeout(() => doExit(0), 1500).unref?.();
  return "ok: restarting";
}
