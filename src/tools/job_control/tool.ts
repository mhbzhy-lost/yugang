/**
 * job_control —— 查看或取消本会话在途的后台异步任务（纯内存同步，毫秒级返回）。
 *
 * 权限闸就是隔离闸：全部按 chatKeyOf(conversationId) 严格隔离——list 只列本会话的任务，
 * cancel 只认本会话的 jobId（他群 id 一律 job_not_found），全员可用、无主人分支。
 * 任务面本体在 src/app/async-jobs.ts（AsyncJobControl 窄接口），这里只做渲染；
 * 宿主没注入 asyncJobs 时 factory 返回 undefined，由注册方跳过（不进工具面）。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { renderTemplate } from "../../prompt/index.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应。 */
interface JobControlArgs {
  action: "list" | "cancel";
  jobId?: string;
}

/** 异步任务面是硬前提：宿主没给 asyncJobs 就不注册。 */
export function createJobControlTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  if (!deps.asyncJobs) return undefined;
  const jobs = deps.asyncJobs;
  const messages = deps.prompts.messages;
  const reply = (template: string | undefined, fallback: string, vars: Record<string, string> = {}): string =>
    renderTemplate(template ?? fallback, vars);

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<JobControlArgs>(manifest),
    execute: async (args, api) => {
      const chatKey = deps.chatKeyOf?.(String(api.conversationId));
      if (chatKey === undefined) {
        return { output: [{ type: "text", text: reply(messages["job_no_chat"], "job_no_chat") }] };
      }
      if (args.action === "cancel") {
        const jobId = (args.jobId ?? "").trim();
        const ok = jobId.length > 0 && jobs.cancel(chatKey, jobId);
        return {
          output: [{
            type: "text",
            text: ok ? reply(messages["job_cancel_ok"], "已取消 {{jobId}}", { jobId }) : reply(messages["job_not_found"], "job_not_found {{jobId}}", { jobId }),
          }],
        };
      }
      const list = jobs.listForChat(chatKey);
      if (list.length === 0) return { output: [{ type: "text", text: reply(messages["job_list_empty"], "job_list_empty") }] };
      const lines = list.map((job) => reply(messages["job_list_line"], "- {{jobId}}：{{brief}}（{{kind}}）", { jobId: job.jobId, brief: job.brief, kind: job.kind }));
      return { output: [{ type: "text", text: [reply(messages["job_list_header"], "job_list_header"), ...lines].join("\n") }] };
    },
  });
}
