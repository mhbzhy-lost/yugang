import fs from "node:fs";
import path from "node:path";
import { makeProbeResult, makeTargetResult, makeViolation } from "../kernel/contracts.mjs";
import { stripCommentsAndStrings } from "../kernel/strip_lexer.mjs";

export const manifest = {
  id: "slot_01_layer_and_imports",
  lane: "fast",
  budgetMs: 1500,
  description: "Enforce layer DAG, domain purity, cycle-freedom, LOC caps, and forbidden directives",
  selftestFile: "referee/selftest/test_slot_01_layer_and_imports.test.mjs",
};

const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function isInsideRepo(repoRootReal, candidateReal) {
  const rel = path.relative(repoRootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function walkFiles(dirPath, rootDir, out = [], violations = null, visitedRealPaths = new Set(), rootReal = null) {
  if (!fs.existsSync(dirPath)) return out;
  const repoReal = rootReal || fs.realpathSync(rootDir);
  let dirReal;
  try {
    dirReal = fs.realpathSync(dirPath);
  } catch {
    return out;
  }
  if (!isInsideRepo(repoReal, dirReal)) {
    if (violations) {
      violations.push(
        makeViolation({
          ruleId: "symlink-escapes-repo",
          severity: "L0",
          file: path.relative(rootDir, dirPath).replace(/\\/g, "/"),
          message: `directory symlink escapes repository root: ${path.relative(rootDir, dirPath).replace(/\\/g, "/")}`,
          fixHint: "Remove the symlink or point it inside the repository root.",
        }),
      );
    }
    return out;
  }
  if (visitedRealPaths.has(dirReal)) return out;
  visitedRealPaths.add(dirReal);

  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dirPath, entry.name);
    const rel = path.relative(rootDir, full).replace(/\\/g, "/");
    if (entry.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = fs.realpathSync(full);
      } catch {
        if (violations) {
          violations.push(
            makeViolation({
              ruleId: "symlink-escapes-repo",
              severity: "L0",
              file: rel,
              message: `broken symlink cannot be verified inside repository root: ${rel}`,
              fixHint: "Remove the broken symlink.",
            }),
          );
        }
        continue;
      }
      if (!isInsideRepo(repoReal, targetReal)) {
        if (violations) {
          violations.push(
            makeViolation({
              ruleId: "symlink-escapes-repo",
              severity: "L0",
              file: rel,
              message: `symlink escapes repository root: ${rel}`,
              fixHint: "Remove the symlink or point it inside the repository root.",
            }),
          );
        }
        continue;
      }
      const st = fs.statSync(targetReal);
      if (st.isDirectory()) {
        walkFiles(full, rootDir, out, violations, visitedRealPaths, repoReal);
      } else if (st.isFile() && SOURCE_EXTS.has(path.extname(entry.name))) {
        out.push(rel);
      }
    } else if (entry.isDirectory()) {
      walkFiles(full, rootDir, out, violations, visitedRealPaths, repoReal);
    } else if (entry.isFile() && SOURCE_EXTS.has(path.extname(entry.name))) {
      out.push(rel);
    }
  }
  return out;
}

function getLayer(relPath, order) {
  const parts = relPath.split("/");
  if (parts[0] !== "src" || parts.length < 3) return null;
  return order.includes(parts[1]) ? parts[1] : null;
}

