import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { validateSlotManifest } from "./kernel/contracts.mjs";
import { verifyKernelLock, verifyKernelLockAgainstText, writeKernelLock } from "./kernel/kernel_lock.mjs";
import { stripCommentsAndStrings } from "./kernel/strip_lexer.mjs";
import { appendMetric } from "./kernel/telemetry.mjs";

const FORBIDDEN_KERNEL_LITERALS = ["sample-node-app", "greeting", "smoke_vectors"];
const MAX_KERNEL_EFF_LOC = 260;
const MAX_KERNEL_LINE_LEN = 120;
const VALID_MODES = new Set(["chassis", "spawned", "fast-meta"]);
const DEFAULT_CI_VARS = ["CI", "GITHUB_ACTIONS"];

function isCiEnvironment(env) {
  return DEFAULT_CI_VARS.some((k) => {
    const val = String(env?.[k] ?? "").trim();
    return val !== "" && val.toLowerCase() !== "false";
  });
}

function isInsideDir(child, parent) {
  const realChild = fs.existsSync(child) ? fs.realpathSync(child) : path.resolve(child);
  const realParent = fs.existsSync(parent) ? fs.realpathSync(parent) : path.resolve(parent);
  const rel = path.relative(realParent, realChild);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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

function validateRefName(raw) {
  const ref = typeof raw === "string" ? raw.trim() : "";
  if (!ref || /^(HEAD|@)/.test(ref) || ref.includes("..") || /[~^:\s]/.test(ref)) return null;
  return ref;
}

function checkGate1KernelPurity(repoRoot) {
  const kernelDir = path.join(repoRoot, "referee", "kernel");
  if (!fs.existsSync(kernelDir)) {
    return { id: "gate_1_kernel_purity", ok: false, detail: "missing referee/kernel directory" };
  }
  const issues = [];
  for (const entry of fs.readdirSync(kernelDir, { withFileTypes: true })) {
    const full = path.join(kernelDir, entry.name);
    if (!entry.isFile() || !entry.name.endsWith(".mjs")) {
      issues.push(`non-.mjs entry in referee/kernel/: ${entry.name}`);
      continue;
    }
    const content = fs.readFileSync(full, "utf8");
    const lines = content.split("\n");
    const effLoc = lines.filter((l) => l.trim().length > 0 && !l.trim().startsWith("//")).length;
    if (effLoc > MAX_KERNEL_EFF_LOC) {
      issues.push(`${entry.name}: effective LOC ${effLoc} > ${MAX_KERNEL_EFF_LOC}`);
    }
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].length > MAX_KERNEL_LINE_LEN) {
        issues.push(`${entry.name}:${i + 1}: line length ${lines[i].length} > ${MAX_KERNEL_LINE_LEN}`);
        break;
      }
    }
    const noComments = stripCommentsPreserveStrings(content);
    const fullyStripped = stripCommentsAndStrings(content);
    const importPatterns = [
      /\b(?:import|export)\s+(?:type\s+)?(?:[^;'"`]*?\s+from\s+)?["']([^"']+)["']/g,
      /\b(?:import|export)\s+(?:type\s+)?(?:[^;]*?\s+from\s+)["']([^"']+)["']/g,
      /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    ];
    const seenSpecs = new Set();
    for (const pat of importPatterns) {
      let m;
      while ((m = pat.exec(noComments)) !== null) {
        const spec = m[1];
        if (seenSpecs.has(spec)) continue;
        seenSpecs.add(spec);
        if (!spec.startsWith("node:") && !(spec.startsWith("./") && spec.endsWith(".mjs"))) {
          issues.push(`${entry.name}: forbidden import "${spec}"`);
        }
      }
    }
    if (/\bcreateRequire\s*\(/.test(fullyStripped)) {
      issues.push(`${entry.name}: forbidden createRequire call`);
    }
    if (/\bimport\s*\(\s*(?!["']node:|["']\.\/)/.test(fullyStripped)) {
      const dynExpr = fullyStripped.match(/\bimport\s*\(/);
      if (dynExpr && !noComments.match(/\bimport\s*\(\s*["'](?:node:|\.\/)/)) {
        issues.push(`${entry.name}: forbidden dynamic import()`);
      }
    }
    for (const lit of FORBIDDEN_KERNEL_LITERALS) {
      if (content.includes(lit)) {
        issues.push(`${entry.name}: forbidden business literal "${lit}"`);
      }
    }
  }
  return {
    id: "gate_1_kernel_purity",
    ok: issues.length === 0,
    detail: issues.length === 0 ? "kernel pure" : issues.join("; "),
  };
}

async function checkGate2SlotProtocol(repoRoot) {
  const refereeHome = path.resolve(import.meta.dirname, "..");
  const trustedRoot = path.resolve(repoRoot) === refereeHome ? repoRoot : refereeHome;
  const indexPath = path.join(trustedRoot, "referee", "slots", "index.mjs");
  if (!fs.existsSync(indexPath)) {
    return { id: "gate_2_slot_protocol", ok: false, detail: "missing referee/slots/index.mjs" };
  }
  let arch = {};
  const archPath = path.join(repoRoot, "spec", "architecture.json");
  if (fs.existsSync(archPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(archPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { id: "gate_2_slot_protocol", ok: false, detail: "spec/architecture.json must be a JSON object" };
      }
      arch = parsed;
    } catch (err) {
      return { id: "gate_2_slot_protocol", ok: false, detail: `invalid spec/architecture.json: ${err.message}` };
    }
  }
  let mod;
  try {
    mod = await import(`${pathToFileURL(indexPath).href}?t=${Date.now()}`);
  } catch (err) {
    return {
      id: "gate_2_slot_protocol",
      ok: false,
      detail: `failed to import referee/slots/index.mjs: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const slots = Array.isArray(mod.ALL_SLOTS) ? mod.ALL_SLOTS : [];
  if (slots.length === 0) {
    return { id: "gate_2_slot_protocol", ok: false, detail: "no slots registered in ALL_SLOTS" };
  }

  const selftestDirExists = fs.existsSync(path.join(trustedRoot, "referee", "selftest"));
  const issues = [];
  let fastCount = 0;
  let gateCount = 0;
  let fastBudgetSum = 0;

  for (const slot of slots) {
    const errs = validateSlotManifest(slot.manifest);
    for (const e of errs) issues.push(e);
    if (typeof slot.probeEnvironment !== "function") issues.push(`${slot.manifest?.id}: missing probeEnvironment`);
    if (typeof slot.run !== "function") issues.push(`${slot.manifest?.id}: missing run`);
    if (slot.manifest?.lane === "fast") {
      fastCount += 1;
      fastBudgetSum += Number(slot.manifest.budgetMs || 0);
    } else if (slot.manifest?.lane === "gate") {
      gateCount += 1;
    }
    if (selftestDirExists && slot.manifest?.selftestFile) {
      if (!fs.existsSync(path.join(trustedRoot, slot.manifest.selftestFile))) {
        issues.push(`${slot.manifest.id}: missing selftestFile ${slot.manifest.selftestFile}`);
      }
    }
  }

  const fastCap = Number(arch.slot_caps?.fast ?? 6);
  const gateCap = Number(arch.slot_caps?.gate ?? 6);
  const fastMaxMs = Number(arch.slo?.verify_fast_max_ms ?? 10000);
  if (fastCount > fastCap) issues.push(`fast slots (${fastCount}) exceed cap (${fastCap})`);
  if (gateCount > gateCap) issues.push(`gate slots (${gateCount}) exceed cap (${gateCap})`);
  if (fastBudgetSum > fastMaxMs) {
    issues.push(`fast slot budgetMs sum (${fastBudgetSum}) exceeds verify_fast_max_ms (${fastMaxMs})`);
  }

  return {
    id: "gate_2_slot_protocol",
    ok: issues.length === 0,
    detail: issues.length === 0 ? `slots=${slots.length} fastBudget=${fastBudgetSum}ms` : issues.join("; "),
  };
}

function resolveBaseLockText(repoRoot, baseRef) {
  const validRef = validateRefName(baseRef);
  if (!validRef) return { error: `invalid baseRef: ${String(baseRef)}`, lockText: null };
  let mergeBase;
  try {
    const baseCommit = execFileSync(
      "git",
      ["rev-parse", "--verify", "--end-of-options", `${validRef}^{commit}`],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    const headCommit = execFileSync(
      "git",
      ["rev-parse", "--verify", "HEAD^{commit}"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    mergeBase = execFileSync(
      "git",
      ["merge-base", baseCommit, headCommit],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  } catch (err) {
    return { error: `failed to resolve merge-base for ${validRef}: ${err.message}`, lockText: null };
  }
  try {
    const lockText = execFileSync("git", ["show", `${mergeBase}:spec/kernel.lock`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { error: null, lockText, mergeBase };
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || "");
    if (stderr.includes("does not exist in") || stderr.includes("exists on disk, but not in")) {
      return { error: null, lockText: null, mergeBase };
    }
    return {
      error: `failed to read spec/kernel.lock at ${mergeBase}: ${stderr.trim() || "git show failed"}`,
      lockText: null,
    };
  }
}

function checkGate3KernelLock(repoRoot, relock, env, baseRef) {
  const inCi = isCiEnvironment(env);
  if (relock) {
    if (inCi) {
      return {
        id: "gate_3_kernel_lock",
        ok: false,
        detail: "--relock is forbidden in CI",
      };
    }
    if (env.NODE_REFEREE_ALLOW_KERNEL_EDIT !== "1") {
      return {
        id: "gate_3_kernel_lock",
        ok: false,
        detail: "--relock requires NODE_REFEREE_ALLOW_KERNEL_EDIT=1",
      };
    }
    const hashes = writeKernelLock(repoRoot);
    appendMetric(repoRoot, {
      command: "verify-harness",
      action: "relock",
      overrideActive: true,
      filesCount: Object.keys(hashes).length,
    });
    return {
      id: "gate_3_kernel_lock",
      ok: true,
      detail: `relocked ${Object.keys(hashes).length} kernel files`,
    };
  }

  const kernelOverrideActive =
    !inCi &&
    env.NODE_REFEREE_ALLOW_PROTECTED_EDIT === "1" &&
    env.NODE_REFEREE_ALLOW_KERNEL_EDIT === "1";
  const hasBaseRef = baseRef !== undefined && baseRef !== null && String(baseRef).trim() !== "";
  if (hasBaseRef && !kernelOverrideActive) {
    const baseLock = resolveBaseLockText(repoRoot, baseRef);
    if (baseLock.error) {
      return { id: "gate_3_kernel_lock", ok: false, detail: baseLock.error };
    }
    if (baseLock.lockText !== null) {
      const res = verifyKernelLockAgainstText(repoRoot, baseLock.lockText);
      return {
        id: "gate_3_kernel_lock",
        ok: res.ok,
        detail: res.ok ? `kernel.lock verified against ${baseLock.mergeBase}` : res.mismatches.join("; "),
      };
    }
  }

  const res = verifyKernelLock(repoRoot);
  return {
    id: "gate_3_kernel_lock",
    ok: res.ok,
    detail: res.ok ? "kernel.lock verified" : res.mismatches.join("; "),
  };
}

function parseTapCounts(tapText) {
  const get = (key) => {
    const m = tapText.match(new RegExp(`^# ${key} (\\d+)`, "m"));
    return m ? Number(m[1]) : 0;
  };
  return {
    tests: get("tests"),
    pass: get("pass"),
    fail: get("fail"),
    skipped: get("skipped"),
    todo: get("todo"),
  };
}

function checkGate4Selftest(repoRoot, env) {
  if (env.NODE_REFEREE_IN_SELFTEST === "1") {
    return {
      gate: { id: "gate_4_selftest", ok: true, detail: "skipped recursive selftest inside selftest" },
      counts: { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 },
    };
  }
  const refereeHome = path.resolve(import.meta.dirname, "..");
  const trustedRoot = path.resolve(repoRoot) === refereeHome ? repoRoot : refereeHome;
  const selftestDir = path.join(trustedRoot, "referee", "selftest");
  if (!fs.existsSync(selftestDir)) {
    return {
      gate: { id: "gate_4_selftest", ok: false, detail: "missing referee/selftest directory" },
      counts: { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 },
    };
  }
  const files = fs.readdirSync(selftestDir).filter((f) => f.endsWith(".test.mjs")).sort();
  if (files.length === 0) {
    return {
      gate: { id: "gate_4_selftest", ok: false, detail: "no selftest files found" },
      counts: { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 },
    };
  }
  const absFiles = files.map((f) => path.join(selftestDir, f));
  const childEnv = { ...env };
  delete childEnv.NODE_REFEREE_ALLOW_PROTECTED_EDIT;
  delete childEnv.NODE_REFEREE_ALLOW_KERNEL_EDIT;
  childEnv.NODE_REFEREE_IN_SELFTEST = "1";
  let output = "";
  let exitCode = 0;
  try {
    output = execFileSync(process.execPath, ["--test", "--test-reporter=tap", ...absFiles], {
      cwd: trustedRoot,
      encoding: "utf8",
      env: childEnv,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    exitCode = err.status || 1;
    output = `${err.stdout || ""}\n${err.stderr || ""}`;
  }
  const counts = parseTapCounts(output);
  const ok = exitCode === 0 && counts.fail === 0 && counts.skipped === 0 && counts.todo === 0 && counts.pass > 0;
  return {
    gate: {
      id: "gate_4_selftest",
      ok,
      detail: `pass=${counts.pass} fail=${counts.fail} skipped=${counts.skipped} todo=${counts.todo}`,
    },
    counts,
  };
}

export async function runVerifyHarness({ repoRoot, relock = false, mode, env = process.env, baseRef }) {
  if (isInsideDir(repoRoot, import.meta.dirname)) {
    return {
      ok: false,
      mode: mode ? String(mode) : "unknown",
      selftestCount: 0,
      skippedCount: 0,
      todoCount: 0,
      gates: [
        {
          id: "repo_root_validation",
          ok: false,
          detail: `repoRoot (${repoRoot}) must not be inside referee directory (${import.meta.dirname})`,
        },
      ],
    };
  }
  if (!fs.existsSync(repoRoot)) {
    return {
      ok: false,
      mode: mode ? String(mode) : "unknown",
      selftestCount: 0,
      skippedCount: 0,
      todoCount: 0,
      gates: [
        {
          id: "repo_root_validation",
          ok: false,
          detail: `repoRoot does not exist: ${repoRoot}`,
        },
      ],
    };
  }
  if (mode !== undefined && !VALID_MODES.has(mode)) {
    return {
      ok: false,
      mode: String(mode),
      selftestCount: 0,
      skippedCount: 0,
      todoCount: 0,
      gates: [
        {
          id: "mode_validation",
          ok: false,
          detail: `invalid mode "${String(mode)}" (expected chassis|spawned|fast-meta)`,
        },
      ],
    };
  }
  const hasTemplates = fs.existsSync(path.join(repoRoot, "templates"));
  const hasBinInit = fs.existsSync(path.join(repoRoot, "bin", "init"));
  const resolvedMode = mode || (hasTemplates || hasBinInit ? "chassis" : "spawned");

  const g1 = checkGate1KernelPurity(repoRoot);
  const g2 = await checkGate2SlotProtocol(repoRoot);
  const g3 = checkGate3KernelLock(repoRoot, relock, env, baseRef);
  const gates = [g1, g2, g3];

  let selftestCount = 0;
  let skippedCount = 0;
  let todoCount = 0;
  if (resolvedMode !== "fast-meta") {
    const g4Res = checkGate4Selftest(repoRoot, env);
    gates.push(g4Res.gate);
    selftestCount = g4Res.counts.pass;
    skippedCount = g4Res.counts.skipped;
    todoCount = g4Res.counts.todo;
  }

  const ok = gates.every((g) => g.ok);
  return { ok, mode: resolvedMode, selftestCount, skippedCount, todoCount, gates };
}

function parseArgs(argv) {
  let repoRoot = process.cwd();
  let relock = false;
  let mode;
  let baseRef;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo-root") {
      const val = argv[i + 1];
      if (!val || val.startsWith("-")) throw new Error("--repo-root requires a non-empty directory path");
      repoRoot = path.resolve(val);
      i += 1;
    } else if (arg.startsWith("--repo-root=")) {
      const val = arg.slice("--repo-root=".length);
      if (!val || val.startsWith("-")) throw new Error("--repo-root requires a non-empty directory path");
      repoRoot = path.resolve(val);
    } else if (arg === "--base") {
      const val = argv[i + 1];
      if (!val || val.startsWith("-")) throw new Error("--base requires a non-empty git ref");
      baseRef = val;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const val = arg.slice("--base=".length);
      if (!val || val.startsWith("-")) throw new Error("--base requires a non-empty git ref");
      baseRef = val;
    } else if (arg === "--relock") {
      relock = true;
    } else if (arg.startsWith("--mode=")) {
      const val = arg.slice("--mode=".length);
      if (!VALID_MODES.has(val)) throw new Error(`Invalid --mode "${val}" (expected chassis|spawned|fast-meta)`);
      mode = val;
    } else if (arg === "--mode") {
      const val = argv[i + 1];
      if (!val || !VALID_MODES.has(val)) {
        throw new Error(`Invalid --mode "${String(val || "")}" (expected chassis|spawned|fast-meta)`);
      }
      mode = val;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { repoRoot, relock, mode, baseRef };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(
      `[VERIFY-HARNESS] ${err.message}\n` +
        "Usage: ./bin/verify-harness [--repo-root <dir>] [--mode <chassis|spawned|fast-meta>] " +
        "[--base <ref>] [--relock]\n",
    );
    process.exit(1);
  }
  const res = await runVerifyHarness(args);
  process.stdout.write(
    `[VERIFY-HARNESS] ${res.ok ? "PASS" : "FAIL"} | mode=${res.mode} | ` +
      `selftest=${res.selftestCount} | skipped=${res.skippedCount} | todo=${res.todoCount}\n`,
  );
  for (const g of res.gates) {
    process.stdout.write(`  [${g.ok ? "PASS" : "FAIL"}] ${g.id}: ${g.detail}\n`);
  }
  process.exit(res.ok ? 0 : 1);
}
