import { describe, expect, it } from "vitest";
import { runGreeting } from "../src/app/run_greeting.js";
import { normalizeName } from "../src/domain/greeting.js";
import type { ClockPort } from "../src/domain/ports.js";

describe("domain greeting", () => {
  it("normalizes blank names to World", () => {
    expect(normalizeName("   ")).toBe("World");
    expect(normalizeName("  Ada  ")).toBe("Ada");
  });

  it("runs greeting with injected clock", () => {
    const fixedClock: ClockPort = { nowIso: () => "2026-12-25T00:00:00.000Z" };
    expect(runGreeting({ rawName: "Ada", clock: fixedClock })).toBe(
      "Hello, Ada! (2026-12-25T00:00:00.000Z)",
    );
  });
});
