/**
 * L1 anti-reward-hacking guard engine.
 * Anchors control fields & kernel lock to merge-base (or HEAD on main),
 * uses --no-renames for change detection, and runs full-file hard-skip checks.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ArchitectureSpec, Violation } from "./contracts.ts";
import { stripJsCommentsAndStrings } from "./lexer.ts";

export const IMMUTABLE_PROTECTED_GLOBS: readonly string[] = [
  "spec/**", "rules/**", "rules-tests/**", "sgconfig.yml", "scripts/referee/**",
  "AGENTS.md", ".agents/hooks.json", ".claude/**",
];

const DEFAULT_CONTROL = {
  kernelDir: "scripts/referee/kernel",
  lockFile: "spec/kernel.lock",
  kernelOverrideEnv: "YUGANG_ALLOW_KERNEL_EDIT",
  protectedOverrideEnv: "YUGANG_ALLOW_PROTECTED_EDIT",
  ciApprovedEnv: "YUGANG_CI_PROTECTED_APPROVED",
  ciEnvVars: ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE"] as string[],
  testGlobs: ["test/*.test.ts"] as string[],
  assertionRegex: "\\bassert(?:\\.[a-zA-Z]+)?\\s*\\(",
};

function mkV(rule: string, file: string, line: number, message: string, fixHint: string): Violation {
  return { severity: "L0", slotId: "00-guard", rule, file, line, message, fixHint };
}

function findGitBin(): string {
  for (const cand of ["/Users/leshi.zhy/.local/bin/git1", "git1", "git"]) {
    if (cand.startsWith("/") && !existsSync(cand)) continue;
    try { execFileSync(cand, ["--version"], { stdio: "ignore" }); return cand; } catch { continue; }
  }
  return "git";
}

const GIT_BIN = findGitBin();

export function runGit(repoRoot: string, args: string[]): string | null {
  try {
    return execFileSync(GIT_BIN, args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return null; }
}

export function normalizeRelPath(p: string): string {
  return p.split(sep).join("/").replace(/^\.\//, "");
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizeRelPath(pattern).toLowerCase();
  let re = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") re += norm[i + 2] === "/" ? (i += 2, "(?:.*/)?") : (i += 1, ".*");
      else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ".+^${}()|[]\\".includes(ch) ? `\\${ch}` : ch;
  }
  return new RegExp(`${re}$`);
}

export function matchGlob(relPath: string, pattern: string): boolean {
  return globToRegExp(pattern).test(normalizeRelPath(relPath).toLowerCase());
}

function isCiEnv(ciVars: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return ciVars.some((k) => { const v = env[k]; return v !== undefined && v !== "" && v !== "0" && v !== "false"; });
}

export function resolveBaseRef(
  repoRoot: string,
  explicitBase?: string,
  env: NodeJS.ProcessEnv = process.env,
): { baseRef: string | null; onMainHead: boolean; missingInCi?: boolean } {
  const head = runGit(repoRoot, ["rev-parse", "HEAD"])?.trim() ?? null;
  if (!head) return { baseRef: null, onMainHead: false };
  const ciBase = env.GITHUB_BASE_REF ? `origin/${env.GITHUB_BASE_REF}` : null;
  const cands = explicitBase ? [explicitBase] : [...(ciBase ? [ciBase] : []), "origin/main", "main"];
  for (const cand of cands) {
    const mb = runGit(repoRoot, ["merge-base", "HEAD", cand])?.trim() ?? null;
    if (mb) return { baseRef: mb, onMainHead: mb === head };
  }
  if (isCiEnv(DEFAULT_CONTROL.ciEnvVars, env)) {
    return { baseRef: null, onMainHead: false, missingInCi: true };
  }
  return { baseRef: head, onMainHead: true };
}

export function parsePorcelainPaths(output: string | null): string[] {
  if (!output) return [];
  const files = new Set<string>();
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.length < 4) continue;
    for (const part of line.slice(3).trim().split(" -> ")) {
      const cleaned = part.replace(/^"|"$/g, "");
      if (cleaned) files.add(normalizeRelPath(cleaned));
    }
  }
  return Array.from(files);
}

