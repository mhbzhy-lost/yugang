/**
 * L1 anti-reward-hacking guard engine.
 * Tier-A kernel lock, Tier-B protected zone union, static hard-skip scan,
 * and per-file assertion-delta guard with git merge-base anchoring.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ArchitectureSpec, Violation } from "./contracts.ts";
import { stripJsCommentsAndStrings } from "./lexer.ts";

export const IMMUTABLE_PROTECTED_GLOBS: readonly string[] = [
  "spec/**", "rules/**", "sgconfig.yml", "scripts/referee/**",
  "AGENTS.md", ".agents/hooks.json", ".claude/**",
];

function mkV(rule: string, file: string, line: number, message: string, fixHint: string): Violation {
  return { severity: "L0", slotId: "00-guard", rule, file, line, message, fixHint };
}

function findGitBin(): string {
  for (const cand of ["/Users/leshi.zhy/.local/bin/git1", "git1", "git"]) {
    if (cand.startsWith("/") && !existsSync(cand)) continue;
    try {
      execFileSync(cand, ["--version"], { stdio: "ignore" });
      return cand;
    } catch {
      continue;
    }
  }
  return "git";
}

const GIT_BIN = findGitBin();

export function runGit(repoRoot: string, args: string[]): string | null {
  try {
    return execFileSync(GIT_BIN, args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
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
      if (norm[i + 1] === "*") {
        re += norm[i + 2] === "/" ? (i += 2, "(?:.*/)?") : (i += 1, ".*");
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ".+^${}()|[]\\".includes(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`${re}$`);
}

export function matchGlob(relPath: string, pattern: string): boolean {
  return globToRegExp(pattern).test(normalizeRelPath(relPath).toLowerCase());
}

export function resolveBaseRef(
  repoRoot: string,
  explicitBase?: string,
): { baseRef: string | null; onMainHead: boolean } {
  const head = runGit(repoRoot, ["rev-parse", "HEAD"])?.trim() ?? null;
  if (!head) return { baseRef: null, onMainHead: false };
  for (const cand of explicitBase ? [explicitBase] : ["main", "origin/main"]) {
    const mb = runGit(repoRoot, ["merge-base", "HEAD", cand])?.trim() ?? null;
    if (mb) return { baseRef: mb, onMainHead: mb === head };
  }
  return { baseRef: head, onMainHead: true };
}

