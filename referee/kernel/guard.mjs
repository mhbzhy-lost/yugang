import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { makeViolation } from "./contracts.mjs";
import { verifyKernelLockAgainstText } from "./kernel_lock.mjs";
import { stripCommentsAndStrings } from "./strip_lexer.mjs";

export { stripCommentsAndStrings };

const execFileAsync = promisify(execFile);
export const IMMUTABLE_PROTECTED_GLOBS = Object.freeze([
  "spec/**", "referee/**", "bin/**", ".github/**", ".claude/**", ".agents/**",
  ".cursorignore", "evals/**", "AGENTS.md", "CLAUDE.md", ".gitignore",
]);
export const KERNEL_LOCKED_GLOBS = Object.freeze(["referee/kernel/**", "spec/kernel.lock"]);
const DEFAULT_SKIP_MARKERS = Object.freeze([
  "\\bit\\.skip\\s*\\(", "\\btest\\.skip\\s*\\(", "\\bdescribe\\.skip\\s*\\(",
  "\\bxit\\s*\\(", "\\bxtest\\s*\\(", "\\bxdescribe\\s*\\(", "\\.todo\\s*\\(",
]);
const DEFAULT_ASSERT_PATS = Object.freeze(["\\bexpect\\s*\\(", "\\bassert\\.[a-zA-Z]+\\s*\\("]);
const DEFAULT_TEST_DIRS = Object.freeze(["tests"]);
const DEFAULT_TEST_SUFFIXES = Object.freeze([".test.ts", ".spec.ts", ".test.mjs", ".spec.mjs"]);
const DEFAULT_CI_VARS = Object.freeze(["CI", "GITHUB_ACTIONS"]);
const hasVal = (v) => { const s = String(v ?? "").trim(); return s !== "" && s.toLowerCase() !== "false"; };
const isCiEnvironment = (env, cfg) => union(DEFAULT_CI_VARS, cfg?.ci_env_vars).some((k) => hasVal(env?.[k]));

function globToRegExp(pattern) {
  let re = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      re += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += pattern[i + 2] === "/" ? 2 : 1;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else if (".+^${}()|[]\\".includes(ch)) re += `\\${ch}`;
    else re += ch;
  }
  return new RegExp(`${re}$`, "s");
}

export function matchGlob(filePath, pattern) {
  return globToRegExp(pattern.replace(/\\/g, "/")).test(filePath.replace(/\\/g, "/"));
}