function stripCommentsPreserveStrings(source) {
  const n = source.length;
  const out = new Array(n);
  let i = 0;
  let mode = "code";
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (mode === "line") {
      out[i] = ch === "\n" ? "\n" : " ";
      if (ch === "\n") mode = "code";
      i += 1;
    } else if (mode === "block") {
      out[i] = ch === "\n" ? "\n" : " ";
      if (ch === "*" && next === "/") {
        out[i + 1] = " ";
        i += 2;
        mode = "code";
      } else {
        i += 1;
      }
    } else if (mode === "single" || mode === "double" || mode === "template") {
      const q = mode === "single" ? "'" : mode === "double" ? '"' : "`";
      out[i] = ch;
      if (ch === "\\" && i + 1 < n) {
        out[i + 1] = source[i + 1];
        i += 2;
      } else {
        if (ch === q) mode = "code";
        i += 1;
      }
    } else if (ch === "/" && next === "/") {
      out[i] = " ";
      out[i + 1] = " ";
      mode = "line";
      i += 2;
    } else if (ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      mode = "block";
      i += 2;
    } else if (ch === "'") {
      out[i] = ch;
      mode = "single";
      i += 1;
    } else if (ch === '"') {
      out[i] = ch;
      mode = "double";
      i += 1;
    } else if (ch === "`") {
      out[i] = ch;
      mode = "template";
      i += 1;
    } else {
      out[i] = ch;
      i += 1;
    }
  }
  return out.join("");
}

function extractImportSpecifiers(rawContent) {
  const clean = stripCommentsPreserveStrings(rawContent);
  const specs = [];
  const patterns = [
    /\bimport\s+["']([^"']+)["']/g,
    /\b(?:import|export)\s+(?:type\s+)?(?:\*\s*(?:as\s+[A-Za-z0-9_$]+\s*)?|\{[^}]*\}|[A-Za-z0-9_$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[A-Za-z0-9_$]+))?)\s+from\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  const seen = new Set();
  for (const pat of patterns) {
    let m;
    while ((m = pat.exec(clean)) !== null) {
      const spec = m[1];
      const line = clean.slice(0, m.index).split("\n").length;
      const key = `${line}:${spec}`;
      if (!seen.has(key)) {
        seen.add(key);
        specs.push({ spec, line });
      }
    }
  }
  return specs;
}

function resolveRelativeImport(repoRoot, fromRel, spec) {
  const fromDir = path.dirname(path.join(repoRoot, fromRel));
  const rawTarget = path.resolve(fromDir, spec);
  const candidates = [rawTarget];

  const ext = path.extname(rawTarget);
  if (ext === ".js") {
    const stem = rawTarget.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (ext === ".mjs") {
    candidates.push(`${rawTarget.slice(0, -4)}.mts`);
  } else if (ext === ".cjs") {
    candidates.push(`${rawTarget.slice(0, -4)}.cts`);
  } else if (ext === "") {
    candidates.push(
      `${rawTarget}.ts`,
      `${rawTarget}.mts`,
      `${rawTarget}.js`,
      `${rawTarget}.mjs`,
      path.join(rawTarget, "index.ts"),
      path.join(rawTarget, "index.mts"),
      path.join(rawTarget, "index.js"),
    );
  }

  const repoRootReal = fs.realpathSync(repoRoot);
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      const candReal = fs.realpathSync(cand);
      const realRel = path.relative(repoRootReal, candReal).replace(/\\/g, "/");
      if (!isInsideRepo(repoRootReal, candReal)) {
        return realRel.startsWith("..") ? realRel : `../${realRel}`;
      }
      return realRel;
    }
  }
  return null;
}

function findCycles(graph) {
  const cycles = [];
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  const seen = new Set();

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    const deps = graph.get(node) || [];
    for (const dep of deps) {
      const st = state.get(dep) || 0;
      if (st === 0) {
        dfs(dep);
      } else if (st === 1) {
        const idx = stack.indexOf(dep);
        if (idx !== -1) {
          const cycle = [...stack.slice(idx), dep];
          const key = cycle.join("->");
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push(cycle);
          }
        }
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of [...graph.keys()].sort()) {
    if ((state.get(node) || 0) === 0) dfs(node);
  }
  return cycles;
}

export async function probeEnvironment(ctx) {
  const srcDir = path.join(ctx.repoRoot, "src");
  const ok = fs.existsSync(srcDir);
  return makeProbeResult({
    id: manifest.id,
    status: ok ? "ok" : "fail",
    detail: ok ? "src/ directory present" : "missing src/ directory",
    fixHint: ok ? undefined : "Create src/ with layered subdirectories.",
  });
}

