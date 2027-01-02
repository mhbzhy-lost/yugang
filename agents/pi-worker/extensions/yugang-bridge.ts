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

export async function invokeBridgeRpc(
  cfg: BridgeConfigFile,
  tool: string,
  args: Record<string, unknown> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{
  content: Array<{ type: "text"; text: string }>;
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

  const outText = typeof json?.text === "string" ? json.text : textBody;
  const isError = json?.isError === true || json?.ok === false;
  return {
    content: [{ type: "text", text: outText }],
    isError,
    details: {
      status: res.status,
      tool: safeTool,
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
        contextWindow: 128000,
        maxTokens: 16384,
      },
    ],
  });

  pi.registerTool({
    name: "yugang_call",
    label: "Yugang Host Tool",
    description:
      "调用宿主提供的受控 QQ 域内工具（如 search、browser_browse、send_file、send_message、remind、recall_messages、screenshot_messages、meme_*、eh_browse、download 等）。权限由宿主严格判定，禁止绕过。",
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
  });
}
