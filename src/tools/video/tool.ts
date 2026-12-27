/**
 * video —— QQ 群视频与 B 站内容共用关键帧视觉描述。
 *
 * 模型看不了视频流，所以这里做三件事，产出**纯文本**：
 *   1. 元数据：标题 / UP 主 / 时长 / 简介 / 热评
 *   2. 弹幕：按密度取高光时刻，顺带摘几条有梗的
 *   3. 关键帧：下最省的视频轨（360p），按「弹幕峰值 + 均匀」抽 6 帧，
 *      每帧交给视觉模型描述成文字（图不进主会话，理由同 look）
 *
 * 不做全量转写（费时且与「聊天里随口一句」不匹配）；没有台词，
 * 所以 prompt 里要求鱼别说成看完整个视频。
 *
 * 时长上限 30 分钟：超了只取前 30 分钟，并明确告诉鱼这是截断的。
 *
 * 请求层：view / 弹幕 / 热评三类 B 站请求统一走 bili-client 共享单例
 * （频控/预算/熔断与 bili_video 共用一份，Task E3）；短链展开与图文
 * 动态（opus）端点不在白名单内，仍用直接 fetch。对外行为与返回格式零变化。
 * 外部不可信文本边界（终验 #9 修复）：标题/简介/UP 名/弹幕/热评/opus 作者与正文
 * 一律先过 sanitizeExternalText 才返回给模型，与 bili_search 同一清洗边界。
 *
 * 轮类型授权不在这里（2026-11-05 去工具内授权）：能不能逛、要不要看视频由宿主与
 * prompt 的 `[本轮要求]` 决定。工具只保留两个机械闸——每轮成功观看数上限
 * video.browseMaxViewsPerRound（缺省 5，每轮热读），以及「只有实际成功观看才
 * recordViewedVideo 绑定当前轮」（宿主 settle 清理），作为「这轮真的看过」的机械记录。
 *
 * 核实卡片模式（2026-12-16 工具面瘦身：bili_video 并入本工具）：`mode: "card"`，或 mode 缺省但带了
 * `withComments` / `withDanmaku` 任一开关（隐式 card）。只查元数据与 UP 评级（复用 bili_video 的
 * buildBiliVideoReport 内核，共享同一 bili-client 单例与日预算），不抽帧、不占每轮观看额度，
 * 也绝不登记 viewed —— 「分享前必须真正看过」的硬闸不能被一张卡片绕过。
 *
 * seen-links 隔离（2026-12-16 审查修复 F-7c3aa87ad91c）：本工具跳过通用 withSeenLinkHarvest，返回文本里
 * 简介 / 热评 / 动态正文 / 图文描述夹带的第三方 URL 一律不进出站白名单；只有 watch 模式真正看完
 * 视频 / 图文动态后才由这里显式登记 canonical 链接（video_canonical_url 渲染的那一条），card 模式绝不登记。
 * card 模式的 BV 提取同样严格：只认裸 BV 号或 bilibili.com/video/BV… 链接（biliVideoBvidOfUrl），
 * 无边界子串匹配会把 /opus/、非 B 站链接里的 BV 字样误认成可核实的视频。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { getBiliClient, type BiliClient } from "../../external/bili-client.ts";
import { sanitizeExternalText } from "../../external/sanitize.ts";
import { recordViewedVideo, recordVideoResource, viewedResourceCount } from "../../external/video-browse.ts";
import { biliOpusUrl, biliVideoBvidOfUrl, biliVideoUrl } from "../../external/video-links.ts";
import { rememberViewedVideoTitle } from "../../external/video-pool.ts";
import { recordSeenLinks } from "../../egress/seen-links.ts";
import { loadFishConfig } from "../../fish-config.ts";
import { renderTemplate, requireMessage } from "../../prompt/index.ts";
import { describeImage, type DescribeDeps } from "../../media/describe.ts";
import { extractVideoFrames, describeVideoFrames, pickVideoTimestamps, videoTime, type VideoFrames } from "../../media/video.ts";
import {
  clipVideoTranscript,
  computeVideoAudioCoverage,
  transcribeBiliVideoAudio,
  transcribeLocalVideoAudio,
  videoAudioExtractSeconds,
  VIDEO_AUDIO_BUDGET_MS,
  VIDEO_AUDIO_DEFAULT_MAX_SECONDS,
  VIDEO_AUDIO_MAX_CHARS,
  type VideoAudioDeps,
  type VideoAudioResult,
} from "../../media/video-audio.ts";
import { buildBiliVideoReport } from "./bili-card.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface VideoArgs {
  url?: string;
  ref?: string;
  /** 缺省 "watch"：真正看视频并计入本轮已看；"card"：只核实 B 站视频卡片，不抽帧、不算看过。 */
  mode?: "watch" | "card";
  /** 仅 card 模式生效的两个开关；mode 缺省时任一为 true 即隐式 card。 */
  withComments?: boolean;
  withDanmaku?: boolean;
}

