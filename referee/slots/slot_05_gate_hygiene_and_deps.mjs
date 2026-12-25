import fs from "node:fs";
import path from "node:path";
import { makeProbeResult, makeTargetResult, makeViolation } from "../kernel/contracts.mjs";
import { runAntiCheat } from "../kernel/guard.mjs";
import { stripCommentsAndStrings } from "../kernel/strip_lexer.mjs";

export const manifest = {
  id: "slot_05_gate_hygiene_and_deps",
  lane: "gate",
  budgetMs: 5000,
  description: "Run anti-cheat guard, package/lockfile integrity checks, engines.node check, and dead-export scan",
  selftestFile: "referee/selftest/test_slot_05_gate_hygiene_and_deps.test.mjs",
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

function resolveRelative(repoRoot, fromRel, spec) {
  const raw = path.resolve(path.dirname(path.join(repoRoot, fromRel)), spec);
  const candidates = [raw];
  const ext = path.extname(raw);
  if (ext === ".js") candidates.push(`${raw.slice(0, -3)}.ts`, `${raw.slice(0, -3)}.tsx`, `${raw.slice(0, -3)}.jsx`);
  else if (ext === ".mjs") candidates.push(`${raw.slice(0, -4)}.mts`);
  else if (ext === ".cjs") candidates.push(`${raw.slice(0, -4)}.cts`);
  else if (ext === "") {
    candidates.push(
      `${raw}.ts`,
      `${raw}.mts`,
      `${raw}.js`,
      `${raw}.mjs`,
      path.join(raw, "index.ts"),
      path.join(raw, "index.mts"),
      path.join(raw, "index.js"),
    );
  }
  const repoRootReal = fs.realpathSync(repoRoot);
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      const cReal = fs.realpathSync(c);
      if (!isInsideRepo(repoRootReal, cReal)) return null;
      return path.relative(repoRootReal, cReal).replace(/\\/g, "/");
    }
  }
  return null;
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

function sameMap(a = {}, b = {}) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

function checkPackageHygiene(repoRoot, violations) {
  const pkgPath = path.join(repoRoot, "package.json");
  if (!fs.existsSync(pkgPath)) {
    violations.push(
      makeViolation({
        ruleId: "package-json-missing",
        severity: "L0",
        file: "package.json",
        message: "package.json is missing",
        fixHint: "Ensure package.json exists at repository root.",
      }),
    );
    return;
  }

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch (err) {
    violations.push(
      makeViolation({
        ruleId: "package-json-invalid",
        severity: "L0",
        file: "package.json",
        message: `invalid package.json: ${err.message}`,
        fixHint: "Fix JSON syntax in package.json.",
      }),
    );
    return;
  }

  const nodeRange = String(pkg.engines?.node || "");
  const majorMatch = nodeRange.match(/(\d+)/);
  if (!majorMatch || Number(majorMatch[1]) < 22) {
    violations.push(
      makeViolation({
        ruleId: "engines-node-invalid",
        severity: "L0",
        file: "package.json",
        message: `engines.node must require >=22 (got "${nodeRange}")`,
        fixHint: 'Set "engines": { "node": ">=22.0.0" } in package.json.',
      }),
    );
  }

  const FORBIDDEN_LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];
  if (pkg.scripts && typeof pkg.scripts === "object") {
    for (const hook of FORBIDDEN_LIFECYCLE_SCRIPTS) {
      if (Object.prototype.hasOwnProperty.call(pkg.scripts, hook) && pkg.scripts[hook] !== undefined) {
        violations.push(
          makeViolation({
            ruleId: "package-lifecycle-script-forbidden",
            severity: "L0",
            file: "package.json",
            message: `forbidden npm lifecycle script "${hook}" found in package.json`,
            fixHint: `Remove scripts["${hook}"] from package.json; CI installs with --ignore-scripts.`,
          }),
        );
      }
    }
  }

  const verifyFast = pkg.scripts?.["verify:fast"];
  const verifyGate = pkg.scripts?.["verify:gate"];
  if (typeof verifyFast !== "string" || verifyFast.trim() !== "./bin/verify-fast") {
    violations.push(
      makeViolation({
        ruleId: "package-script-tampered",
        severity: "L0",
        file: "package.json",
        message: 'scripts["verify:fast"] must equal "./bin/verify-fast"',
        fixHint: 'Restore "verify:fast": "./bin/verify-fast" in package.json.',
      }),
    );
  }
  if (typeof verifyGate !== "string" || verifyGate.trim() !== "./bin/verify-gate") {
    violations.push(
      makeViolation({
        ruleId: "package-script-tampered",
        severity: "L0",
        file: "package.json",
        message: 'scripts["verify:gate"] must equal "./bin/verify-gate"',
        fixHint: 'Restore "verify:gate": "./bin/verify-gate" in package.json.',
      }),
    );
  }

  const lockPath = path.join(repoRoot, "package-lock.json");
  if (!fs.existsSync(lockPath)) {
    violations.push(
      makeViolation({
        ruleId: "package-lock-missing",
        severity: "L0",
        file: "package-lock.json",
        message: "package-lock.json is missing",
        fixHint: "Run `npm install` to generate package-lock.json.",
      }),
    );
    return;
  }

  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const rootPkg = lock.packages?.[""] || {};
    if (
      !sameMap(pkg.dependencies || {}, rootPkg.dependencies || {}) ||
      !sameMap(pkg.devDependencies || {}, rootPkg.devDependencies || {})
    ) {
      violations.push(
        makeViolation({
          ruleId: "package-lock-out-of-sync",
          severity: "L0",
          file: "package-lock.json",
          message: "package-lock.json dependencies do not match package.json",
          fixHint: "Run `npm install` to synchronize package-lock.json.",
        }),
      );
    }
  } catch (err) {
    violations.push(
      makeViolation({
        ruleId: "package-lock-invalid",
        severity: "L0",
        file: "package-lock.json",
        message: `invalid package-lock.json: ${err.message}`,
        fixHint: "Regenerate package-lock.json with `npm install`.",
      }),
    );
  }
}

