/**
 * 沙盒内 Pi 扩展：zero `src/` imports, zero `typebox` dependency.
 * 从 per-job `0600` 凭据文件（`YUGANG_BRIDGE_CONFIG_FILE`）读取宿主桥接地址与一次性 Bearer token，
 * 注册 `yugang-bridge` OpenAI 兼容模型 provider 与 `yugang_call` 受控工具。
 */
import { readFileSync } from "node:fs";

export interface BridgeConfigFile {
  readonly bridgeUrl: string;
  readonly bridgeToken: string;
  readonly modelId?: string;
}

export interface PiExtensionApi {
  registerProvider(name: string, config: Record<string, unknown>): void;
  registerTool(tool: Record<string, unknown>): void;
}

export function loadBridgeConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfigFile {
  const filePath = env.YUGANG_BRIDGE_CONFIG_FILE;
  if (!filePath || filePath.trim().length === 0) {
    throw new Error("bridge_config_missing: YUGANG_BRIDGE_CONFIG_FILE is not set");
  }
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("bridge_config_invalid: failed to parse JSON");
  }
  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
  const bridgeUrl = typeof obj.bridgeUrl === "string" ? obj.bridgeUrl.replace(/\/+$/, "") : "";
  const bridgeToken = typeof obj.bridgeToken === "string" ? obj.bridgeToken.trim() : "";
  if (!bridgeUrl || !bridgeToken) {
    throw new Error("bridge_config_invalid: missing bridgeUrl or bridgeToken");
  }
  const modelId = typeof obj.modelId === "string" && obj.modelId.trim() ? obj.modelId.trim() : undefined;
  return { bridgeUrl, bridgeToken, ...(modelId ? { modelId } : {}) };
}

export interface BridgeToolSpec {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: Record<string, unknown>;
}

export type BridgeContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

const BASE_YUGANG_CALL_DESCRIPTION =
  "调用宿主提供的受控 QQ 域内工具（如 search、browser_browse、send_file、send_message、remind、screenshot_messages、look、video、meme_*、eh_browse、magnet_download、http_download、read_guide 等）。eh_browse、magnet_download、http_download 与 meme_add/update/remove/inbox_scan 调用前必须先调用 read_guide。权限由宿主严格判定，禁止绕过。";

function compactToolSignature(spec: BridgeToolSpec): string {
  const params = spec.parameters && typeof spec.parameters === "object" ? spec.parameters : undefined;
  const props = params && params.properties && typeof params.properties === "object"
    ? (params.properties as Record<string, unknown>)
    : undefined;
  const required = Array.isArray(params?.required)
    ? new Set(params.required.filter((k): k is string => typeof k === "string"))
    : new Set<string>();
  const keys = props ? Object.keys(props) : [];
  const sig = keys
    .slice(0, 8)
    .map((k) => (required.has(k) ? k : `${k}?`))
    .join(", ");
  return sig ? `${spec.name}(${sig})` : `${spec.name}()`;
}

export function formatToolCatalog(tools: readonly BridgeToolSpec[]): string {
  if (tools.length === 0) return "";
  const lines = tools
    .filter((t) => typeof t.name === "string" && t.name.trim().length > 0)
    .map((t) => compactToolSignature(t));
  return lines.length > 0 ? `\n当前会话已授权工具：${lines.join("、")}` : "";
}

