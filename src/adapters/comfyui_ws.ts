import { classifyComfyWsMessage } from "../domain/draw_policy.ts";

export interface ComfyWsLike {
  addEventListener(type: string, listener: (ev: { data?: unknown }) => void): void;
  close(): void;
}

export interface ComfyTerminalEvent {
  ok: boolean;
  reason: string;
  error?: string;
}

export function firstComfyImageRef(entry: Record<string, unknown>) {
  const outputs = entry.outputs;
  if (typeof outputs !== "object" || outputs === null) return null;
  for (const node of Object.values(outputs as Record<string, unknown>)) {
    const imgs =
      typeof node === "object" && node !== null ? (node as Record<string, unknown>).images : null;
    const first = Array.isArray(imgs) ? imgs[0] : null;
    if (typeof first !== "object" || first === null) continue;
    const img = first as Record<string, unknown>;
    if (typeof img.filename === "string" && img.filename.length > 0) {
      return {
        filename: img.filename,
        subfolder: typeof img.subfolder === "string" ? img.subfolder : "",
        type: typeof img.type === "string" ? img.type : "output",
      };
    }
  }
  return null;
}

export function watchComfyProgress(
  wsFactory: ((url: string) => ComfyWsLike) | undefined,
  wsUrl: string,
  promptId: string,
  onStage: (stage: string) => void,
  signal?: AbortSignal,
  onTerminal?: (info: ComfyTerminalEvent) => void,
  onWake?: () => void,
): Promise<void> {
  if (!wsFactory) return Promise.resolve();
  const ws = wsFactory(wsUrl);
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", finish);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve();
    };
    signal?.addEventListener("abort", finish, { once: true });
    ws.addEventListener("message", (ev) => {
      let data: unknown = ev.data;
      if (typeof data === "string") {
        try {
          data = JSON.parse(data);
        } catch {
          return;
        }
      }
      if (typeof data === "object" && data !== null) {
        const inner = (data as Record<string, unknown>).data;
        const pid =
          typeof inner === "object" && inner !== null
            ? (inner as Record<string, unknown>).prompt_id
            : undefined;
        if (typeof pid === "string" && pid !== promptId) return;
      }
      const cls = classifyComfyWsMessage(data);
      if (cls.kind === "stage") onStage(cls.stage);
      else if (cls.kind === "terminal") {
        if (cls.reason === "executed") {
          onWake?.();
          return;
        }
        onTerminal?.({
          ok: cls.ok,
          reason: cls.reason,
          ...(cls.error ? { error: cls.error } : {}),
        });
        finish();
      }
    });
    ws.addEventListener("close", finish);
    ws.addEventListener("error", finish);
  });
}