const activeVideoTemps = new Set<string>();
const HEADERS = { "user-agent": "Mozilla/5.0", referer: "https://www.bilibili.com/" };
const OPUS_IMAGE_MAX_BYTES = 15 * 1024 * 1024;

function isAbortOrCancelled(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === "AbortError");
}

async function readBytesCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await Promise.resolve(res.body?.cancel()).catch(() => undefined);
    return null;
  }
  const reader = res.body?.getReader();
  if (reader === undefined) {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await Promise.resolve(reader.cancel()).catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/**
 * 清理上次崩溃/重启留下的抽帧临时目录。
 * 正常的临时目录在 finally 里就删了，但进程被 SIGKILL/部署重启打断时会残留。
 */
export function cleanupStaleVideoTemps(): void {
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith("yg-video-")) continue;
      const path = join(tmpdir(), name);
      try {
        const age = Date.now() - statSync(path).mtimeMs;
        if (age > 60 * 60_000 && !activeVideoTemps.has(path)) rmSync(path, { recursive: true, force: true });
      } catch {
        // 单个目录删不掉不影响启动
      }
    }
  } catch {
    // 临时目录读不了就算了
  }
}

/**
 * 失败分诊：把异常翻成模型能理解的一句话。
 * 预算用尽 / 触发风控 / 其它 B 站客户端错误都不能被吞成「视频没打开：<url>」——
 * 那会让模型误判成链接坏了，对群友编出「你换个链接」的假话（2026-11-05 线上事故）。
 */
export function videoErrorText(raw: string, error: unknown, messages: Record<string, string>): string {
  const reason = (error instanceof Error ? error.message : String(error ?? ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  if (/日预算已用尽/.test(reason)) {
    return renderTemplate(requireMessage(messages, "video_budget_exhausted"), { reason });
  }
  if (/触发风控|熔断/.test(reason)) {
    return renderTemplate(requireMessage(messages, "video_risk_control"), { reason });
  }
  if (/^b23\.tv expand failed|^B站/.test(reason)) {
    return renderTemplate(requireMessage(messages, "video_unavailable"), { reason });
  }
  return renderTemplate(requireMessage(messages, "video_failed"), { url: raw });
}

/**
 * card 核实模式的 BV 提取（审查修复 F-7c3aa87ad91c）：只认两种写法——
 *  ① 裸 BV 号：去首尾空白后整串恰好 `BV` + 10 位字母数字；
 *  ② B 站视频链接：经 biliVideoBvidOfUrl 严格解析（http(s) + bilibili.com 域 + pathname 以 /video/BV… 开头）。
 * /opus/、/read/、av 号、非 B 站链接、带 12 位 BV 字样的畸形串、query 里夹带 BV 的一律 undefined。
 */
export function cardBvidOf(target: string): string | undefined {
  const trimmed = target.trim();
  if (/^BV[0-9A-Za-z]{10}$/.test(trimmed)) return trimmed;
  return biliVideoBvidOfUrl(trimmed);
}

/**
 * 图文动态链接解析（审查修复 F-2cb2be4dd102）：只认 http(s) + bilibili.com（含 www / m / t 等子域）+
 * 路径恰为 `/opus/<数字>`（可带尾斜杠 / query）；非 B 站域、/read/、av 号、query 或 fragment 里夹带的字样一律 undefined。
 * watch 路径先过 cardBvidOf 再过这里：两者都严格解析 URL，绝不从 query / fragment / 非视频路径里提取 BV。
 */
export function opusIdOf(target: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(target.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host !== "bilibili.com" && !host.endsWith(".bilibili.com")) return undefined;
  return parsed.pathname.match(/^\/opus\/(\d+)\/?$/)?.[1];
}

/** createVideoTool 的注入点（缺省全是真实实现）：单测据此确定性地驱动 QQ 群视频并行路径与音轨分支。 */
export interface VideoToolOptions {
  fetch?: typeof fetch;
  client?: BiliClient;
  /** 视频音轨转写实现（src/media/video-audio.ts 本体）。 */
  transcribeLocalVideoAudio?: typeof transcribeLocalVideoAudio;
  transcribeBiliVideoAudio?: typeof transcribeBiliVideoAudio;
  /** 抽帧 / 逐帧描述实现（src/media/video.ts 本体）。 */
  extractFrames?: typeof extractVideoFrames;
  describeFrames?: typeof describeVideoFrames;
}

/** 音轨分支句柄：promise 永不 reject（视觉分支提前抛错也不会 unhandledRejection）；cancel 由 finally 调用。 */
interface VideoAudioTask {
  promise: Promise<VideoAudioResult | undefined>;
  cancel: () => void;
}

type VideoAudioOk = Extract<VideoAudioResult, { kind: "ok" }>;

/** 告警只留短语：绝不带 URL（playurl 音轨地址是 B 站 CDN 签名链接）或凭据。 */
function describeAudioError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 120);
}

