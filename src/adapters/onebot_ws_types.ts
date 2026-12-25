import type * as ob from "../domain/onebot_protocol.ts";
import type { Clock, Logger, Random } from "../domain/ports.ts";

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
