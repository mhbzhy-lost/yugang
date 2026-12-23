/**
 * 当拍动态出口风格软门禁包络（`say_words` 1-Strike Fail-Open 唯一实现）。
 *
 * - 零阿拉伯数字回执：所有拒绝提示经显式字面量 `messages["style_gate_..."]` 从 `prompt/messages.md` 读取；
 * - 仅在自由接话轮且挂有 `styleEnvelope` 时生效，绝不影响硬安全校验与 `@` / 私聊必答轮。
 */
import type { BeatEgressEnvelope } from "../engage-policy/types.ts";
import { countSpeakSegments } from "./policy.ts";
import { detectFishEightLegged, detectForcedMetaphor, isParrotingExample } from "./rhetoric.ts";

export type { BeatEgressEnvelope } from "../engage-policy/types.ts";

export type StyleGateCode =
  | "style_gate_example_parrot"
  | "style_gate_tiny"
  | "style_gate_micro"
  | "style_gate_split_burst"
  | "style_gate_tight_length"
  | "style_gate_metaphor"
  | "style_gate_rhetoric";

const URL_RE = /https?:\/\/\S+/i;

export function validateStyleEnvelope(
  text: string,
  envelope: BeatEgressEnvelope,
  state: { readonly alreadySpokeInRound: boolean },
): StyleGateCode | null {
  if (envelope.forbidBubbles && envelope.forbidBubbles.length > 0 && isParrotingExample(text, envelope.forbidBubbles)) {
    return "style_gate_example_parrot";
  }

  const chars = [...text].length;
  const segments = countSpeakSegments(text);

  if (envelope.tier === "tiny") {
    if (
      (envelope.maxSegments !== undefined && segments > envelope.maxSegments) ||
      (envelope.maxChars !== undefined && chars > envelope.maxChars)
    ) {
      return "style_gate_tiny";
    }
  } else if (envelope.tier === "micro") {
    if (
      (envelope.maxSegments !== undefined && segments > envelope.maxSegments) ||
      (envelope.maxChars !== undefined && chars > envelope.maxChars)
    ) {
      return "style_gate_micro";
    }
  } else if (envelope.tier === "burst") {
    if (
      !state.alreadySpokeInRound &&
      !URL_RE.test(text) &&
      envelope.splitBurstMinChars !== undefined &&
      segments >= 2 &&
      chars > envelope.splitBurstMinChars
    ) {
      return "style_gate_split_burst";
    }
  } else if (
    (envelope.maxSegments !== undefined && segments > envelope.maxSegments) ||
    (envelope.maxChars !== undefined && chars > envelope.maxChars)
  ) {
    return "style_gate_tight_length";
  }

  if (envelope.blockMetaphor && detectForcedMetaphor(text, envelope.peerTexts) !== null) {
    return "style_gate_metaphor";
  }

  if (envelope.blockRhetoric && detectFishEightLegged(text, envelope.peerTexts) !== null) {
    return "style_gate_rhetoric";
  }

  return null;
}

export function renderStyleGateRejection(
  code: StyleGateCode,
  messages: Readonly<Record<string, string | undefined>>,
): string {
  switch (code) {
    case "style_gate_example_parrot":
      return messages["style_gate_example_parrot"] ?? code;
    case "style_gate_tiny":
      return messages["style_gate_tiny"] ?? code;
    case "style_gate_micro":
      return messages["style_gate_micro"] ?? code;
    case "style_gate_split_burst":
      return messages["style_gate_split_burst"] ?? code;
    case "style_gate_tight_length":
      return messages["style_gate_tight_length"] ?? code;
    case "style_gate_metaphor":
      return messages["style_gate_metaphor"] ?? code;
    case "style_gate_rhetoric":
      return messages["style_gate_rhetoric"] ?? code;
  }
}
