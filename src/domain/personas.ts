export interface PersonaMeta {
  readonly name: string;
  readonly hasOpener: boolean;
  readonly opener?: string;
  readonly imagePath: string;
}

export const DEFAULT_PERSONA_NAME = "默认";

export const BUILTIN_PERSONAS: readonly PersonaMeta[] = [
  {
    name: "claude",
    hasOpener: true,
    opener: "你好，我是 Claude。有什么想聊的或需要我帮忙的吗？",
    imagePath: "personas/claude.png",
  },
  {
    name: "gemini",
    hasOpener: true,
    opener: "嗨，我是 Gemini，随时准备开始今天的对话。",
    imagePath: "personas/gemini.png",
  },
  {
    name: "grok",
    hasOpener: true,
    opener: "哟，Grok 在线。说吧，今天整点什么活？",
    imagePath: "personas/grok.png",
  },
  {
    name: "qwen",
    hasOpener: true,
    opener: "你好，我是 Qwen，很高兴和你交流。",
    imagePath: "personas/qwen.png",
  },
  {
    name: "凯尔希",
    hasOpener: true,
    opener: "博士，状态确认完毕。有任务直接说明。",
    imagePath: "personas/凯尔希.png",
  },
  {
    name: "爱莉希雅",
    hasOpener: true,
    opener: "嗨♪ 你终于来找可爱的爱莉希雅了呀～",
    imagePath: "personas/爱莉希雅.png",
  },
  {
    name: "长征机",
    hasOpener: false,
    imagePath: "personas/长征机.png",
  },
  {
    name: "鲸鱼娘",
    hasOpener: false,
    imagePath: "personas/鲸鱼娘.png",
  },
  {
    name: "默认",
    hasOpener: false,
    imagePath: "personas/默认.png",
  },
];

export const BUILTIN_PERSONA_NAMES: readonly string[] = BUILTIN_PERSONAS.map((p) => p.name);

const BUILTIN_PERSONA_MAP: ReadonlyMap<string, PersonaMeta> = new Map(
  BUILTIN_PERSONAS.map((p) => [p.name, p]),
);

export function getBuiltinPersona(name: string): PersonaMeta | undefined {
  return BUILTIN_PERSONA_MAP.get(name);
}

export function listAvailablePersonaNames(available?: readonly string[]): readonly string[] {
  return available ?? BUILTIN_PERSONA_NAMES;
}

export function resolvePersona(
  name: string | undefined,
  available: readonly string[] = BUILTIN_PERSONA_NAMES,
): string {
  if (name && available.includes(name)) {
    return name;
  }
  return DEFAULT_PERSONA_NAME;
}

export function formatPersonaList(available: readonly string[] = BUILTIN_PERSONA_NAMES): string {
  return available.join("、");
}