/**
 * 音轨段：范围文案按时长截断与否二选一（完整 M:SS / 仅前 M:SS，共 M:SS），正文再过一遍 sanitizeExternalText（双重清洗）。
 * 正文被截掉尾部（textTruncated）时绝不说「完整」：改用「前 X，正文已达长度上限」/「仅前 X，共 Y，正文已达长度上限」。
 */
function renderVideoAudio(audio: VideoAudioOk, messages: ToolPackageDeps["prompts"]["messages"]): { scope: string; header: string; text: string } {
  const covered = videoTime(audio.coveredSeconds);
  // 总时长：截断时与覆盖范围渲染成同一刻（浮点时长 180.6s 在 180s 上限下 floor 都是 3:00）就向上取整成 3:01，
  // 起止严格单调，不得出现「仅前 3:00，共 3:00」这种自相矛盾的范围（审查修复 F-9cffbaf7f3bb）
  const duration = audio.totalDurationSeconds === undefined
    ? undefined
    : audio.truncated && videoTime(audio.totalDurationSeconds) === covered
      ? videoTime(Math.ceil(audio.totalDurationSeconds))
      : videoTime(audio.totalDurationSeconds);
  const partial = audio.truncated && duration !== undefined;
  const transcript = clipVideoTranscript(audio.text, VIDEO_AUDIO_MAX_CHARS, audio.textTruncated === true);
  const scope = transcript.textTruncated
    ? (partial
      ? renderTemplate(requireMessage(messages, "video_audio_scope_partial_text_capped"), { covered, duration })
      : renderTemplate(requireMessage(messages, "video_audio_scope_text_capped"), { covered }))
    : (partial
      ? renderTemplate(requireMessage(messages, "video_audio_scope_partial"), { covered, duration })
      : renderTemplate(requireMessage(messages, "video_audio_scope_full"), { covered }));
  return {
    scope,
    header: renderTemplate(requireMessage(messages, "video_audio_header"), { scope }),
    text: transcript.text,
  };
}