export async function fetchBridgeTools(
  cfg: BridgeConfigFile,
  fetchImpl: typeof fetch = fetch,
): Promise<BridgeToolSpec[]> {
  try {
    const res = await fetchImpl(`${cfg.bridgeUrl}/tools`, {
      method: "GET",
      headers: { authorization: `Bearer ${cfg.bridgeToken}` },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { tools?: unknown };
    if (!Array.isArray(json?.tools)) return [];
    return json.tools.filter(
      (t): t is BridgeToolSpec => Boolean(t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string"),
    );
  } catch {
    return [];
  }
}

export async function invokeBridgeRpc(
  cfg: BridgeConfigFile,
  tool: string,
  args: Record<string, unknown> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{
  content: BridgeContentBlock[];
  isError: boolean;
  details: Record<string, unknown>;
}> {
  const safeTool = tool.trim();
  if (!safeTool) {
    return {
      content: [{ type: "text", text: "error: tool name is required" }],
      isError: true,
      details: { status: 400, error: "missing_tool_name" },
    };
  }
  const res = await fetchImpl(`${cfg.bridgeUrl}/rpc/${encodeURIComponent(safeTool)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.bridgeToken}`,
    },
    body: JSON.stringify({ args }),
  });
  const textBody = await res.text();
  let json: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(textBody);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    json = undefined;
  }

  if (res.status === 401) {
    return {
      content: [{ type: "text", text: "error(401): bridge token rejected or expired" }],
      isError: true,
      details: { status: 401, error: "unauthorized" },
    };
  }
  if (res.status === 403) {
    const reason = typeof json?.error === "string" ? json.error : "tool_forbidden";
    return {
      content: [{ type: "text", text: `error(403): ${reason} (${safeTool})` }],
      isError: true,
      details: { status: 403, error: reason, tool: safeTool },
    };
  }
  if (!res.ok) {
    const reason = typeof json?.error === "string" ? json.error : `http_${res.status}`;
    return {
      content: [{ type: "text", text: `error(${res.status}): ${reason}` }],
      isError: true,
      details: { status: res.status, error: reason, tool: safeTool },
    };
  }

  const rawText = typeof json?.text === "string" ? json.text : textBody;
  const terminalSummary =
    typeof json?.terminalSummary === "string" && json.terminalSummary.trim().length > 0
      ? json.terminalSummary.trim()
      : undefined;
  const outText =
    terminalSummary && !rawText.includes(terminalSummary)
      ? rawText
        ? `${rawText}\n${terminalSummary}`
        : terminalSummary
      : rawText;
  const content: BridgeContentBlock[] = [{ type: "text", text: outText }];
  if (Array.isArray(json?.images)) {
    for (const img of json.images) {
      if (!img || typeof img !== "object") continue;
      const rec = img as { data?: unknown; mimeType?: unknown };
      if (typeof rec.data === "string" && rec.data.length > 0 && typeof rec.mimeType === "string" && rec.mimeType.length > 0) {
        content.push({ type: "image", data: rec.data, mimeType: rec.mimeType });
      }
    }
  }
  const isError = json?.isError === true || json?.ok === false;
  return {
    content,
    isError,
    details: {
      status: res.status,
      tool: safeTool,
      ...(terminalSummary ? { terminalSummary } : {}),
      ...(Array.isArray(json?.verifiedUrls) ? { verifiedUrls: json.verifiedUrls } : {}),
      ...(Array.isArray(json?.mediaPaths) ? { mediaPaths: json.mediaPaths } : {}),
      ...(json?.stop === true ? { stop: true } : {}),
    },
  };
}

export default function yugangBridgeExtension(pi: PiExtensionApi): void {
  const cfg = loadBridgeConfig();
  const modelId = cfg.modelId ?? "worker";

  pi.registerProvider("yugang-bridge", {
    baseUrl: `${cfg.bridgeUrl}/v1`,
    api: "openai-completions",
    apiKey: cfg.bridgeToken,
    models: [
      {
        id: modelId,
        name: "Yugang Bridge Worker",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 16384,
      },
    ],
  });

  const toolDef: Record<string, unknown> = {
    name: "yugang_call",
    label: "Yugang Host Tool",
    description: BASE_YUGANG_CALL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        tool: {
          type: "string",
          description: "宿主工具名（不含 read/write/edit/grep/bash 沙盒五件套）。",
        },
        args: {
          type: "object",
          description: "传给宿主工具的 JSON 参数对象。",
          additionalProperties: true,
        },
      },
      required: ["tool"],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: { tool?: string; args?: Record<string, unknown> }) {
      const toolName = typeof params?.tool === "string" ? params.tool : "";
      const toolArgs = params?.args && typeof params.args === "object" && !Array.isArray(params.args)
        ? params.args
        : {};
      return invokeBridgeRpc(cfg, toolName, toolArgs);
    },
  };
  pi.registerTool(toolDef);

  // 初始化时动态拉取当前会话真实可用工具名与精简参数签名，失败时优雅降级
  void fetchBridgeTools(cfg).then((specs) => {
    const catalog = formatToolCatalog(specs);
    if (catalog) {
      toolDef.description = `${BASE_YUGANG_CALL_DESCRIPTION}${catalog}`;
    }
  });
}
