import fs from "node:fs";
import path from "node:path";
import { makeProbeResult, makeTargetResult, makeViolation } from "../kernel/contracts.mjs";

export const manifest = {
  id: "slot_02_docs_and_agents",
  lane: "fast",
  budgetMs: 1000,
  description: "Validate AGENTS.md line cap, CLAUDE.md symlink, markdown links, top-level dirs, and features.json",
  selftestFile: "referee/selftest/test_slot_02_docs_and_agents.test.mjs",
};

const VALID_FEATURE_STATUS = new Set(["pending", "in_progress", "passing", "blocked"]);

function collectMarkdownFiles(dirPath, rootDir, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(full, rootDir, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

function stripInlineCode(line) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < line.length && line[i + tickLen] === "`") tickLen += 1;
      const closeIdx = line.indexOf("`".repeat(tickLen), i + tickLen);
      if (closeIdx !== -1) {
        out += " ".repeat(closeIdx + tickLen - i);
        i = closeIdx + tickLen;
        continue;
      }
      out += "`".repeat(tickLen);
      i += tickLen;
    } else {
      out += line[i];
      i += 1;
    }
  }
  return out;
}

function extractRelativeLinks(content) {
  const links = [];
  const lines = content.split("\n");
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
      } else if (
        fenceMatch[1][0] === fenceChar &&
        fenceMatch[1].length >= fenceLen &&
        trimmed.slice(fenceMatch[1].length).trim() === ""
      ) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;
    const cleanLine = stripInlineCode(line);
    linkRe.lastIndex = 0;
    let m;
    while ((m = linkRe.exec(cleanLine)) !== null) {
      const rawTarget = m[1].trim().split(/\s+/)[0];
      if (
        !rawTarget ||
        rawTarget.startsWith("#") ||
        rawTarget.startsWith("http://") ||
        rawTarget.startsWith("https://") ||
        rawTarget.startsWith("mailto:") ||
        rawTarget.startsWith("file://")
      ) {
        continue;
      }
      const withoutAnchor = rawTarget.split("#")[0].split("?")[0];
      if (withoutAnchor) {
        links.push({ target: withoutAnchor, line: i + 1 });
      }
    }
  }
  return links;
}

export async function probeEnvironment(ctx) {
  const ok = fs.existsSync(path.join(ctx.repoRoot, "AGENTS.md"));
  return makeProbeResult({
    id: manifest.id,
    status: ok ? "ok" : "fail",
    detail: ok ? "AGENTS.md present" : "missing AGENTS.md",
    fixHint: ok ? undefined : "Add AGENTS.md progressive disclosure map at repository root.",
  });
}

