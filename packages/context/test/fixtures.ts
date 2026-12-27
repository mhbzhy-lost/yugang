import type { ContextMessage, ContextTemplates, SituationBrief } from "../src/types.ts";

export const TEMPLATES: ContextTemplates = {
  beatLabel: "【本拍】\n",
  sceneLabel: "场面：",
  briefHeader: "《情境简报》\n",
  actionLabel: "动作：",
  handoffAction: "交棒",
  ignoreAction: "不理",
  reasonLabel: "理由：",
  threadsHeader: "话题线：\n",
  threadLine: "- {{topic}} {{msgIds}}\n",
  referencesHeader: "指代解析：\n",
  referenceLine: "- {{msgId}} -> {{targets}}（{{note}}）\n",
  focusLabel: "焦点：",
  socialHeader: "【场感】\n",
  socialLine: "窗口{{windowMin}}分 消息{{messageCount}} 活跃{{activeSpeakers}} 占屏{{selfShare}} 沉默拍{{quietBeats}} 一对一{{oneOnOne}}\n",
  selfHeader: "【我方最近】\n",
  selfLine: "- {{text}}\n",
  historyHeader: "【群聊记录】\n",
  messageLine: "[{{msgId}}] {{name}}：{{text}}\n",
  msgIdOpen: "<",
  msgIdClose: ">",
  msgIdSeparator: ",",
};

const BASE = Date.now();

export function msg(n: number, overrides: Partial<ContextMessage> = {}): ContextMessage {
  return { msgId: String(n), speakerId: `u${n}`, speakerName: `用户${n}`, text: `文本${n}`, at: BASE + n, ...overrides };
}

export function brief(overrides: Partial<SituationBrief> = {}): SituationBrief {
  return { action: "handoff", reason: "被点名", scene: "热闹", threads: [], references: [], focusMsgIds: [], ...overrides };
}
