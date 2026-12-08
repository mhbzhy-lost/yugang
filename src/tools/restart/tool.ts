/**
 * restart —— 重启自己让代码、配置、人格书的改动生效（仅主人）。
 *
 * 主人身份闸与 fs 工具同源（机械判 triggerOf 的 userId），集中走 ../fs-shared.ts。
 * 机制：3 秒后由脱离进程组的子进程重新拉起 npm run up，当前进程随后退出。
 * 协议端（QQ）不受影响。重启前只落一个定位通知（restart.notice.json：会话 id + 稳定 key），
 * 不保存任何模型文本；启动成功后由宿主向该会话发固定机械确认（prompt/messages.md 的 restart_done）。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { assertTriggeredByMaster, hasAnyMasterConfigured } from "../fs-shared.ts";
import { DATA_HOME, REPO_ROOT } from "../../paths.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应（无参数）；运行时 Schema 只有 manifest 这一份。 */
interface RestartArgs {}

/** 主人闸是硬前提：无主人配置时 factory 返回 undefined，由注册方跳过（不进工具面）。 */
export function createRestartTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!hasAnyMasterConfigured(deps)) return undefined;
  const root = REPO_ROOT;
  const doExit = (code: number): never => process.exit(code);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<RestartArgs>(manifest),
    execute: async (_args, api, context) => {
      // 身份闸：机械判定，看本轮触发消息的 userId 是不是主人（与 fs / model 同源）
      await assertTriggeredByMaster(deps, api as never, context, deps.prompts.messages["fs_locked"] ?? "fs_locked");
      console.log("[fish] restart scheduled by master, respawning in 3s");
      // 宿主机械提示：必须在调度重生之前把「我去重启一下」发出去——onLongWork 里 enqueue 后
      // 同步冲一次 outbox 再放行；发不出去也不阻塞重启（重启完成还有 restart_done 兜底）
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      await deps.onLongWork?.("restart", live?.run?.inputs?.[0]);
      // 重启通知：只记会话定位信息（宿主启动成功后发固定确认），不保存模型文本。
      // key 是调度那一刻的时间戳：稳定（启动中途崩掉重放也派生同一个 outbox 幂等键），不跨重启复用
      try {
        mkdirSync(DATA_HOME, { recursive: true });
        writeFileSync(
          join(DATA_HOME, "restart.notice.json"),
          JSON.stringify({ conversationId: String(api.conversationId), key: String(deps.now?.() ?? Date.now()) }),
        );
      } catch {}
      // 容器形态（YUGANG_CONTAINER=1）：**不能再 spawn 一条鱼**——pi-durable 的 id 计数器是
      // 进程内存值，双写必然撞号（AGENTS.md 第 16 条的事故形态）；且 npm run up 会去拉
      // 协议端与 TTS，而容器里协议端是兄弟容器、TTS 在宿主机。
      // 直接退出，由容器 restart 策略拉起；日志走 docker compose logs。
      if (process.env.YUGANG_CONTAINER !== "1") {
        const child = spawn("/bin/sh", ["-c", "sleep 3 && npm run up >> var/fish-console.log 2>&1"], {
          cwd: root,
          detached: true,
          stdio: "ignore",
        });
        child.unref();
      }
      // 给出口工具一点时间把「这就重启」说出去再死
      setTimeout(() => doExit(0), 1500).unref?.();
      return { output: [{ type: "text", text: "ok: restarting" }] };
    },
  });
}
