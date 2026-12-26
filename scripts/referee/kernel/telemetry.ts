/**
 * L1 append-only JSONL telemetry writer and windowed reader.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TelemetryRecord } from "./contracts.ts";

export function appendMetric(metricsPath: string, record: TelemetryRecord): void {
  mkdirSync(dirname(metricsPath), { recursive: true });
  appendFileSync(metricsPath, `${JSON.stringify(record)}\n`, "utf8");
}

export function readMetrics(
  metricsPath: string,
  windowRuns?: number,
): TelemetryRecord[] {
  if (!existsSync(metricsPath)) return [];
  const raw = readFileSync(metricsPath, "utf8");
  const records: TelemetryRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed) as TelemetryRecord);
    } catch {
      continue;
    }
  }
  if (windowRuns !== undefined && windowRuns >= 0) {
    return windowRuns === 0 ? [] : records.slice(-windowRuns);
  }
  return records;
}
