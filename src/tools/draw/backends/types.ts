import type { DrawStageNodeMap, Graph } from "../engine.ts";

export type DrawMode = "single" | "fast" | "chat" | "ref" | "multi";
export type DrawMultiLayout = "left_right" | "top_bottom" | "foreground_background";
export type DrawMultiFraming = "normal" | "wide" | "very_wide";
/** 双人整体水平落位 5 档阶梯：left ↔ center_left ↔ center ↔ center_right ↔ right */
export type DrawMultiPlacement = "left" | "center_left" | "center" | "center_right" | "right";
export type DrawRatio = "1:1" | "3:4" | "4:3" | "2:3" | "3:2" | "9:16" | "16:9" | "9:19.5";
export type DrawWorkingVariant = "draw" | "draw_fast" | "draw_interaction";

export interface DrawLoraRef {
  readonly file: string;
  readonly weight: number;
}

export interface DrawPromptProfile {
  readonly qualityPrefix?: string;
  readonly styleSuffix?: string;
  readonly negativeBaseline?: string;
  readonly stripScoreTags?: boolean;
}

export interface DrawRoleInput {
  readonly inject: string;
  /** 当前后端族无匹配 LoRA 时为 undefined（角色自动降级为仅注入外观 tag） */
  readonly lora?: DrawLoraRef;
}

export interface DrawMultiPart {
  readonly text: string;
  readonly role?: DrawRoleInput;
}

export interface DrawCapabilities {
  /** 每个模式是否有对应 workflow：false 时工具层在提交前直接明确拒绝，不做隐式降级 */
  readonly modes: Readonly<Record<Exclude<DrawMode, "chat">, boolean> & { readonly chat?: boolean }>;
  readonly hd: boolean;
  /** 是否支持角色卡 + 风格锚点多图参考管线（仅 anima3.8b-wan 为 true） */
  readonly characterCards?: boolean;
  /** 允许挂全局 style LoRA 的模式列表（如 anima3.8b 为 ["fast", "ref"]） */
  readonly styleModes: readonly DrawMode[];
  readonly framing: boolean;
  readonly spacing: boolean;
  readonly layout: boolean;
  readonly placement: boolean;
}

export interface DrawBuildRequest {
  readonly mode: DrawMode;
  /** 是否开启快速步数档：mode==="fast" 时为 true；mode==="ref" 且用户传了 fast:true 时亦为 true（保 ref+fast 叠加能力） */
  readonly fast: boolean;
  readonly prompt: string;
  /**
   * 可选：英文自然语言画面描述区（双槽第二槽，已去掉模型可能误写的 `Description:` 前缀）。
   * 仅双槽分隔底模（anima3.8b-q35）消费：作为正文最后一段以 `, Description: ` 衔接，角色注入词留在它之前的 tag 区；
   * 其余自然语言底模由 buildDrawGraph 预先以 `. ` 并入 `prompt`，不会收到本字段。
   */
  readonly description?: string;
  readonly layoutPrompt?: string;
  readonly width: number;
  readonly height: number;
  readonly hd: boolean;
  /** 可选：同族内覆盖模板默认的底模文件名（UNETLoader.unet_name / CheckpointLoaderSimple.ckpt_name） */
  readonly modelFile?: string;
  readonly seed?: number;
  readonly role?: DrawRoleInput;
  readonly style?: DrawLoraRef;
  readonly parts?: readonly DrawMultiPart[];
  readonly layout?: DrawMultiLayout;
  readonly refInputName?: string;
  readonly refStrength?: number;
  readonly framing?: DrawMultiFraming;
  readonly spacing?: "together" | "apart";
  readonly placement?: DrawMultiPlacement;
  /** 入站 `pos:` 直通词：追加在正向提示词（与 /draw-direct 的 pos: 同名同义）。 */
  readonly pos?: string;
  /** 入站 `neg:` 直通词：追加在底模负向词之后。 */
  readonly neg?: string;
  readonly promptProfile?: DrawPromptProfile;
  /** 可选：显式 NSFW 开关（true 强制开 / false 强制关）；缺省由后端按核心 tag 回落判定。 */
  readonly nsfw?: boolean;
  /** 角色卡模式：按序传入已上传 ComfyUI input 的参考图名（最多 6 张：角色卡 1–3 + 风格锚点 3）。 */
  readonly cardRefNames?: readonly string[];
  /** 角色卡模式：轻抛光 LoRA 列表（默认 0.45，0.4–0.6，最多 3 枚）。 */
  readonly cardLoras?: readonly DrawLoraRef[];
  /** 角色卡模式：自动并入 V8 正向节点的精选触发词（保留下划线与全角符号）。 */
  readonly cardPromptTags?: readonly string[];
}

export interface DrawBuiltGraph {
  readonly graph: Graph;
  readonly outputNode: string;
  readonly outputType: "temp" | "output";
  /** 必须小于 runtime.ts 的 draw 工具外层超时（1800s） */
  readonly deadline: number;
  /** 对应 prompt/messages.md 中的 working_* 提示变体 */
  readonly workingVariant: DrawWorkingVariant;
  /** 可选：触发 onDrawStage("sketch") 的 ComfyUI 节点 ID 集合；未声明时不挂 WS 阶段跟踪 */
  readonly stageNodes?: readonly string[];
  /** 可选：多阶段进度节点映射（sketch / refine / detail）；声明后触发对应阶段机械回执 */
  readonly stageMap?: DrawStageNodeMap;
}

export interface DrawBackend {
  readonly id: string;
  /** LoRA 兼容族（如 "anima" / "sdxl" / "krea"）；Anima 2B / 2.9B / 3.8B 共享 "anima" 族 */
  readonly loraFamily: string;
  /**
   * 可选：解析 `character` 角色 LoRA 时使用的模型族（缺省等于 loraFamily）。
   * 供混合管线声明「精修段可挂某家族 LoRA」而无需改动 loraFamily 的目录隔离语义
   * （如 anima3.8b-wan 的 V8 精修段挂 Anima 家族 LoRA，但 loraFamily 仍保持 "anima-wan" 以排除出本地画图目录）。
   */
  readonly roleLoraFamily?: string;
  /** 本后端缺省使用的底模文件名（未显式传 modelFile 时使用） */
  readonly defaultModelFile: string;
  /** 本底模的 8 种比例对应宽高（像素，必须为 8 的倍数） */
  readonly ratioSizes: Readonly<Record<DrawRatio, readonly [number, number]>>;
  readonly capabilities: DrawCapabilities;
  /** 可选：本后端额外自定义加载节点的模型清单映射（class_type → required 字段名数组），与内置默认表合并 */
  readonly extraModelFileFields?: Readonly<Record<string, readonly string[]>>;
  /** 执行阶段（已提交入队后）报错是否禁止本轮重 POST（如含云端计费节点的混合管线）；缺省 false。 */
  readonly noRetryOnExecError?: boolean;
  /** 启动期结构契约校验：校验本后端全部 workflow JSON 关键节点在场、类型正确及模型字段覆盖 */
  validateStartup(): void;
  /** 构建本后端的 ComfyUI 图与执行参数 */
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph;
}