async function gitExec(repoRoot, args) {
  const full = ["-c", "core.quotepath=false", "-c", "diff.ignoreSubmodules=none", ...args];
  const { stdout } = await execFileAsync("git", full, {
    cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

const splitNul = (str) => str.split("\0").filter((s) => s.length > 0);
const union = (...lists) => [...new Set(lists.flatMap((l) => (Array.isArray(l) ? l : [])))];
const isTestFile = (rel, dirs, sfx) =>
  dirs.some((d) => rel === d || rel.startsWith(`${d}/`)) && sfx.some((s) => rel.endsWith(s));
const countMatches = (s, pats) => pats.reduce((n, p) => n + (s.match(new RegExp(p, "g"))?.length || 0), 0);

function findSkipLine(stripped, patterns) {
  const lines = stripped.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (patterns.some((pat) => new RegExp(pat).test(lines[i]))) return i + 1;
  }
  return 0;
}

function validateRefName(raw) {
  const ref = typeof raw === "string" ? raw.trim() : "";
  if (!ref || /^(HEAD|@)/.test(ref) || ref.includes("..") || /[~^:\s]/.test(ref)) return null;
  return ref;
}

async function readBaseFile(repoRoot, baseSha, relPath) {
  try {
    return await gitExec(repoRoot, ["show", `${baseSha}:${relPath}`]);
  } catch {
    return null;
  }
}

async function readTrustedBaselineRef(repoRoot) {
  for (const ref of ["refs/referee/last-green", "HEAD"]) {
    const raw = await readBaseFile(repoRoot, ref, "spec/architecture.json");
    if (!raw) continue;
    try {
      const val = validateRefName(JSON.parse(raw)?.baseline_ref);
      if (val) return val;
    } catch { /* fallback */ }
  }
  return "main";
}

const isRegularFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

export async function updateLastGreenRef(repoRoot) {
  await gitExec(repoRoot, ["update-ref", "refs/referee/last-green", "HEAD"]);
}

export async function isCleanBaselineHead(repoRoot) {
  try {
    if ((await gitExec(repoRoot, ["status", "--porcelain=v1", "-z"])).trim().length > 0) return false;
    const trusted = await readTrustedBaselineRef(repoRoot);
    const head = (await gitExec(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    const base = (await gitExec(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${trusted}^{commit}`])).trim();
    return head === base;
  } catch {
    return false;
  }
}

async function resolveEffectiveBase(repoRoot, archConfig, fail, bootstrapBaseline, baseRef, allowBaselineOverride) {
  let topLevel;
  try { topLevel = (await gitExec(repoRoot, ["rev-parse", "--show-toplevel"])).trim(); }
  catch { return fail("not-a-git-repo", "repoRoot is not inside a git repository", "Initialize git repository."); }
  const [realRoot, realTop] = [fs.realpathSync(repoRoot), fs.realpathSync(topLevel)];
  if (realRoot !== realTop) {
    return fail("repo-root-not-git-toplevel", `repoRoot (${realRoot}) != git toplevel (${realTop})`, "Run from root.");
  }
  if ((await gitExec(repoRoot, ["rev-parse", "--is-shallow-repository"])).trim() === "true") {
    return fail("shallow-clone", "shallow git clones cannot be verified safely", "Fetch full git history.");
  }
  let headSha;
  try { headSha = (await gitExec(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"])).trim(); }
  catch { return fail("unborn-head", "repository has no commits (unborn HEAD)", "Create an initial baseline commit."); }
  const hasExplicitBase = baseRef !== undefined && baseRef !== null && String(baseRef).trim() !== "";
  let targetRef;
  if (hasExplicitBase) {
    targetRef = validateRefName(String(baseRef));
    if (!targetRef) {
      return fail("invalid-baseline-ref", `invalid explicit baseRef: ${String(baseRef)}`, "Pass a valid git ref.");
    }
  } else {
    targetRef = await readTrustedBaselineRef(repoRoot);
    if (!allowBaselineOverride && archConfig.baseline_ref !== undefined) {
      const workRef = validateRefName(archConfig.baseline_ref);
      if (!workRef || workRef !== targetRef) {
        return fail(
          "invalid-baseline-ref",
          `worktree baseline_ref (${String(archConfig.baseline_ref)}) != trusted baseline (${targetRef})`,
          `Keep baseline_ref set to "${targetRef}".`,
        );
      }
    }
  }
  let baseCommit;
  try {
    const revArgs = ["rev-parse", "--verify", "--end-of-options", `${targetRef}^{commit}`];
    baseCommit = (await gitExec(repoRoot, revArgs)).trim();
  } catch {
    return fail("invalid-baseline-ref", `cannot resolve baseline_ref: ${targetRef}`, "Ensure ref exists.");
  }
  let mergeBase;
  try {
    mergeBase = (await gitExec(repoRoot, ["merge-base", baseCommit, headSha])).trim();
  } catch {
    return fail("no-merge-base", `no common ancestor between ${targetRef} and HEAD`, "Rebase onto baseline.");
  }
  if (hasExplicitBase) return mergeBase;
  if (mergeBase === headSha) {
    try {
      return (await gitExec(repoRoot, ["rev-parse", "--verify", "refs/referee/last-green^{commit}"])).trim();
    } catch {
      if (bootstrapBaseline) {
        const status = (await gitExec(repoRoot, ["status", "--porcelain=v1", "-z"])).trim();
        if (status.length === 0) return headSha;
      }
      return fail(
        "missing-last-green-ref",
        "on baseline branch with no refs/referee/last-green reference",
        "Run: git update-ref refs/referee/last-green HEAD (or verify-gate --bootstrap-baseline).",
      );
    }
  }
  return mergeBase;
}

export async function runAntiCheat({
  repoRoot, archConfig = {}, env = {}, bootstrapBaseline = false, baseRef,
}) {
  const violations = [];
  const inCi = isCiEnvironment(env, archConfig);
  const overrideActive = !inCi && env.NODE_REFEREE_ALLOW_PROTECTED_EDIT === "1";
  const kernelOverrideActive = overrideActive && env.NODE_REFEREE_ALLOW_KERNEL_EDIT === "1";
  const add = (ruleId, message, fixHint, file, line) =>
    violations.push(makeViolation({ ruleId, severity: "L0", message, fixHint, file, line }));
  const fail = (ruleId, message, fixHint, file, line) => (add(ruleId, message, fixHint, file, line), null);
  const effectiveBase = await resolveEffectiveBase(
    repoRoot, archConfig, fail, bootstrapBaseline, baseRef, overrideActive,
  );
  if (!effectiveBase) return { ok: false, violations, overrideActive, kernelOverrideActive, inCi, checkedFiles: [] };

  if (!kernelOverrideActive) {
    const baseLock = await readBaseFile(repoRoot, effectiveBase, "spec/kernel.lock");
    const wsLockPath = path.join(repoRoot, "spec", "kernel.lock");
    const wsLock = fs.existsSync(wsLockPath) ? fs.readFileSync(wsLockPath, "utf8") : "";
    const lockText = baseLock !== null ? baseLock : wsLock;
    const lockRes = verifyKernelLockAgainstText(repoRoot, lockText);
    if (!lockRes.ok) {
      add("kernel-lock-mismatch", lockRes.mismatches.join("; "), "Restore kernel files.", "spec/kernel.lock");
    }
  }
  const diffBase = ["diff", "--ignore-submodules=none", "--no-renames", "--name-only", "-z"];
  const changed = new Set([
    ...splitNul(await gitExec(repoRoot, [...diffBase, `${effectiveBase}..HEAD`])),
    ...splitNul(await gitExec(repoRoot, diffBase)),
    ...splitNul(await gitExec(repoRoot, [...diffBase.slice(0, 3), "--cached", ...diffBase.slice(3)])),
  ]);
  for (const tok of splitNul(await gitExec(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]))) {
    if (tok.length > 3 && tok[2] === " ") changed.add(tok.slice(3));
  }
  const checkedFiles = [...changed].sort();
  let baseArch = {};
  const rawBaseArch = await readBaseFile(repoRoot, effectiveBase, "spec/architecture.json");
  if (rawBaseArch) {
    try { baseArch = JSON.parse(rawBaseArch) || {}; } catch { baseArch = {}; }
  }
  const protectedGlobs = union(IMMUTABLE_PROTECTED_GLOBS, baseArch.protected_globs, archConfig.protected_globs);
  const skipMarkers = union(DEFAULT_SKIP_MARKERS, baseArch.skip_markers, archConfig.skip_markers);
  const assertPats = union(DEFAULT_ASSERT_PATS, baseArch.assertion_patterns, archConfig.assertion_patterns);
  const testDirs = union(DEFAULT_TEST_DIRS, baseArch.test_dirs, archConfig.test_dirs);
  const testSuffixes = union(DEFAULT_TEST_SUFFIXES, baseArch.test_suffixes, archConfig.test_suffixes);
  const allTestFiles = new Set(checkedFiles.filter((f) => isTestFile(f, testDirs, testSuffixes)));

  for (const rel of checkedFiles) {
    if (!kernelOverrideActive && KERNEL_LOCKED_GLOBS.some((g) => matchGlob(rel, g))) {
      add("kernel-locked-file-modified", `locked kernel file modified: ${rel}`, "Revert kernel edits.", rel);
      continue;
    }
    if (!overrideActive && protectedGlobs.some((g) => matchGlob(rel, g))) {
      add("protected-file-modified", `protected file modified: ${rel}`, "Revert protected file edits.", rel);
    }
    if (!allTestFiles.has(rel)) continue;
    const baseContent = await readBaseFile(repoRoot, effectiveBase, rel);
    const fullPath = path.join(repoRoot, rel);
    const exists = isRegularFile(fullPath);
    if (baseContent !== null && !exists) {
      add("test-file-deleted", `test file deleted: ${rel}`, "Restore deleted test file.", rel);
      continue;
    }
    const curContent = exists ? fs.readFileSync(fullPath, "utf8") : "";
    const curStripped = stripCommentsAndStrings(curContent);
    if (curContent) {
      const skipLine = findSkipLine(curStripped, skipMarkers);
      if (skipLine > 0) add("skip-marker", `forbidden skip/todo marker in ${rel}`, "Remove skip.", rel, skipLine);
    }
    if (baseContent !== null) {
      const bc = countMatches(stripCommentsAndStrings(baseContent), assertPats);
      const cc = curContent ? countMatches(curStripped, assertPats) : 0;
      if (cc < bc) add("assertion-count-decreased", `assertions decreased in ${rel} (${bc} -> ${cc})`, "Restore.", rel);
    }
  }
  const baseTreeList = splitNul(await gitExec(repoRoot, ["ls-tree", "-r", "--name-only", "-z", effectiveBase]));
  let totalBaseAsserts = 0;
  let totalCurAsserts = 0;
  const seenTotal = new Set([...baseTreeList.filter((f) => isTestFile(f, testDirs, testSuffixes)), ...allTestFiles]);
  for (const rel of seenTotal) {
    const bc = await readBaseFile(repoRoot, effectiveBase, rel);
    if (bc !== null) totalBaseAsserts += countMatches(stripCommentsAndStrings(bc), assertPats);
    const fp = path.join(repoRoot, rel);
    if (isRegularFile(fp)) {
      totalCurAsserts += countMatches(stripCommentsAndStrings(fs.readFileSync(fp, "utf8")), assertPats);
    }
  }
  if (totalCurAsserts < totalBaseAsserts) {
    const msg = `total assertions decreased (${totalBaseAsserts} -> ${totalCurAsserts})`;
    add("total-assertions-decreased", msg, "Keep test assertions.");
  }
  return {
    ok: violations.every((v) => v.severity !== "L0"),
    violations, overrideActive, kernelOverrideActive, inCi, checkedFiles, resolvedBase: effectiveBase,
  };
}
