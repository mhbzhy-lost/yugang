/**
 * 细粒度 Worker 权限策略解析（fail-closed）。
 * 好友白名单私聊未开 /chat-draw 时返回 undefined；开启时仅允许 chatDrawFastOnly 本地快通道。
 */
import type { WorkerCapabilityPolicy, WorkerPolicyInput } from "./types.ts";

export function resolveWorkerPolicy(input: WorkerPolicyInput): WorkerCapabilityPolicy | undefined {
  if (input.isFriendPrivate === true && !input.isMaster) {
    if (input.chatDrawEnabled !== true) return undefined;
    return {
      sandbox: false,
      web: false,
      download: false,
      draw: true,
      chatDrawFastOnly: true,
      sendFile: false,
      sendMessage: false,
      eh: false,
      memeRead: false,
      memeAdd: false,
      memeMasterManage: false,
      allowedMediaRefs: new Set(),
      remind: false,
      screenshot: false,
      recall: false,
      streamRead: false,
      videoWatch: false,
    };
  }

  const allowedMediaRefs = new Set(
    (input.roundMediaRefs ?? []).map((r) => r.trim()).filter((r) => r.length > 0),
  );
  const isGroup = input.kind === "group";
  const ehAllowed =
    input.isMaster === true ||
    (isGroup && input.groupId !== undefined && (input.ehGroups?.has(input.groupId) ?? false));

  return {
    sandbox: true,
    web: true,
    download: input.isMaster === true && input.aria2Configured === true,
    draw: input.drawEnabled !== false,
    chatDrawFastOnly: false,
    sendFile: input.sendFileAvailable !== false,
    sendMessage: input.sendMessageAvailable === true,
    eh: ehAllowed,
    memeRead: true,
    memeAdd: input.isMaster === true || (input.gifAutoCollect === true && allowedMediaRefs.size > 0),
    memeMasterManage: input.isMaster === true,
    allowedMediaRefs,
    remind: isGroup && input.remindAvailable !== false,
    screenshot: isGroup && input.screenshotAvailable !== false,
    recall: input.recallAvailable !== false,
    streamRead: isGroup,
    videoWatch: true,
  };
}
