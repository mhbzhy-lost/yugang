import type { ClockPort } from "../domain/ports.js";

export const systemClock: ClockPort = {
  nowIso: () => new Date().toISOString(),
};
