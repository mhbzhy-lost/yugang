import * as ob from "../domain/onebot_protocol.ts";
import type { Clock, Logger, OneBotTransport, Random } from "../domain/ports.ts";

export interface WebSocketLike {
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onclose: ((e: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
export type WebSocketFactory = (url: string) => WebSocketLike;
export type TimerHandle = ReturnType<typeof setTimeout>;
export interface Timers {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(id: TimerHandle): void;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearInterval(id: TimerHandle): void;
}
export interface OneBotWsHandlers {
  onMessage?: (f: Extract<ob.OneBotFrame, { kind: "message" }>) => void;
  onNotice?: (f: Extract<ob.OneBotFrame, { kind: "notice" }>) => void;
  onMetaEvent?: (f: Extract<ob.OneBotFrame, { kind: "meta_event" }>) => void;
}
export interface OneBotWsClientOptions {
  url: string;
  token: string;
  clock: Clock;
  random: Random;
  logger: Logger;
  webSocketFactory?: WebSocketFactory;
  timers?: Timers;
  handlers?: OneBotWsHandlers;
}
type Pending = { resolve(v: unknown): void; reject(e: Error): void; timer: TimerHandle };
const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
};
const defaultWs: WebSocketFactory = (u) => new WebSocket(u) as unknown as WebSocketLike;
const toGid = (id: string): number | string => (/^\d+$/.test(id) ? Number(id) : id);

export class OneBotWsClient implements OneBotTransport {
  private readonly url: string;
  private readonly opts: OneBotWsClientOptions;
  private readonly wsFactory: WebSocketFactory;
  private readonly timers: Timers;
  private ws: WebSocketLike | null = null;
  private connected = false;
  private everConnected = false;
  private stopped = false;
  private echoSeq = 0;
  private attempt = 0;
  private lastFrameMs = 0;
  private probing = false;
  private selfId: string | undefined;
  private connectT: TimerHandle | null = null;
  private hbT: TimerHandle | null = null;
  private reconnT: TimerHandle | null = null;
  private readonly pending = new Map<string, Pending>();

  constructor(opts: OneBotWsClientOptions) {
    this.opts = opts;
    this.url = ob.buildOneBotWsUrl(opts.url, opts.token);
    this.wsFactory = opts.webSocketFactory ?? defaultWs;
    this.timers = opts.timers ?? defaultTimers;
  }

  getSelfId = (): string | undefined => this.selfId;
  isConnected = (): boolean => this.connected;
  start(): Promise<void> {
    this.stopped = false;
    return this.openOnce();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) this.closeQuiet(this.ws);
    this.ws = null;
    this.connected = this.probing = false;
    this.failPending("连接已断开");
  }

  callAction<T>(
    action: string,
    params: Record<string, unknown>,
    timeoutMs = ob.ONEBOT_ACTION_TIMEOUT_MS,
  ): Promise<T> {
    if (!this.connected || !this.ws) return Promise.reject(new Error("连接已断开"));
    const echo = ob.formatOneBotEcho(++this.echoSeq);
    return new Promise<T>((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(echo);
        reject(new Error(`${action} 超时`));
      }, timeoutMs);
      this.pending.set(echo, { resolve: (v) => resolve(v as T), reject, timer });
      try {
        this.ws?.send(JSON.stringify({ action, params, echo }));
      } catch {
        this.pending.delete(echo);
        this.timers.clearTimeout(timer);
        reject(new Error("连接已断开"));
      }
    });
  }

  async getGroupMemberList(groupId: string): Promise<readonly string[]> {
    const d = await this.callAction<unknown>("get_group_member_list", { group_id: toGid(groupId) });
    if (!Array.isArray(d)) return [];
    return d
      .map((x) => (typeof x === "object" && x ? (x as { user_id?: unknown }).user_id : null))
      .filter((u): u is string | number => typeof u === "string" || typeof u === "number")
      .map(String);
  }

  async getGroupInfo(groupId: string): Promise<{ groupName: string } | null> {
    const d = await this.callAction<unknown>("get_group_info", { group_id: toGid(groupId) });
    const name = typeof d === "object" && d ? (d as { group_name?: unknown }).group_name : 0;
    return typeof name === "string" ? { groupName: name } : null;
  }

  private openOnce(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let sock: WebSocketLike;
      try {
        sock = this.wsFactory(this.url);
      } catch {
        return reject(new Error("连不上 OneBot WebSocket"));
      }
      this.ws = sock;
      const done = () => {
        settled = true;
        if (this.connectT !== null) this.timers.clearTimeout(this.connectT);
        this.connectT = null;
      };
      const fail = (msg: string) => {
        if (settled) return;
        done();
        if (this.ws === sock) this.ws = null;
        this.closeQuiet(sock);
        reject(new Error(msg));
      };
      this.connectT = this.timers.setTimeout(
        () => fail("OneBot WebSocket 握手超时"),
        ob.ONEBOT_CONNECT_TIMEOUT_MS,
      );
      sock.onopen = () => {
        if (settled) return;
        done();
        this.connected = this.everConnected = true;
        this.attempt = 0;
        this.lastFrameMs = this.opts.clock.nowMs();
        this.startHeartbeat();
        resolve();
      };
      sock.onmessage = (e) => this.onFrame(e.data);
      sock.onerror = () => !settled && fail("连不上 OneBot WebSocket");
      sock.onclose = () => (settled ? this.onDrop(sock) : fail("连不上 OneBot WebSocket"));
    });
  }

  private onFrame(data: unknown): void {
    this.lastFrameMs = this.opts.clock.nowMs();
    const f = ob.classifyOneBotFrame(typeof data === "string" ? data : String(data));
    if (f.kind === "action_response") {
      const p = this.pending.get(f.echo);
      if (!p) return;
      this.pending.delete(f.echo);
      this.timers.clearTimeout(p.timer);
      const r = ob.interpretActionResponse(f);
      r.ok ? p.resolve(f.data) : p.reject(new Error(r.error));
    } else if (f.kind === "meta_event") {
      if (f.selfId !== undefined) this.selfId = f.selfId;
      this.opts.handlers?.onMetaEvent?.(f);
    } else if (f.kind === "notice") this.opts.handlers?.onNotice?.(f);
    else if (f.kind === "message") this.opts.handlers?.onMessage?.(f);
    else if (f.kind === "invalid") this.opts.logger.warn(`[鱼缸] 忽略非法 OneBot 帧：${f.reason}`);
  }
  private startHeartbeat(): void {
    if (this.hbT !== null) this.timers.clearInterval(this.hbT);
    this.hbT = this.timers.setInterval(() => {
      if (!this.connected || this.probing) return;
      if (this.opts.clock.nowMs() - this.lastFrameMs < ob.ONEBOT_HEARTBEAT_IDLE_MS) return;
      this.probing = true;
      void this.callAction("get_status", {}, ob.ONEBOT_PROBE_TIMEOUT_MS).then(
        () => {
          this.probing = false;
        },
        () => {
          this.probing = false;
          if (this.connected && this.ws) {
            this.opts.logger.warn("[鱼缸] OneBot 心跳探测失败，断链重连");
            this.onDrop(this.ws);
          }
        },
      );
    }, ob.ONEBOT_HEARTBEAT_CHECK_MS);
  }
  private onDrop(sock: WebSocketLike): void {
    if (this.ws !== sock && !this.connected) return;
    this.closeQuiet(sock);
    if (this.ws === sock) this.ws = null;
    this.connected = this.probing = false;
    if (this.hbT !== null) this.timers.clearInterval(this.hbT);
    this.hbT = null;
    this.failPending("连接已断开");
    if (!this.stopped && this.everConnected) this.scheduleReconnect();
  }
  private scheduleReconnect(): void {
    if (this.reconnT !== null || this.stopped) return;
    const ms = ob.computeReconnectDelayMs(this.attempt++, this.opts.random.next());
    this.reconnT = this.timers.setTimeout(() => {
      this.reconnT = null;
      if (this.stopped) return;
      void this.openOnce().catch(
        () => !this.stopped && this.everConnected && this.scheduleReconnect(),
      );
    }, ms);
  }

  private failPending(reason: string): void {
    const err = new Error(reason);
    for (const p of this.pending.values()) {
      this.timers.clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private clearTimers(): void {
    if (this.connectT !== null) this.timers.clearTimeout(this.connectT);
    if (this.hbT !== null) this.timers.clearInterval(this.hbT);
    if (this.reconnT !== null) this.timers.clearTimeout(this.reconnT);
    this.connectT = this.hbT = this.reconnT = null;
  }

  private closeQuiet(s: WebSocketLike): void {
    s.onopen = s.onmessage = s.onerror = s.onclose = null;
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
}