export async function run(ctx) {
  const startedAt = performance.now();
  const { repoRoot, archConfig = {} } = ctx;
  const violations = [];
  const order = archConfig.layers?.order || ["domain", "app", "adapters", "entrypoints"];
  const allowedImports = archConfig.layers?.allowed_imports || {
    domain: [],
    app: ["domain"],
    adapters: ["domain", "app"],
    entrypoints: ["domain", "app", "adapters"],
  };
  const domainForbiddenGlobals = archConfig.domain_forbidden_globals || [
    "\\bprocess\\b",
    "\\bDate\\b",
    "\\bMath\\.random\\b",
    "\\bfetch\\s*\\(",
    "\\bperformance\\b",
    "\\bimport\\s*\\(",
  ];
  const forbiddenDirectives = archConfig.forbidden_directives || [
    "@ts-nocheck",
    "@ts-ignore",
    "@ts-expect-error",
    "biome-ignore",
  ];
  const locLimits = archConfig.loc_limits || { domain: 300, app: 400, adapters: 250, entrypoints: 200 };

  const srcFiles = walkFiles(path.join(repoRoot, "src"), repoRoot, [], violations).sort();
  const testFiles = walkFiles(path.join(repoRoot, "tests"), repoRoot, [], violations).sort();
  const graph = new Map();

  for (const rel of srcFiles) {
    const full = path.join(repoRoot, rel);
    const content = fs.readFileSync(full, "utf8");
    const lines = content.split("\n");
    const layer = getLayer(rel, order);

    // 0. Enforce known source layer for all files under src/
    if (!layer) {
      violations.push(
        makeViolation({
          ruleId: "unknown-source-layer",
          severity: "L0",
          file: rel,
          message: `source file "${rel}" is not inside a declared layer (${order.join(", ")})`,
          fixHint: `Move ${rel} under one of src/{${order.join(",")}}/.`,
        }),
      );
    }

    // 1. LOC limit
    if (layer && typeof locLimits[layer] === "number" && lines.length > locLimits[layer]) {
      violations.push(
        makeViolation({
          ruleId: "loc-limit-exceeded",
          severity: "L0",
          file: rel,
          message: `layer "${layer}" file exceeds LOC limit (${lines.length} > ${locLimits[layer]})`,
          fixHint: `Split ${rel} into smaller cohesive modules.`,
        }),
      );
    }

    // 2. Forbidden suppression directives
    for (let i = 0; i < lines.length; i += 1) {
      for (const dir of forbiddenDirectives) {
        if (lines[i].includes(dir)) {
          violations.push(
            makeViolation({
              ruleId: "forbidden-directive",
              severity: "L0",
              file: rel,
              line: i + 1,
              message: `forbidden directive "${dir}" found in ${rel}`,
              fixHint: `Remove "${dir}" and fix the underlying type or lint issue.`,
            }),
          );
        }
      }
    }

    // 3. Domain forbidden globals
    if (layer === "domain") {
      const stripped = stripCommentsAndStrings(content);
      const strippedLines = stripped.split("\n");
      for (let i = 0; i < strippedLines.length; i += 1) {
        for (const pat of domainForbiddenGlobals) {
          if (new RegExp(pat).test(strippedLines[i])) {
            violations.push(
              makeViolation({
                ruleId: "domain-forbidden-global",
                severity: "L0",
                file: rel,
                line: i + 1,
                message: `forbidden non-deterministic global matching /${pat}/ in domain layer`,
                fixHint: "Inject side effects and clocks through domain ports instead.",
              }),
            );
          }
        }
      }
    }

    // 4. Imports & layer DAG
    const edges = [];
    const specs = extractImportSpecifiers(content);
    for (const { spec, line } of specs) {
      if (spec.startsWith(".")) {
        const resolved = resolveRelativeImport(repoRoot, rel, spec);
        if (!resolved) {
          violations.push(
            makeViolation({
              ruleId: "unresolved-relative-import",
              severity: "L0",
              file: rel,
              line,
              message: `unresolved relative import "${spec}" in ${rel}`,
              fixHint: "Fix the relative path or ensure the target file exists.",
            }),
          );
          continue;
        }
        if (resolved.startsWith("..")) {
          violations.push(
            makeViolation({
              ruleId: "symlink-escapes-repo",
              severity: "L0",
              file: rel,
              line,
              message: `relative import "${spec}" resolves outside repository root (${resolved})`,
              fixHint: "Do not import files or symlinks pointing outside the repository root.",
            }),
          );
          continue;
        }
        if (!resolved.startsWith("src/")) {
          violations.push(
            makeViolation({
              ruleId: "layer-import-violation",
              severity: "L0",
              file: rel,
              line,
              message: `relative import "${spec}" escapes src/ boundary (${resolved})`,
              fixHint: "Do not import files outside src/ from source modules.",
            }),
          );
          continue;
        }
        edges.push(resolved);
        const targetLayer = getLayer(resolved, order);
        if (layer && targetLayer && layer !== targetLayer) {
          const allowed = allowedImports[layer] || [];
          if (!allowed.includes(targetLayer)) {
            violations.push(
              makeViolation({
                ruleId: "layer-import-violation",
                severity: "L0",
                file: rel,
                line,
                message: `layer "${layer}" cannot import from "${targetLayer}" (${spec})`,
                fixHint: `Move shared contract to an allowed layer (${allowed.join(", ") || "none"}).`,
              }),
            );
          }
        } else if (layer === "domain" && !resolved.startsWith("src/domain/")) {
          violations.push(
            makeViolation({
              ruleId: "domain-external-import",
              severity: "L0",
              file: rel,
              line,
              message: `domain file cannot import outside src/domain/: ${spec}`,
              fixHint: "Keep domain modules pure and self-contained inside src/domain/.",
            }),
          );
        } else if (!targetLayer) {
          violations.push(
            makeViolation({
              ruleId: "unknown-source-layer",
              severity: "L0",
              file: rel,
              line,
              message: `import target "${resolved}" is not inside a declared layer`,
              fixHint: `Move ${resolved} under one of src/{${order.join(",")}}/.`,
            }),
          );
        }
      } else if (layer === "domain") {
        violations.push(
          makeViolation({
            ruleId: "domain-external-import",
            severity: "L0",
            file: rel,
            line,
            message: `domain file cannot import external or node module "${spec}"`,
            fixHint: "Move external I/O into src/adapters/ and depend on a domain port.",
          }),
        );
      }
    }
    graph.set(rel, edges);
  }

  // 5. Forbidden directives in tests/**
  for (const rel of testFiles) {
    const lines = fs.readFileSync(path.join(repoRoot, rel), "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      for (const dir of forbiddenDirectives) {
        if (lines[i].includes(dir)) {
          violations.push(
            makeViolation({
              ruleId: "forbidden-directive",
              severity: "L0",
              file: rel,
              line: i + 1,
              message: `forbidden directive "${dir}" found in ${rel}`,
              fixHint: `Remove "${dir}" and fix the underlying type or lint issue.`,
            }),
          );
        }
      }
    }
  }

  // 6. Cycles
  for (const cycle of findCycles(graph)) {
    violations.push(
      makeViolation({
        ruleId: "circular-dependency",
        severity: "L0",
        file: cycle[0],
        message: `circular dependency detected: ${cycle.join(" -> ")}`,
        fixHint: "Break the cycle by extracting shared types or inverting the dependency.",
      }),
    );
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
      ? `Checked ${srcFiles.length} src files and ${testFiles.length} test files: 0 violations.`
      : violations.map((v) => `${v.ruleId} ${v.file || ""}:${v.line || 0} ${v.message}`).join("\n"),
    violations,
  });
}
