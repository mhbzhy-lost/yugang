import fs from "node:fs";
import path from "node:path";

function metricsFilePath(repoRoot) {
  return path.join(repoRoot, ".harness", "metrics.jsonl");
}

export function appendMetric(repoRoot, record) {
  const filePath = metricsFilePath(repoRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const entry = {
    ts: new Date().toISOString(),
    ...record,
  };
  fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  return filePath;
}

export function readMetrics(repoRoot) {
  const filePath = metricsFilePath(repoRoot);
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const out = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Ignore malformed line in telemetry log.
    }
  }
  return out;
}