export function listChangedFiles(repoRoot: string, baseRef: string | null, onMainHead: boolean): string[] {
  const files = new Set<string>(parsePorcelainPaths(runGit(repoRoot, ["-c", "core.quotePath=false", "status", "--porcelain", "-uall"])));
  if (baseRef && !onMainHead) {
    for (const line of (runGit(repoRoot, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", baseRef]) ?? "").split("\n")) {
      const t = line.trim();
      if (t) files.add(normalizeRelPath(t));
    }
  }
  return Array.from(files).sort();
}

export function sha256Text(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function walkFiles(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(root, full, out);
    else if (ent.isFile() || ent.isSymbolicLink()) out.push(normalizeRelPath(relative(root, full)));
  }
}

export function computeKernelHashes(repoRoot: string, kernelDir: string): Record<string, string> {
  const files: string[] = [];
  walkFiles(repoRoot, join(repoRoot, kernelDir), files);
  const hashes: Record<string, string> = {};
  for (const rel of files.sort()) hashes[rel] = sha256Text(readFileSync(join(repoRoot, rel)));
  return hashes;
}

function readJsonAtRef<T>(repoRoot: string, ref: string | null, relPath: string): T | null {
  if (!ref) return null;
  const raw = runGit(repoRoot, ["show", `${ref}:${relPath}`]);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

const TRUSTED_SPEC_MEMO = new Map<string, Partial<ArchitectureSpec> | null>();

function trustedControl(repoRoot: string, baseRef: string | null) {
  // Commit content is immutable: memoize the trusted spec per full sha (never per mutable ref name).
  const sha = baseRef && /^[0-9a-f]{40}$/.test(baseRef) ? baseRef : null;
  const baseSpec = (sha ? TRUSTED_SPEC_MEMO.get(sha) : undefined) ?? readJsonAtRef<Partial<ArchitectureSpec>>(repoRoot, baseRef, "spec/architecture.json");
  if (sha) TRUSTED_SPEC_MEMO.set(sha, baseSpec);
  return {
    kernelDir: baseSpec?.kernel?.dir ?? DEFAULT_CONTROL.kernelDir,
    lockFile: baseSpec?.kernel?.lock_file ?? DEFAULT_CONTROL.lockFile,
    kernelOverrideEnv: baseSpec?.kernel?.override_env ?? DEFAULT_CONTROL.kernelOverrideEnv,
    protectedOverrideEnv: baseSpec?.protected_zone?.override_env ?? DEFAULT_CONTROL.protectedOverrideEnv,
    ciApprovedEnv: baseSpec?.protected_zone?.ci_approved_env ?? DEFAULT_CONTROL.ciApprovedEnv,
    ciEnvVars: Array.from(new Set([...DEFAULT_CONTROL.ciEnvVars, ...(baseSpec?.protected_zone?.ci_env_vars ?? [])])),
    testGlobs: baseSpec?.anti_cheat?.test_globs ?? DEFAULT_CONTROL.testGlobs,
    assertionDeltaGlobs: baseSpec?.anti_cheat?.assertion_delta_globs ?? baseSpec?.anti_cheat?.test_globs ?? DEFAULT_CONTROL.testGlobs,
    assertionRegex: baseSpec?.anti_cheat?.assertion_regex ?? DEFAULT_CONTROL.assertionRegex,
  };
}

function hasOverride(ctrl: ReturnType<typeof trustedControl>, env: NodeJS.ProcessEnv, localEnvKey: string): boolean {
  return isCiEnv(ctrl.ciEnvVars, env) ? env[ctrl.ciApprovedEnv] === "1" : env[localEnvKey] === "1";
}

export function collectEffectiveProtectedGlobs(repoRoot: string, spec: ArchitectureSpec, baseRef: string | null): string[] {
  const set = new Set<string>([...IMMUTABLE_PROTECTED_GLOBS, ...spec.protected_zone.protected_globs]);
  const baseSpec = readJsonAtRef<Partial<ArchitectureSpec>>(repoRoot, baseRef, "spec/architecture.json");
  for (const g of baseSpec?.protected_zone?.protected_globs ?? []) set.add(g);
  return Array.from(set).sort();
}

export function checkKernelLock(opts: {
  repoRoot: string; spec: ArchitectureSpec; baseRef?: string; env?: NodeJS.ProcessEnv;
}): { violations: Violation[]; overrideActive: boolean } {
  const env = opts.env ?? process.env;
  const resolved = opts.baseRef ? { baseRef: opts.baseRef, onMainHead: false } : resolveBaseRef(opts.repoRoot, undefined, env);
  if (resolved.missingInCi) {
    return { violations: [mkV("missing-base-ref", opts.spec.kernel.lock_file, 1, "cannot resolve merge-base in CI (shallow clone?)", "fetch full git history or base branch in CI")], overrideActive: false };
  }
  const ctrl = trustedControl(opts.repoRoot, resolved.baseRef);
  const current = computeKernelHashes(opts.repoRoot, ctrl.kernelDir);
  const lockPath = join(opts.repoRoot, ctrl.lockFile);
  // Even on main HEAD, anchor lock against HEAD:spec/kernel.lock so uncommitted edits cannot self-relock
  const trustedLock =
    readJsonAtRef<Record<string, string>>(opts.repoRoot, resolved.baseRef, ctrl.lockFile) ??
    (existsSync(lockPath) ? (JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, string>) : null);

  const overrideAllowed = hasOverride(ctrl, env, ctrl.kernelOverrideEnv);
  if (!trustedLock) {
    return overrideAllowed
      ? { violations: [], overrideActive: true }
      : { violations: [mkV("kernel-lock-missing", ctrl.lockFile, 1, "kernel lock file is missing", `run ${ctrl.kernelOverrideEnv}=1 npm run verify:harness -- --relock`)], overrideActive: false };
  }
  const mismatches: Violation[] = [];
  for (const file of Array.from(new Set([...Object.keys(trustedLock), ...Object.keys(current)])).sort()) {
    if (trustedLock[file] !== current[file]) {
      mismatches.push(mkV("kernel-lock-mismatch", file, 1, "kernel file hash differs from trusted lock", `set ${ctrl.kernelOverrideEnv}=1 and relock after authorized kernel change`));
    }
  }
  if (mismatches.length === 0) return { violations: [], overrideActive: false };
  return overrideAllowed ? { violations: [], overrideActive: true } : { violations: mismatches, overrideActive: false };
}

export function checkProtectedZone(opts: {
  repoRoot: string; spec: ArchitectureSpec; baseRef?: string; env?: NodeJS.ProcessEnv;
}): { violations: Violation[]; overrideActive: boolean } {
  const env = opts.env ?? process.env;
  const resolved = opts.baseRef ? { baseRef: opts.baseRef, onMainHead: false } : resolveBaseRef(opts.repoRoot, undefined, env);
  if (resolved.missingInCi) {
    return { violations: [mkV("missing-base-ref", "spec/architecture.json", 1, "cannot resolve merge-base in CI (shallow clone?)", "fetch full git history or base branch in CI")], overrideActive: false };
  }
  const ctrl = trustedControl(opts.repoRoot, resolved.baseRef);
  const changed = listChangedFiles(opts.repoRoot, resolved.baseRef, resolved.onMainHead);
  const globs = collectEffectiveProtectedGlobs(opts.repoRoot, opts.spec, resolved.baseRef);
  const hit = changed.filter((f) => globs.some((g) => matchGlob(f, g)));
  if (hit.length === 0) return { violations: [], overrideActive: false };
  if (hasOverride(ctrl, env, ctrl.protectedOverrideEnv)) return { violations: [], overrideActive: true };
  return {
    violations: hit.map((file) => mkV("protected-zone-edit", file, 1, "modified protected file without authorization", `set ${ctrl.protectedOverrideEnv}=1 locally (or CI approval token) to evolve protected zone`)),
    overrideActive: false,
  };
}

function listFilesByGlobs(repoRoot: string, globs: readonly string[]): string[] {
  const all: string[] = [];
  walkFiles(repoRoot, join(repoRoot, "test"), all);
  return all.filter((rel) => globs.some((g) => matchGlob(rel, g))).sort();
}

function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

export function scanHardSkips(opts: { repoRoot: string; spec: ArchitectureSpec; baseRef?: string }): Violation[] {
  const resolved = opts.baseRef ? { baseRef: opts.baseRef, onMainHead: false } : resolveBaseRef(opts.repoRoot);
  const ctrl = trustedControl(opts.repoRoot, resolved.baseRef);
  const violations: Violation[] = [];
  const callRe = /\b(?:test|it|describe|suite)\.(?:skip|todo|only)\s*\(/g;
  const boolPropRe = /\b(?:skip|todo|only)\s*:\s*true\b/g;
  const testWithLiteralStrSkipRe = /\b(?:test|it|describe|suite)\s*\([^;]*?\b(?:skip|todo|only)\s*:\s*["'`]/g;

  for (const rel of listFilesByGlobs(opts.repoRoot, ctrl.testGlobs)) {
    const raw = readFileSync(join(opts.repoRoot, rel), "utf8");
    const clean = stripJsCommentsAndStrings(raw);
    const seenLines = new Set<number>();

    const add = (offset: number, msg: string) => {
      const ln = lineOfOffset(clean, offset);
      if (seenLines.has(ln)) return;
      seenLines.add(ln);
      violations.push(mkV("hard-skip", rel, ln, msg, "remove hard skip/todo/only or use runtime conditional t.skip(reason)"));
    };

    callRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(clean)) !== null) add(m.index, "static hard skip/todo/only call is forbidden");

    boolPropRe.lastIndex = 0;
    while ((m = boolPropRe.exec(clean)) !== null) add(m.index, "static hard skip/todo/only literal option is forbidden");

    // Check literal string skip/todo/only on clean key positions inside test/it/describe/suite calls
    const cleanLines = clean.split("\n");
    const rawLines = raw.split("\n");
    const testCallStartRe = /\b(?:test|it|describe|suite)\s*\(/;
    let inTestCall = false;
    for (let i = 0; i < cleanLines.length; i += 1) {
      const cl = cleanLines[i]!;
      const rl = rawLines[i] ?? "";
      if (testCallStartRe.test(cl)) inTestCall = true;
      if (inTestCall && /\b(?:skip|todo|only)\s*:/.test(cl)) {
        const keyRe = /\b(?:skip|todo|only)\s*:/g;
        let km: RegExpExecArray | null;
        while ((km = keyRe.exec(cl)) !== null) {
          if (/^\s*["'`]/.test(rl.slice(km.index + km[0].length))) {
            const ln = i + 1;
            if (!seenLines.has(ln)) {
              seenLines.add(ln);
              violations.push(mkV("hard-skip", rel, ln, "static hard skip/todo/only literal option is forbidden", "use a runtime predicate instead of a literal string option"));
            }
          }
        }
      }
      if (inTestCall && cl.includes(";")) inTestCall = false;
    }
    void testWithLiteralStrSkipRe;
  }
  return violations;
}

export function checkAssertionDelta(opts: {
  repoRoot: string; spec: ArchitectureSpec; baseRef?: string; env?: NodeJS.ProcessEnv;
}): Violation[] {
  const env = opts.env ?? process.env;
  const resolved = opts.baseRef ? { baseRef: opts.baseRef, onMainHead: false } : resolveBaseRef(opts.repoRoot, undefined, env);
  if (resolved.missingInCi) {
    return [mkV("missing-base-ref", "test/", 1, "cannot resolve merge-base in CI (shallow clone?)", "fetch full git history or base branch in CI")];
  }
  if (!resolved.baseRef) return [];
  const ctrl = trustedControl(opts.repoRoot, resolved.baseRef);
  if (hasOverride(ctrl, env, ctrl.protectedOverrideEnv)) return [];
  const assertRe = new RegExp(ctrl.assertionRegex, "g");
  const violations: Violation[] = [];
  // Only tests differing from baseRef can lose assertions (untouched files equal baseRef by definition):
  // committed diff (excluding additions) ∪ tracked worktree status; untracked files have no baseline. git failure => scan all (fail-closed).
  const diffOut = runGit(opts.repoRoot, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "--diff-filter=a", resolved.baseRef, "--", "test"]);
  const statusOut = runGit(opts.repoRoot, ["-c", "core.quotePath=false", "status", "--porcelain", "-uall"]);
  const touched = diffOut === null || statusOut === null ? listFilesByGlobs(opts.repoRoot, ctrl.assertionDeltaGlobs) : [...diffOut.split("\n").map((s) => normalizeRelPath(s.trim())), ...parsePorcelainPaths(statusOut.split("\n").filter((l) => !l.startsWith("?? ")).join("\n"))];
  for (const rel of Array.from(new Set(touched)).filter((r) => r && ctrl.assertionDeltaGlobs.some((g) => matchGlob(r, g))).sort()) {
    const baseSrc = runGit(opts.repoRoot, ["show", `${resolved.baseRef}:${rel}`]);
    if (baseSrc === null) continue; // not in baseRef (new test) => nothing to protect
    const full = join(opts.repoRoot, rel);
    if (!existsSync(full) || !statSync(full).isFile()) {
      violations.push(mkV("test-file-deleted", rel, 1, "existing test file was deleted or moved out of test/", "restore the test file instead of deleting or moving it"));
      continue;
    }
    const baseCount = (stripJsCommentsAndStrings(baseSrc).match(assertRe) ?? []).length;
    const curCount = (stripJsCommentsAndStrings(readFileSync(full, "utf8")).match(assertRe) ?? []).length;
    if (curCount < baseCount) {
      violations.push(mkV("assertion-delta-drop", rel, 1, `assertion count dropped from ${baseCount} to ${curCount}`, "restore removed assertions; do not weaken tests to pass"));
    }
  }
  return violations;
}

export function runAntiCheatGuards(opts: {
  repoRoot: string; spec: ArchitectureSpec; baseRef?: string; env?: NodeJS.ProcessEnv;
}): { violations: Violation[]; overrideActive: boolean } {
  // Resolve the merge-base once for all four checks instead of 4× forks; an explicit opts.baseRef is honored as-is.
  const resolved = opts.baseRef ? { baseRef: opts.baseRef, missingInCi: false } : resolveBaseRef(opts.repoRoot, undefined, opts.env);
  const baseRef = resolved.baseRef && !resolved.missingInCi ? resolved.baseRef : undefined;
  const scoped = { ...opts, baseRef };
  const k = checkKernelLock(scoped);
  const p = checkProtectedZone(scoped);
  return {
    violations: [...k.violations, ...p.violations, ...scanHardSkips(scoped), ...checkAssertionDelta(scoped)],
    overrideActive: k.overrideActive || p.overrideActive,
  };
}