export function createVideoTool(
  manifest: ToolManifest,
  deps: ToolPackageDeps,
  options: VideoToolOptions = {},
): ToolRegistration {
  const doFetch = options.fetch ?? fetch;
  const transcribeLocalVideoAudioImpl = options.transcribeLocalVideoAudio ?? transcribeLocalVideoAudio;
  const transcribeBiliVideoAudioImpl = options.transcribeBiliVideoAudio ?? transcribeBiliVideoAudio;
  const extractFramesImpl = options.extractFrames ?? extractVideoFrames;
  const describeFramesImpl = options.describeFrames ?? describeVideoFrames;
  /** 热配置每次现读：fish.config.json 的 video.audioMaxSeconds（宿主校验为 15–300 整数），缺省 180s。 */
  const audioMaxSeconds = (): number => deps.videoAsrConfig?.().maxSeconds ?? VIDEO_AUDIO_DEFAULT_MAX_SECONDS;
  const timeoutMs = 20_000;
  const maxMinutes = 30;
  const qqErrors: Record<string, string> = {
    video_ref_denied: deps.prompts.messages["video_ref_denied"],
    video_ref_expired: deps.prompts.messages["video_ref_expired"],
    video_source_invalid: deps.prompts.messages["video_source_invalid"],
    video_too_large: deps.prompts.messages["video_too_large"],
    video_decoder_missing: deps.prompts.messages["video_decoder_missing"],
    video_decode_failed: deps.prompts.messages["video_decode_failed"],
    video_vision_missing: deps.prompts.messages["video_vision_missing"],
    video_no_frames: deps.prompts.messages["video_no_frames"],
  };

  /** 每请求超时与调用方取消（工具超时/宿主取消）合并；底层 fetch 消费同一个 signal。 */
  const mergedSignal = (signal?: AbortSignal): AbortSignal => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([timeout, signal]) : timeout;
  };

  /**
   * 音轨分支（2026-12 Phase 2）：与画面 / 弹幕 / 热评并行。门控 = 宿主注入了 asrClient 且 videoAsrConfig().enabled
   *（asr.enabled × video.audioEnabled，宿主侧判定）。返回的 promise 永不 reject：视觉分支提前抛错时不会 unhandledRejection；
   * 调用方取消由主流程自己的 throwIfAborted 检查点原样抛 AbortError，音频内部 35s 预算超时或下载 / 提取 / 转写失败
   * 只打一行脱敏告警并降级为省略音轨段，绝不拖垮画面 / 元信息。
   */
  const startVideoAudioTask = (
    callerSignal: AbortSignal | undefined,
    run: (audioDeps: VideoAudioDeps, signal: AbortSignal) => Promise<VideoAudioResult>,
    client: BiliClient,
  ): VideoAudioTask => {
    const asrClient = deps.asrClient;
    if (!asrClient || deps.videoAsrConfig?.().enabled === false) return { promise: Promise.resolve(undefined), cancel: () => {} };
    const audioAbort = new AbortController();
    const audioSignal = AbortSignal.any([audioAbort.signal, AbortSignal.timeout(VIDEO_AUDIO_BUDGET_MS), ...(callerSignal ? [callerSignal] : [])]);
    // playurl 清单经同一个 client.playurlAudio：计 video 日预算、带 buvid3、同端点冷却与 -412/-352 熔断一条不少
    const audioDeps: VideoAudioDeps = { asrClient, fetchPlayurlAudio: (bvid, cid, signal) => client.playurlAudio(bvid, cid, signal) };
    const promise = run(audioDeps, audioSignal).then(
      (result) => {
        if (result.kind === "ok" && result.text.trim().length > 0) return result;
        if (result.kind === "failed") console.warn("[鱼缸] 视频音轨识别跳过:", result.reason);
        return undefined;
      },
      (error: unknown) => {
        // 调用方已取消：主流程会在自己的检查点原样抛 AbortError，这里只需保证不遗留未处理的 rejection
        if (!callerSignal?.aborted) console.warn("[鱼缸] 视频音轨识别跳过:", describeAudioError(error));
        return undefined;
      },
    );
    return { promise, cancel: () => audioAbort.abort() };
  };

  async function getJson(url: string, signal?: AbortSignal): Promise<any> {
    const res = await doFetch(url, { headers: HEADERS, signal: mergedSignal(signal) });
    if (!res.ok) {
      await Promise.resolve(res.body?.cancel()).catch(() => undefined);
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  }

  /** b23.tv 短链展开（不在 bili-client 白名单内，直连 fetch）：拿到最终 URL 后立刻释放 body；watch / card 共用。
   *  非 2xx 一律先释放 body 再抛 HTTP 状态（经 videoErrorText 分诊成「没能打开」），不能把 b23.tv 故障当成坏链接。 */
  async function expandShortLink(short: string, signal?: AbortSignal): Promise<string> {
    const res = await doFetch(short, { headers: HEADERS, redirect: "follow", signal: mergedSignal(signal) });
    const target = res.url;
    const ok = res.ok;
    const status = res.status;
    await Promise.resolve(res.body?.cancel()).catch(() => undefined);
    if (!ok) throw new Error(`b23.tv expand failed: HTTP ${status}`);
    return target;
  }

  /** 弹幕 XML → {time, text}[]；拿不到返回空数组（不影响主流程）。XML 经 bili-client 取。 */
  async function fetchDanmaku(client: BiliClient, cid: string, signal?: AbortSignal): Promise<{ time: number; text: string }[]> {
    try {
      const xml = await client.danmakuXml(cid, signal);
      const out: { time: number; text: string }[] = [];
      for (const m of xml.matchAll(/<d p="([^"]+)"[^>]*>([^<]*)<\/d>/g)) {
        const time = Number(m[1].split(",")[0]);
        const text = m[2].trim();
        if (Number.isFinite(time) && text.length > 0) out.push({ time, text });
      }
      return out;
    } catch (error) {
      if (isAbortOrCancelled(error, signal)) throw error;
      return [];
    }
  }

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<VideoArgs>(manifest),
    execute: async (input, api, context) => {
      const args = input as VideoArgs;
      // 合并后的取消信号：本工具内的直连 fetch / 抽帧子进程 / 视觉描述都消费它
      const signal = context.abortSignal;
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];
      // 视觉角色按会话现解析（models.byGroup）：三处描述调用共用同一份解析，回调给了就盖过静态值。
      // 兜底必须用三元而不是 ??——回调返回 undefined 表示该群显式禁用兜底（vision_fallback: null），?? 会被静态全局值顶回来。
      const convId = String(api.conversationId);
      const visionFallbacks = deps.visionFallbacksOf ? deps.visionFallbacksOf(convId) : deps.visionFallbacks;
      const vision: DescribeDeps = {
        models: deps.models,
        prompts: deps.prompts,
        visionModel: deps.visionModelOf?.(convId) ?? deps.visionModel,
        visionFallbackModel: deps.visionFallbackModelOf ? deps.visionFallbackModelOf(convId) : deps.visionFallbackModel,
        ...(visionFallbacks !== undefined ? { visionFallbacks } : {}),
        ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
      };

      // 核实卡片模式：显式 mode: "card"，或 mode 缺省但带了任一核实开关（隐式 card）。
      const cardOptions = args.withComments === true || args.withDanmaku === true;
      const isCardMode = args.mode === "card" || (args.mode === undefined && cardOptions);

      // 策略在调用侧，工具不做轮类型授权：能不能看由 prompt 的 `[本轮要求]` 与宿主给的
      // 工具面决定。这里只留纯资源闸——每轮成功观看数上限（video.browseMaxViewsPerRound，
      // 缺省 5，每轮热读），计数口径 = 本轮已登记的 viewed BV（轮末宿主清理，跨轮不残留）。
      // 核实卡片不抽帧、不算看过，不占这份额度：否则本轮看满视频后连核实一张卡片都会被误拦。
      const maxViews = Math.max(1, loadFishConfig().config.video.browseMaxViewsPerRound);
      if (!isCardMode && round !== undefined && viewedResourceCount(round) >= maxViews) {
        throw new Error(requireMessage(deps.prompts.messages, "video_browse_limit"));
      }

      if ((typeof args.url === "string") === (typeof args.ref === "string")) throw new Error(deps.prompts.messages["video_source_choice"]);
      const raw = (args.url ?? args.ref ?? "").trim();
      if (!raw || raw.length > 4096) {
        throw new Error(requireMessage(deps.prompts.messages, "video_invalid"));
      }
      // 核实模式的参数校验一律在任何 try 之外抛出（与 video_source_choice / video_invalid 同位）：
      // 这些是模型填错了参数，必须原话告知怎么改，不能落进下面的 catch 被 videoErrorText 吞成「视频没打开」。
      // 带了核实开关却不是 card 模式（含显式 mode: "watch"）：拒绝，不静默吞参数。
      if (!isCardMode && cardOptions) {
        throw new Error(requireMessage(deps.prompts.messages, "video_card_options_need_card"));
      }
      // 群视频附件没有可核实的 B 站卡片
      if (isCardMode && args.ref !== undefined) {
        throw new Error(requireMessage(deps.prompts.messages, "video_card_bili_only"));
      }
      if (args.ref !== undefined) {
        if (!deps.downloadVideo || round === undefined) throw new Error(qqErrors["video_ref_denied"] ?? "video_ref_denied");
        if (!vision.models || !vision.visionModel) throw new Error(qqErrors["video_vision_missing"] ?? "video_vision_missing");
      }

      if (isCardMode) {
        // 与 watch 路径同一套短链展开 + BV 号提取；网络异常同样经 videoErrorText 分诊
        let target = raw;
        if (/^https?:\/\/b23\.tv\//i.test(raw)) {
          try {
            target = await expandShortLink(raw, signal);
          } catch (error) {
            if (isAbortOrCancelled(error, signal)) throw error;
            throw new Error(videoErrorText(raw, error, deps.prompts.messages));
          }
        }
        // 卡片只认 B 站视频：图文动态 / av 号 / 其它链接一律明确拒绝（同样不落入 videoErrorText）。
        // 严格校验（审查修复 F-7c3aa87ad91c）：只认裸 BV 号（整串）或 bilibili.com/video/BV… 链接，
        // 不再无边界子串匹配——否则 /opus/、非 B 站链接、带 12 位 BV 字样的畸形串都会被误认成可核实的视频。
        const bvid = cardBvidOf(target);
        if (!bvid) throw new Error(requireMessage(deps.prompts.messages, "video_card_invalid"));
        const client = options.client ?? getBiliClient();
        try {
          // 不登记 viewed、不缓存标题、不计额度、不登记 seen-links（未真正观看的 BV 绝不进出站白名单）；
          // 不发 working_video 回执（快查，与原 bili_video 一致）
          const text = await buildBiliVideoReport(
            client,
            { bvid, withComments: args.withComments === true, withDanmaku: args.withDanmaku === true },
            deps.prompts.messages, signal,
          );
          return { output: [{ type: "text", text }] };
        } catch (error) {
          if (isAbortOrCancelled(error, signal)) throw error;
          throw new Error(videoErrorText(raw, error, deps.prompts.messages));
        }
      }

      // 宿主机械提示：参数与额度校验通过后再发送「在做了」（working_video）
      deps.onLongWork?.("video", round);

      const startedAt = Date.now();
      const client = options.client ?? getBiliClient();
      const tmp = mkdtempSync(join(tmpdir(), "yg-video-"));
      activeVideoTemps.add(tmp);
      let audioTask: VideoAudioTask | undefined;
      try {
        if (args.ref !== undefined) {
          const source = await deps.downloadVideo!(String(api.conversationId), String(round), raw, tmp, signal);
          // 音轨与抽帧 / 视觉描述并行（2026-12 Phase 2）：下载落盘后立刻启动，finally 统一取消，绝不遗留孤儿 ffmpeg 或后台请求
          audioTask = startVideoAudioTask(
            signal,
            (audioDeps, audioSignal) => transcribeLocalVideoAudioImpl({ file: source.file, maxSeconds: audioMaxSeconds(), workDir: tmp }, audioDeps, audioSignal),
            client,
          );
          const data = await extractFramesImpl({ kind: "local", file: source.file }, tmp, signal);
          const described = await describeFramesImpl(vision, data, signal);
          if (!described.lines.length) throw new Error("video_no_frames");
          const audio = await audioTask.promise;
          const duration = videoTime(data.durationSeconds);
          const covered = videoTime(data.coveredSeconds);
          let head = renderTemplate(deps.prompts.messages["video_qq_header"], { name: source.name, duration, covered });
          let audioLines: string[] = [];
          if (audio) {
            // 总时长与 truncated 以抽帧结果（data.durationSeconds）统一口径：转写层没探到总时长时也能标出「仅前 X，共 Y」
            const { extractSeconds } = videoAudioExtractSeconds(audioMaxSeconds());
            const rendered = renderVideoAudio(
              { ...audio, ...computeVideoAudioCoverage({ extractSeconds, knownDurationSeconds: data.durationSeconds, asrDurationSeconds: audio.coveredSeconds }) },
              deps.prompts.messages,
            );
            head = renderTemplate(deps.prompts.messages["video_qq_header_with_audio"], { name: source.name, duration, covered, audioScope: rendered.scope });
            audioLines = [rendered.header, rendered.text];
          }
          const text = [head, deps.prompts.messages["video_frames_header"], ...described.lines,
            ...(described.failed ? [deps.prompts.messages["video_partial"]] : []),
            ...(data.durationSeconds > data.coveredSeconds ? [renderTemplate(deps.prompts.messages["video_truncated"], { minutes: String(maxMinutes) })] : []),
            ...audioLines,
          ].join("\n");
          signal?.throwIfAborted();
          recordVideoResource(round, `qq:${raw}`);
          return { output: [{ type: "text", text }] };
        }
        // 短链先展开（watch 路径）
        const target = /^https?:\/\/b23\.tv\//i.test(raw) ? await expandShortLink(raw, signal) : raw;
        // 与 card 模式同一套严格解析（审查修复 F-2cb2be4dd102）：只认裸 BV 或 bilibili.com/video/BV…，
        // 绝不从 query / fragment / 非视频路径 / 非 B 站域名里提取 BV——否则 opus 链接带 ?ref=BV… 会误入视频分支外发 view + playurl + ASR
        const bv = cardBvidOf(target);
        if (!bv) {
          // 不是视频：图文动态（/opus/<id>）也支持——B 站分享卡片经常指向这里
          const opusId = opusIdOf(target);
          if (opusId) {
            const opus = await getJson(
              `https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/detail?timezone_offset=-480&id=${opusId}`,
              signal,
            );
            const item = opus?.data?.item;
            if (opus?.code !== 0 || !item) throw new Error("opus failed");
            const modules = (item.modules ?? []) as any[];
            const author = sanitizeExternalText(modules.find((m) => m?.module_type === "MODULE_TYPE_AUTHOR")?.module_author?.name ?? "?", { maxLen: 60 }) || "?";
            const published = sanitizeExternalText(modules.find((m) => m?.module_type === "MODULE_TYPE_AUTHOR")?.module_author?.pub_time ?? "", { maxLen: 30 });
            const paragraphs = modules.find((m) => m?.module_type === "MODULE_TYPE_CONTENT")?.module_content?.paragraphs ?? [];
            let body = "";
            const pics: string[] = [];
            for (const para of paragraphs as any[]) {
              for (const node of para?.text?.nodes ?? []) {
                if (node?.type === "TEXT_NODE_TYPE_WORD") body += node?.word?.words ?? "";
              }
              for (const pic of para?.pic?.pics ?? []) {
                if (pics.length < 2 && pic?.url) pics.push(String(pic.url));
              }
            }
            const head = [
              renderTemplate(requireMessage(deps.prompts.messages, "video_opus_head"), { author: `${author}${published ? ` · ${published}` : ""}` }),
              sanitizeExternalText(body, { maxLen: 600 }),
            ].filter((s) => s.length > 0);
            // canonical 链接由宿主渲染（模型不写 URL）：模型分享这条动态时直接抄它
            head.push(
              renderTemplate(requireMessage(deps.prompts.messages, "video_canonical_url"), { url: biliOpusUrl(opusId) }),
            );

            let picText = "";
            if (vision.models && vision.visionModel && pics.length > 0) {
              const described = await Promise.all(
                pics.map(async (url, index) => {
                  try {
                    const res = await doFetch(url, { headers: HEADERS, signal: mergedSignal(signal) });
                    if (!res.ok) {
                      await Promise.resolve(res.body?.cancel()).catch(() => undefined);
                      return null;
                    }
                    const bytes = await readBytesCapped(res, OPUS_IMAGE_MAX_BYTES);
                    if (bytes === null) return null;
                    // 被内容审核拒/描述失败的单张图直接跳过，不影响其它图
                    const described = await describeImage(vision, bytes.toString("base64"), res.headers.get("content-type")?.split(";")[0] ?? "image/jpeg", signal);
                    return described.ok ? renderTemplate(requireMessage(deps.prompts.messages, "video_opus_image"), { n: String(index + 1), desc: described.text.replace(/\s+/g, " ").slice(0, 200) }) : null;
                  } catch (error) {
                    if (isAbortOrCancelled(error, signal)) throw error;
                    return null;
                  }
                }),
              );
              const lines = described.filter((x): x is string => x !== null);
              if (lines.length > 0) {
                picText = "\n" + (requireMessage(deps.prompts.messages, "video_frames_header")) + "\n" + lines.join("\n");
              }
            }

            signal?.throwIfAborted();
            if (round !== undefined) {
              recordVideoResource(round, `opus:${opusId}`);
              // 只有真正读完的图文动态才登记 canonical 链接：正文里的第三方 URL 一概不入出站白名单
              recordSeenLinks(round, [biliOpusUrl(opusId)]);
            }
            console.log("[鱼缸] video opus", opusId, "总用时", Date.now() - startedAt, "ms");
            return { output: [{ type: "text", text: head.join("\n") + picText }] };
          }
          throw new Error("no bv");
        }

        // view / 弹幕 / 热评三类请求经 bili-client（频控共享）；信封检查与错误映射在客户端内完成
        const d = await client.view(bv, signal);
        const duration = d.durationSeconds;
        const cid = d.cid !== undefined ? String(d.cid) : "";
        const capSeconds = Math.min(duration, maxMinutes * 60);
        const truncated = duration > capSeconds + 5;
        // 音轨与弹幕 / 画面 / 热评全程并行（2026-12 Phase 2）：拿到 cid 即启动，finally 统一取消
        if (cid) {
          audioTask = startVideoAudioTask(
            signal,
            (audioDeps, audioSignal) => transcribeBiliVideoAudioImpl({ bvid: bv, cid, durationSeconds: duration, maxSeconds: audioMaxSeconds(), workDir: tmp }, audioDeps, audioSignal),
            client,
          );
        }

        const head = [
          `《${sanitizeExternalText(d.title, { maxLen: 60 })}》`,
          renderTemplate(requireMessage(deps.prompts.messages, "video_watch_head"), { name: sanitizeExternalText(d.owner.name, { maxLen: 60 }) || "?", minutes: String(Math.round(duration / 60)), views: d.stat.view.toLocaleString() }),
          // canonical 链接由宿主渲染（模型不写 URL）：分享这条视频时直接抄它，
          // say_words 的出口白名单也会按它登记（2026-11-05：以前这里没链接，
          // 模型拼的 URL 一律被白名单拒，看过的视频发不出去）
          renderTemplate(requireMessage(deps.prompts.messages, "video_canonical_url"), { url: biliVideoUrl(bv) }),
        ];
        if (truncated) {
          head.push(
            renderTemplate(requireMessage(deps.prompts.messages, "video_truncated"), { minutes: String(maxMinutes) }),
          );
        }
        const desc = sanitizeExternalText(d.desc, { maxLen: 200 });
        if (desc) head.push(desc);

        // 弹幕
        const danmaku = await fetchDanmaku(client, cid, signal);
        let danmakuText = "";
        if (danmaku.length > 0) {
          const hot = [...danmaku].sort((a, b) => b.time - a.time).slice(0, 4);
          const uniq = [...new Set(danmaku.map((x) => x.text))].slice(0, 8);
          const picked = uniq.length >= 4 ? uniq.slice(0, 6) : hot.map((x) => x.text);
          danmakuText =
            "\n" +
            (requireMessage(deps.prompts.messages, "video_danmaku_header")) +
            "\n" +
            picked.map((t) => `· ${sanitizeExternalText(t, { maxLen: 40 })}`).join("\n");
        }

        // 两个来源共用抽帧和视觉描述；B 站失败仍可返回元信息。
        let framesText = "";
        if (vision.models && vision.visionModel && cid) {
          try {
            const data = await extractFramesImpl({ kind: "bilibili", bvid: bv, cid, timestamps: pickVideoTimestamps(danmaku, capSeconds) }, tmp, signal);
            const described = await describeFramesImpl(vision, data, signal);
            if (described.lines.length > 0) framesText = "\n" + deps.prompts.messages["video_frames_header"] + "\n" + described.lines.join("\n");
          } catch (error) {
            if (isAbortOrCancelled(error, signal)) throw error;
            console.warn("[鱼缸] B站视频抽帧或描述失败");
          }
        }

        // 热评（拿不到就略过）；经 bili-client 的 reply 端点（type=1，mode=3 热评序）
        let comments = "";
        try {
          const replies = (await client.hotReplies(d.aid, 1, signal)).slice(0, 3);
          if (replies.length > 0) {
            comments =
              "\n" +
              (requireMessage(deps.prompts.messages, "video_comments_header")) +
              "\n" +
              replies.map((c, i) => `${i + 1}. ${sanitizeExternalText(c.message, { maxLen: 100 })}`).join("\n");
          }
        } catch (error) {
          if (isAbortOrCancelled(error, signal)) throw error;
          // 评论区拿不到不影响
        }

        // 音轨段（有则插在画面后、热评前；无则输出与改动前完全一致）
        let audioText = "";
        const audio = await audioTask?.promise;
        if (audio) {
          const rendered = renderVideoAudio(audio, deps.prompts.messages);
          audioText = `\n${rendered.header}\n${rendered.text}`;
        }
        const text = [head.join("\n"), danmakuText, framesText, audioText, comments].filter((s) => s.length > 0).join("\n");
        // 实际成功观看后才登记：viewed 绑定当前轮（宿主 settle 时整份清掉），
        // 清洗后的标题进轮内缓存供 say_words 分享事务写池；失败路径（上面 catch）不登记，
        // opus 图文动态没有 BV 同样不登记
        signal?.throwIfAborted();
        if (round !== undefined) {
          recordViewedVideo(round, bv);
          rememberViewedVideoTitle(round, bv, sanitizeExternalText(d.title, { maxLen: 60 }));
          // 只有真正看完的视频才登记 canonical 链接（与上面 video_canonical_url 渲染的同一条）：
          // 简介 / 热评 / 弹幕 / 画面描述里的第三方 URL 一概不入出站白名单
          recordSeenLinks(round, [biliVideoUrl(bv)]);
        }
        console.log("[鱼缸] video", bv, "总用时", Date.now() - startedAt, "ms");
        return { output: [{ type: "text", text }] };
      } catch (error) {
        if (isAbortOrCancelled(error, signal)) throw error;
        if (args.ref !== undefined) {
          const key = error instanceof Error && /^video_[a-z_]+$/.test(error.message) ? error.message : "video_download_failed";
          console.warn("[鱼缸] 群视频读取失败:", raw, key);
          throw new Error(qqErrors[key] ?? deps.prompts.messages["video_download_failed"]);
        }
        throw new Error(videoErrorText(raw, error, deps.prompts.messages));
      } finally {
        audioTask?.cancel();
        activeVideoTemps.delete(tmp);
        try {
          rmSync(tmp, { recursive: true, force: true });
        } catch {
          // 清理失败无所谓
        }
      }
    },
  });
}
