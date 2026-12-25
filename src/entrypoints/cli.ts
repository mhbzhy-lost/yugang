import { systemClock } from "../adapters/system_clock.js";
import { runGreeting } from "../app/run_greeting.js";

const nameArg = process.argv[2] ?? "World";
process.stdout.write(`${runGreeting({ rawName: nameArg, clock: systemClock })}\n`);
