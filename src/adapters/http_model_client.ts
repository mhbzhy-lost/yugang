import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import {
  type ModelProtocol,
  buildProtocolHttpRequest,
  parseProtocolHttpResponse,
} from "../domain/model_protocol.ts";
import type { ModelClient, ModelRequest, ModelResponse } from "../domain/ports.ts";

export interface HttpTransportRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
  proxy?: string;
  signal?: AbortSignal;
}

export interface HttpTransportResponse {
  status: number;
  bodyText: string;
}

export type HttpTransport = (req: HttpTransportRequest) => Promise<HttpTransportResponse>;

const VALID_PROTOCOLS: ReadonlySet<string> = new Set<ModelProtocol>([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);

const DEFAULT_HTTP_TIMEOUT_MS = 60_000;

function isModelProtocol(api: string): api is ModelProtocol {
  return VALID_PROTOCOLS.has(api);
}

function sendViaHttpProxy(
  req: HttpTransportRequest,
  proxyUrlStr: string,
): Promise<HttpTransportResponse> {
  const target = new URL(req.url);
  const proxy = new URL(proxyUrlStr);
  const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === "https:" ? 443 : 80;
  const targetPort = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
  const signal = req.signal ?? AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS);

  return new Promise<HttpTransportResponse>((resolve, reject) => {
    const readResponse = (res: http.IncomingMessage): void => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          bodyText: Buffer.concat(chunks).toString("utf8"),
        });
      });
      res.on("error", reject);
    };

    const proxyHeaders: Record<string, string> = {};
    if (proxy.username || proxy.password) {
      const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      proxyHeaders["proxy-authorization"] = `Basic ${Buffer.from(cred).toString("base64")}`;
    }

    if (target.protocol === "http:") {
      const proxyMod = proxy.protocol === "https:" ? https : http;
      const proxyReq = proxyMod.request(
        {
          hostname: proxy.hostname,
          port: proxyPort,
          method: req.method,
          path: target.toString(),
          headers: { ...req.headers, ...proxyHeaders, host: target.host },
          signal,
        },
        readResponse,
      );
      proxyReq.on("error", reject);
      proxyReq.write(req.body);
      proxyReq.end();
      return;
    }

    const connectReq = (proxy.protocol === "https:" ? https : http).request({
      hostname: proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: proxyHeaders,
      signal,
    });

    connectReq.on("connect", (res, socket) => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        socket.destroy();
        reject(new Error(`HTTP 代理 CONNECT 失败：${String(res.statusCode)}`));
        return;
      }
      const tlsReq = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers: { ...req.headers, host: target.host },
          createConnection: () => tls.connect({ socket, servername: target.hostname }),
          agent: false,
          signal,
        },
        readResponse,
      );
      tlsReq.on("error", reject);
      tlsReq.write(req.body);
      tlsReq.end();
    });

    connectReq.on("error", reject);
    connectReq.end();
  });
}

async function defaultHttpTransport(req: HttpTransportRequest): Promise<HttpTransportResponse> {
  if (req.proxy && req.proxy.trim().length > 0) {
    return sendViaHttpProxy(req, req.proxy.trim());
  }
  const resp = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    signal: req.signal ?? AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
  });
  const bodyText = await resp.text();
  return { status: resp.status, bodyText };
}

export class HttpModelClient implements ModelClient {
  private readonly transport: HttpTransport;

  constructor(transport: HttpTransport = defaultHttpTransport) {
    this.transport = transport;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (!isModelProtocol(req.api)) {
      throw new Error(`不支持的模型协议：${req.api}`);
    }
    const httpReq = buildProtocolHttpRequest(req.api, req.baseUrl, req.apiKey, req);
    const resp = await this.transport({
      ...httpReq,
      ...(req.proxy ? { proxy: req.proxy } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    });
    const parsed = parseProtocolHttpResponse(req.api, resp.status, resp.bodyText);
    if (!parsed.ok) {
      const codePart = parsed.code ? ` (${parsed.code})` : "";
      throw new Error(`HTTP ${parsed.status}${codePart}: ${parsed.message}`);
    }
    return parsed.response;
  }
}