function scanDeadExports(repoRoot, archConfig, violations) {
  const severity = archConfig.dead_export_severity === "L0" ? "L0" : "L1";
  const srcFiles = walkFiles(path.join(repoRoot, "src"), repoRoot, [], violations).sort();
  const testFiles = walkFiles(path.join(repoRoot, "tests"), repoRoot, [], violations).sort();
  const allFiles = [...srcFiles, ...testFiles];

  const exportsByFile = new Map();
  const consumedAll = new Set();
  const consumedNames = new Map();

  const markConsumed = (target, name) => {
    if (!consumedNames.has(target)) consumedNames.set(target, new Set());
    consumedNames.get(target).add(name);
  };

  for (const rel of allFiles) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    const stripped = stripCommentsAndStrings(raw);
    const noComments = stripCommentsPreserveStrings(raw);

    if (rel.startsWith("src/")) {
      const names = new Set();
      const declRe =
        /\bexport\s+(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/g;
      let m;
      while ((m = declRe.exec(stripped)) !== null) {
        names.add(m[1]);
      }
      const localRe = /\bexport\s+(?:type\s+)?\{([^}]+)\}\s*(?!from\b)/g;
      while ((m = localRe.exec(stripped)) !== null) {
        for (const part of m[1].split(",")) {
          const cleaned = part.replace(/^\s*type\s+/, "").trim();
          if (!cleaned) continue;
          const exported = cleaned.split(/\s+as\s+/).pop().trim();
          if (exported) names.add(exported);
        }
      }
      exportsByFile.set(rel, [...names]);
    }

    // Named imports/re-exports (including default + named: import Def, { a } from)
    const namedRe =
      /\b(?:import|export)\s+(?:type\s+)?(?:[A-Za-z0-9_$]+\s*,\s*)?\{([^}]+)\}\s+from\s+["'](\.[^"']+)["']/g;
    let m;
    while ((m = namedRe.exec(noComments)) !== null) {
      const target = resolveRelative(repoRoot, rel, m[2]);
      if (!target) continue;
      for (const part of m[1].split(",")) {
        const cleaned = part.replace(/^\s*type\s+/, "").trim();
        if (!cleaned) continue;
        const orig = cleaned.split(/\s+as\s+/)[0].trim();
        if (orig) markConsumed(target, orig);
      }
    }

    // Wildcard import/re-export (including default + namespace) and dynamic import
    const starRe =
      /\b(?:import|export)\s+(?:type\s+)?(?:[A-Za-z0-9_$]+\s*,\s*)?\*(?:\s+as\s+[A-Za-z0-9_$]+)?\s+from\s+["'](\.[^"']+)["']/g;
    while ((m = starRe.exec(noComments)) !== null) {
      const target = resolveRelative(repoRoot, rel, m[1]);
      if (target) consumedAll.add(target);
    }
    const dynRe = /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
    while ((m = dynRe.exec(noComments)) !== null) {
      const target = resolveRelative(repoRoot, rel, m[1]);
      if (target) consumedAll.add(target);
    }
  }

  for (const [rel, names] of exportsByFile.entries()) {
    if (rel.startsWith("src/entrypoints/")) continue;
    if (consumedAll.has(rel)) continue;
    const used = consumedNames.get(rel) || new Set();
    for (const name of names) {
      if (!used.has(name)) {
        violations.push(
          makeViolation({
            ruleId: "dead-export",
            severity,
            file: rel,
            message: `export "${name}" in ${rel} is not imported anywhere in src/ or tests/`,
            fixHint: `Remove unused export "${name}" or consume it from app/adapters/entrypoints/tests.`,
          }),
        );
      }
    }
  }
}

export async function probeEnvironment(ctx) {
  const pkgOk = fs.existsSync(path.join(ctx.repoRoot, "package.json"));
  return makeProbeResult({
    id: manifest.id,
    status: pkgOk ? "ok" : "fail",
    detail: pkgOk ? "package.json present" : "missing package.json",
    fixHint: pkgOk ? undefined : "Ensure package.json exists at repository root.",
  });
}

export async function run(ctx) {
  const startedAt = performance.now();
  const { repoRoot, archConfig = {}, env = {} } = ctx;
  const violations = [];

  const guardRes = await runAntiCheat({
    repoRoot,
    archConfig,
    env,
    baseRef: ctx.baseRef,
    bootstrapBaseline: Boolean(ctx.bootstrapBaseline),
  });
  violations.push(...guardRes.violations);

  checkPackageHygiene(repoRoot, violations);
  scanDeadExports(repoRoot, archConfig, violations);

  const l0Count = violations.filter((v) => v.severity === "L0").length;
  const ok = l0Count === 0;
  const firstL0 = violations.find((v) => v.severity === "L0") || violations[0];
  return makeTargetResult({
    id: manifest.id,
    lane: manifest.lane,
    ok,
    durationMs: Math.round(performance.now() - startedAt),
    executed: true,
    firstErrorLine: ok ? undefined : firstL0?.message,
    fixHint: ok ? undefined : firstL0?.fixHint,
    rawOutput:
      violations.length === 0
        ? "Anti-cheat, package hygiene, and dead-export checks passed."
        : violations.map((v) => `[${v.severity}] ${v.ruleId} ${v.file || ""}: ${v.message}`).join("\n"),
    violations,
    meta: { overrideActive: guardRes.overrideActive },
  });
}