export async function run(ctx) {
  const startedAt = performance.now();
  const { repoRoot, archConfig = {} } = ctx;
  const violations = [];
  const agentsMaxLines = archConfig.loc_limits?.agents_max_lines ?? 80;
  const knownDirs = new Set(
    archConfig.known_top_level_dirs || [
      "src", "tests", "spec", "docs", "bin", "referee", "evals", "scripts", ".harness", ".agents", ".git", "node_modules", "dist",
    ],
  );

  // 1. AGENTS.md existence & line cap
  const agentsPath = path.join(repoRoot, "AGENTS.md");
  if (!fs.existsSync(agentsPath)) {
    violations.push(
      makeViolation({
        ruleId: "agents-missing",
        severity: "L0",
        file: "AGENTS.md",
        message: "AGENTS.md is missing at repository root",
        fixHint: "Create a concise AGENTS.md (<= 80 lines).",
      }),
    );
  } else {
    const content = fs.readFileSync(agentsPath, "utf8");
    const lineCount = content.split("\n").length;
    if (lineCount > agentsMaxLines) {
      violations.push(
        makeViolation({
          ruleId: "agents-max-lines",
          severity: "L0",
          file: "AGENTS.md",
          message: `AGENTS.md exceeds line limit (${lineCount} > ${agentsMaxLines})`,
          fixHint: "Move detailed docs into docs/ and keep AGENTS.md as a compact map.",
        }),
      );
    }
  }

  // 2. CLAUDE.md symlink -> AGENTS.md
  const claudePath = path.join(repoRoot, "CLAUDE.md");
  try {
    const stat = fs.lstatSync(claudePath);
    if (!stat.isSymbolicLink() || fs.readlinkSync(claudePath) !== "AGENTS.md") {
      violations.push(
        makeViolation({
          ruleId: "claude-symlink-invalid",
          severity: "L0",
          file: "CLAUDE.md",
          message: "CLAUDE.md must be a relative symlink pointing to AGENTS.md",
          fixHint: "Run: ln -sf AGENTS.md CLAUDE.md",
        }),
      );
    }
  } catch {
    violations.push(
      makeViolation({
        ruleId: "claude-symlink-invalid",
        severity: "L0",
        file: "CLAUDE.md",
        message: "CLAUDE.md symlink is missing",
        fixHint: "Run: ln -sf AGENTS.md CLAUDE.md",
      }),
    );
  }

  // 3. Unknown top-level directories
  for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && !knownDirs.has(entry.name)) {
      violations.push(
        makeViolation({
          ruleId: "unknown-top-level-dir",
          severity: "L0",
          file: entry.name,
          message: `unexpected top-level directory: ${entry.name}`,
          fixHint: "Move files into a standard directory or update known_top_level_dirs in spec/architecture.json.",
        }),
      );
    }
  }

  // 4. Relative markdown links in AGENTS.md and docs/**/*.md
  const realRepoRoot = fs.realpathSync(repoRoot);
  const mdFiles = [];
  if (fs.existsSync(agentsPath)) mdFiles.push("AGENTS.md");
  mdFiles.push(...collectMarkdownFiles(path.join(repoRoot, "docs"), repoRoot).sort());
  for (const rel of mdFiles) {
    const full = path.join(repoRoot, rel);
    const content = fs.readFileSync(full, "utf8");
    for (const { target, line } of extractRelativeLinks(content)) {
      const resolved = path.resolve(path.dirname(full), target);
      let insideRoot = false;
      const exists = fs.existsSync(resolved);
      if (exists) {
        const realTarget = fs.realpathSync(resolved);
        insideRoot = realTarget === realRepoRoot || realTarget.startsWith(`${realRepoRoot}${path.sep}`);
      }
      if (!exists || !insideRoot) {
        violations.push(
          makeViolation({
            ruleId: "broken-markdown-link",
            severity: "L0",
            file: rel,
            line,
            message: !insideRoot && exists
              ? `relative markdown link "${target}" escapes repository root in ${rel}`
              : `broken relative markdown link "${target}" in ${rel}`,
            fixHint: `Fix the path or create the target file referenced at ${rel}:${line}.`,
          }),
        );
      }
    }
  }

  // 5. .harness/features.json schema
  const featuresPath = path.join(repoRoot, ".harness", "features.json");
  if (!fs.existsSync(featuresPath)) {
    violations.push(
      makeViolation({
        ruleId: "missing-features-json",
        severity: "L0",
        file: ".harness/features.json",
        message: "missing .harness/features.json ledger file",
        fixHint: "Restore .harness/features.json with version=1 and features array.",
      }),
    );
  } else {
    let parsed;
    let parseFailed = false;
    try {
      parsed = JSON.parse(fs.readFileSync(featuresPath, "utf8"));
    } catch (err) {
      parseFailed = true;
      violations.push(
        makeViolation({
          ruleId: "invalid-features-json",
          severity: "L0",
          file: ".harness/features.json",
          message: `invalid JSON in .harness/features.json: ${err.message}`,
          fixHint: "Fix JSON syntax in .harness/features.json.",
        }),
      );
    }
    if (!parseFailed) {
      const isObj = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      const validTop = isObj && parsed.version === 1 && Array.isArray(parsed.features);
      const validItems =
        validTop &&
        parsed.features.every(
          (f) =>
            f &&
            typeof f.id === "string" &&
            f.id.length > 0 &&
            typeof f.title === "string" &&
            VALID_FEATURE_STATUS.has(f.status),
        );
      if (!validItems) {
        violations.push(
          makeViolation({
            ruleId: "invalid-features-json",
            severity: "L0",
            file: ".harness/features.json",
            message:
              'invalid .harness/features.json schema (expected version=1 and features with id, title, status in pending|in_progress|passing|blocked)',
            fixHint: "Update .harness/features.json to match the required schema.",
          }),
        );
      }
    }
  }

  const ok = violations.every((v) => v.severity !== "L0");
  const durationMs = Math.round(performance.now() - startedAt);
  const first = violations[0];
  return makeTargetResult({
    id: manifest.id,
    lane: manifest.lane,
    ok,
    durationMs,
    executed: true,
    firstErrorLine: first ? `${first.file || ""}${first.line ? `:${first.line}` : ""} ${first.message}`.trim() : undefined,
    fixHint: first?.fixHint,
    rawOutput: ok
      ? `Checked ${mdFiles.length} markdown files, symlink, top-level dirs, and features.json: 0 violations.`
      : violations.map((v) => `${v.ruleId} ${v.file || ""}:${v.line || 0} ${v.message}`).join("\n"),
    violations,
  });
}
