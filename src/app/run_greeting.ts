import { formatGreeting } from "../domain/greeting.js";
import type { ClockPort } from "../domain/ports.js";

export interface RunGreetingInput {
  rawName: string;
  clock: ClockPort;
}

export function runGreeting(input: RunGreetingInput): string {
  return formatGreeting(input.rawName, input.clock);
}
