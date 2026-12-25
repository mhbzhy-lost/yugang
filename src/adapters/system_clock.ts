import type { Clock, Logger, Random } from "../domain/ports.ts";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  localHour: (ms: number) => new Date(ms).getHours(),
  formatLocal: (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  },
};

export const systemRandom: Random = {
  next: () => Math.random(),
};

function withPrefix(msg: string): string {
  return msg.startsWith("[鱼缸]") ? msg : `[鱼缸] ${msg}`;
}

export const fishLogger: Logger = {
  info: (msg: string) => {
    process.stdout.write(`${withPrefix(msg)}\n`);
  },
  warn: (msg: string) => {
    process.stderr.write(`${withPrefix(msg)}\n`);
  },
  error: (msg: string) => {
    process.stderr.write(`${withPrefix(msg)}\n`);
  },
};
