import { renderTemplate, requireMessage } from "../../prompt/index.ts";
import type { ToolPackageDeps } from "../types.ts";

/** fallback 群纯文本图 0 费用 OCR 直出；异常/未命中/GIF/importing 返回 undefined 回退 describeImage。 */
export async function tryLookOcrDirect(
  deps: ToolPackageDeps,
  realPath: string,
  ref: string,
): Promise<{ output: [{ type: "text"; text: string }] } | undefined> {
  if (!deps.lookupOcr) return undefined;
  let ocr;
  try {
    ocr = await deps.lookupOcr(realPath);
  } catch {
    return undefined;
  }
  if (!ocr?.pureText || ocr.inlineText.length === 0) return undefined;
  const text = ocr.truncated
    ? `${ocr.inlineText}${requireMessage(deps.prompts.messages, "look_ocr_truncated")}`
    : ocr.inlineText;
  return {
    output: [{ type: "text", text: renderTemplate(requireMessage(deps.prompts.messages, "look_ocr_direct"), { ref, text }) }],
  };
}