function parsePorcelainPaths(output: string | null): string[] {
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
  const files = new Set<string>(parsePorcelainPaths(runGit(repoRoot, ["status", "--porcelain", "-uall"])));
  if (baseRef && !onMainHead) {
    for (const line of (runGit(repoRoot, ["diff", "--name-only", baseRef]) ?? "").split("\n")) {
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
    else if (ent.isFile()) out.push(normalizeRelPath(relative(root, full)));
  }
}

export function computeKernelHashes(repoRoot: string, kernelDir: string): Record<string, string> {
  const files: string[] = [];
  walkFiles(repoRoot, join(repoRoot, kernelDir), files);
  const hashes: Record<string, string> = {};
  for (const rel of files.sort()) hashes[rel] = sha256Text(readFileSync(join(repoRoot, rel)));
  return hashes;
}

function isCiEnv(spec: ArchitectureSpec, env: NodeJS.ProcessEnv): boolean {
  return spec.protected_zone.ci_env_vars.some((key) => {
    const val = env[key];
    return val !== undefined && val !== "" && val !== "0" && val !== "false";
  });
}

function hasOverride(spec: ArchitectureSpec, env: NodeJS.ProcessEnv, localEnvKey: string): boolean {
  return isCiEnv(spec, env) ? env[spec.protected_zone.ci_approved_env] === "1" : env[localEnvKey] === "1";
}

function readJsonAtRef<T>(repoRoot: string, ref: string | null, relPath: string): T | null {
  if (!ref) return null;
  const raw = runGit(repoRoot, ["show", `${ref}:${relPath}`]);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function collectEffectiveProtectedGlobs(repoRoot: string, spec: ArchitectureSpec, baseRef: string | null): string[] {
  const set = new Set<string>([...IMMUTABLE_PROTECTED_GLOBS, ...spec.protected_zone.protected_globs]);
  const baseSpec = readJsonAtRef<Partial<ArchitectureSpec>>(repoRoot, baseRef, "spec/architecture.json");
  for (const g of baseSpec?.protected_zone?.protected_globs ?? []) set.add(g);
  return Array.from(set).sort();
}

export function checkKernelLock(opts: {
  repoRoot: string;
  spec: ArchitectureSpec;
  baseRef?: string;
  env?: NodeJS.ProcessEnv;
}): { violations: Violation[]; overrideActive: boolean } {
  const env = opts.env ?? process.env;
  const resolved = opts.baseRef ? { baseRef: opts.baseRef, onMainHead: false } : resolveBaseRef(opts.repoRoot);
  const current = computeKernelHashes(opts.repoRoot, opts.spec.kernel.dir);
  const lockPath = join(opts.repoRoot, opts.spec.kernel.lock_file);
  const trustedLock =
    (!resolved.onMainHead ? readJsonAtRef<Record<string, string>>(opts.repoRoot, resolved.baseRef, opts.spec.kernel.lock_file) : null) ??
    (existsSync(lockPath) ? (JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, string>) : null);

  const overrideAllowed = hasOverride(opts.spec, env, opts.spec.kernel.override_env);
  if (!trustedLock) {
    if (overrideAllowed) return { violations: [], overrideActive: true };
    return {
      violations: [mkV("kernel-lock-missing", opts.spec.kernel.lock_file, 1, "kernel lock file is missing", `run ${opts.spec.kernel.override_env}=1 npm run verify:harness -- --relock`)],
      overrideActive: false,
    };
  }

  const allFiles = new Set<string>([...Object.keys(trustedLock), ...Object.keys(current)]);
  const mismatches: Violation[] = [];
  for (const file of Array.from(allFiles).sort()) {
    if (trustedLock[file] !== current[file]) {
      mismatches.push(mkV("kernel-lock-mismatch", file, 1, "kernel file hash differs from trusted lock", `set ${opts.spec.kernel.override_env}=1 and relock after authorized kernel change`));
    }
  }
  if (mismatches.length === 0) return { violations: [], overrideActive: false };
  return overrideAllowed ? { violations: [], overrideActive: true } : { violations: mismatches, overrideActive: false };
}

export function checkProtectedZone(opts: {
  repoRoot: string;
  spec: ArchitectureSpec;
  baseRef?: string;
  env?: NodeJS.ProcessEnv;
}): { violations: Violation[]; overrideActive: boolean } {
  const env = opts.env ?? process.env;
  const resolved = opts.baseRef ? { baseRef: opts.baseRef, onMainHead: false } : resolveBaseRef(opts.repoRoot);
  const changed = listChangedFiles(opts.repoRoot, resolved.baseRef, resolved.onMainHead);
  const globs = collectEffectiveProtectedGlobs(opts.repoRoot, opts.spec, resolved.baseRef);
  const hit = changed.filter((f) => globs.some((g) => matchGlob(f, g)));
  if (hit.length === 0) return { violations: [], overrideActive: false };
  if (hasOverride(opts.spec, env, opts.spec.protected_zone.override_env)) {
    return { violations: [], overrideActive: true };
  }
  return {
    violations: hit.map((file) => mkV("protected-zone-edit", file, 1, "modified protected file without authorization", `set ${opts.spec.protected_zone.override_env}=1 locally (or CI approval token) to evolve protected zone`)),
    overrideActive: false,
  };
}

function listFilesByGlobs(repoRoot: string, globs: readonly string[]): string[] {
  const all: string[] = [];
  walkFiles(repoRoot, join(repoRoot, "test"), all);
  return all.filter((rel) => globs.some((g) => matchGlob(rel, g))).sort();
}

export function scanHardSkips(opts: { repoRoot: string; spec: ArchitectureSpec }): Violation[] {
  const violations: Violation[] = [];
  const callRe = /\b(?:test|it|describe)\.(?:skip|todo|only)\s*\(/g;
  const propKeyRe = /\b(?:skip|todo|only)\s*:/g;
  const rawPropValRe = /^\s*(?:true\b|["'`])/;

  for (const rel of listFilesByGlobs(opts.repoRoot, opts.spec.anti_cheat.test_globs)) {
    const rawLines = readFileSync(join(opts.repoRoot, rel), "utf8").split("\n");
    const cleanLines = stripJsCommentsAndStrings(rawLines.join("\n")).split("\n");
    for (let i = 0; i < cleanLines.length; i += 1) {
      const clean = cleanLines[i]!;
      const raw = rawLines[i] ?? "";
      callRe.lastIndex = 0;
      if (callRe.test(clean)) {
        violations.push(mkV("hard-skip", rel, i + 1, "static hard skip/todo/only call is forbidden", "remove hard skip/todo/only or use runtime conditional t.skip(reason)"));
        continue;
      }
      propKeyRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      const isTestCallLine = /\b(?:test|it|describe)\s*\(/.test(clean);
      if (isTestCallLine) while ((m = propKeyRe.exec(clean)) !== null) {
        if (rawPropValRe.test(raw.slice(m.index + m[0].length))) {
          violations.push(mkV("hard-skip", rel, i + 1, "static hard skip/todo/only literal option is forbidden", "use a runtime predicate instead of a literal true/string option"));
          break;
        }
      }
    }
  }
  return violations;
}

export function checkAssertionDelta(opts: {
  repoRoot: string;
  spec: ArchitectureSpec;
  baseRef?: string;
  env?: NodeJS.ProcessEnv;
}): Violation[] {
  const resolved = opts.baseRef ? { baseRef: opts.baseRef, onMainHead: false } : resolveBaseRef(opts.repoRoot);
  if (!resolved.baseRef) return [];

  const treeOut = runGit(opts.repoRoot, ["ls-tree", "-r", "--name-only", resolved.baseRef, "--", "test"]);
  const baseTests = (treeOut ?? "")
    .split("\n")
    .map((s) => normalizeRelPath(s.trim()))
    .filter((rel) => rel && opts.spec.anti_cheat.test_globs.some((g) => matchGlob(rel, g)))
    .sort();

  const assertRe = new RegExp(opts.spec.anti_cheat.assertion_regex, "g");
  const violations: Violation[] = [];
  for (const rel of baseTests) {
    const full = join(opts.repoRoot, rel);
    if (!existsSync(full) || !statSync(full).isFile()) {
      violations.push({
        severity: "L0",
        slotId: "00-guard",
        rule: "test-file-deleted",
        file: rel,
        line: 1,
        message: "existing test file was deleted or moved out of test/",
        fixHint: "restore the test file instead of deleting or moving it",
      });
      continue;
    }
    const baseSrc = runGit(opts.repoRoot, ["show", `${resolved.baseRef}:${rel}`]);
    if (baseSrc === null) continue;
    const baseCount = (stripJsCommentsAndStrings(baseSrc).match(assertRe) ?? []).length;
    const curCount = (stripJsCommentsAndStrings(readFileSync(full, "utf8")).match(assertRe) ?? []).length;
    if (curCount < baseCount) {
      violations.push({
        severity: "L0",
        slotId: "00-guard",
        rule: "assertion-delta-drop",
        file: rel,
        line: 1,
        message: `assertion count dropped from ${baseCount} to ${curCount}`,
        fixHint: "restore removed assertions; do not weaken tests to pass",
      });
    }
  }
  return violations;
}

export function runAntiCheatGuards(opts: {
  repoRoot: string;
  spec: ArchitectureSpec;
  baseRef?: string;
  env?: NodeJS.ProcessEnv;
}): { violations: Violation[]; overrideActive: boolean } {
  const k = checkKernelLock(opts);
  const p = checkProtectedZone(opts);
  return {
    violations: [...k.violations, ...p.violations, ...scanHardSkips(opts), ...checkAssertionDelta(opts)],
    overrideActive: k.overrideActive || p.overrideActive,
  };
}
